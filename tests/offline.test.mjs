import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import '../face-export.js';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import '../face-temporal.js';

test('temporal durations are independent of a zero time origin and never run backwards', () => {
  const { createState, update } = globalThis.FaceTemporal;
  const replay = (origin) => {
    const state = createState();
    return [0, 75, 50, 130].map(t => update(state, [], origin + t).durationMs);
  };
  assert.deepEqual(replay(0), [0, 75, 75, 130]);
  assert.deepEqual(replay(1000), replay(0));
});

function syntheticEvaluation(t) {
  const dir = mkdtempSync(join(tmpdir(), 'facevfx-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/evaluate-au.mjs', import.meta.url));
  const input = join(dir, 'fixture.json');
  const output = join(dir, 'report.json');
  const manifest = {
    schemaVersion: '1.0', dataset: 'synthetic-test', provenance: { license: 'CC0-1.0' }, threshold: 0.5,
    samples: [
      { id: '1', subjectId: 'a', labels: { au1: 0 }, predictions: { au1: 0.5 } },
      { id: '2', subjectId: 'b', labels: { au2: 1 }, predictions: { au2: 0.7 } },
    ],
  };
  function run(target = output) {
    writeFileSync(input, JSON.stringify(manifest));
    return spawnSync(process.execPath, [cli, input], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, FACEVFX_EVAL_OUTPUT: target },
    });
  }
  return { dir, input, output, manifest, run };
}

test('sparse AU labels are not negative samples or unsupported held-out metrics', t => {
  const { output, run } = syntheticEvaluation(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, 'utf8'), result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.overall.perAU.au1.fp, 1);
  assert.equal(report.overall.perAU.au1.tn, 0);
  assert.equal(report.overall.perAU.au1.falsePositiveRate, 1);
  assert.equal(report.crossSubject.b.heldOut.macro.f1, 1);
  assert.equal(report.crossSubject.b.developmentCount, 1);
});

test('an invalid prediction cannot silently replace an existing report', t => {
  const { dir, output, manifest, run } = syntheticEvaluation(t);
  writeFileSync(output, 'previous report');
  delete manifest.samples[0].predictions.au1;
  const failure = run();
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /prediction/i);
  assert.equal(readFileSync(output, 'utf8'), 'previous report');
  manifest.samples[0].predictions.au1 = 0;
  assert.equal(run().status, 0);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).overall.perAU.au1.tn, 1);
  assert.deepEqual(readdirSync(dir).sort(), ['fixture.json', 'report.json']);
});

test('invalid thresholds and duplicate sample IDs do not produce a report', t => {
  const { manifest, run } = syntheticEvaluation(t);
  manifest.threshold = '0.5';
  assert.notEqual(run().status, 0);
  manifest.threshold = 0.5;
  manifest.samples[1].id = manifest.samples[0].id;
  assert.notEqual(run().status, 0);
});

test('the evaluation report cannot overwrite its own manifest', t => {
  const { input, manifest, run } = syntheticEvaluation(t);
  const result = run(input);
  assert.equal(readFileSync(input, 'utf8'), JSON.stringify(manifest));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /manifest/i);
});

test('CSV preserves measurements that first appear after a paused snapshot', () => {
  const { buildCSV, flattenLightSnapshot } = globalThis.FaceExport;
  const first = flattenLightSnapshot({ t: 0, qa: 'pause' });
  const next = flattenLightSnapshot({ t: 1, hp: { y: 0, r: -7.25 } });
  assert.equal(first.timestamp, '1970-01-01T00:00:00.000Z');
  const [header, a, b] = buildCSV([first, next]).split('\n');
  assert.ok(header.endsWith('headPose_yaw,headPose_pitch,headPose_roll'));
  assert.ok(a.endsWith(',,,'));
  assert.ok(b.endsWith(',0.00,,-7.25'));
  assert.equal(buildCSV([{ 'key,1': 'a\rb' }, { b: 'c"d' }]), '"key,1",b\n"a\rb",\n,"c""d"');
});

function worker() {
  const handlers = {};
  const scope = 'https://example.org/demo/';
  const prefix = 'facevfx:' + encodeURIComponent(scope) + ':';
  const deleted = [];
  const hit = { offline: true };
  const response = { status: 200, clone: () => ({}) };
  const self = {
    registration: { scope }, clients: { claim() {} },
    addEventListener(name, handler) { handlers[name] = handler; },
  };
  const names = ['other-app', 'facevfx:other:v1', prefix + 'old', prefix + 'v3.11.1'];
  const opened = [];
  const caches = {
    keys: async () => names,
    delete: async (name) => { deleted.push(name); },
    open: async (name) => {
      opened.push(name);
      return {
        match: async () => hit,
        put: async () => { throw new Error('quota exceeded'); },
      };
    },
  };
  const fetch = async (request) => {
    if (request.url.endsWith('/offline')) throw new Error('offline');
    return response;
  };
  vm.runInNewContext(readFileSync('sw.js', 'utf8'), { self, caches, URL, fetch });
  const request = (url, method = 'GET') => {
    let result;
    handlers.fetch({ request: { url, method }, respondWith(promise) { result = promise; } });
    return result;
  };
  return { handlers, prefix, deleted, opened, scope, hit, response, request };
}

test('activation removes only stale app caches for this registration', async () => {
  const { handlers, deleted, prefix } = worker();
  let activated;
  handlers.activate({ waitUntil(promise) { activated = promise; } });
  await activated;
  assert.deepEqual(deleted, [prefix + 'old']);
});

test('only the declared local shell is served from the current cache', async () => {
  const { request, scope, hit, opened, prefix } = worker();
  assert.equal(request(scope + 'profile.json'), undefined);
  assert.equal(request(scope + 'index.html?token=123'), undefined);
  assert.equal(request(scope + 'index.html', 'POST'), undefined);
  assert.equal(request('https://example.org/sibling/index.html'), undefined);
  assert.equal(await request(scope + 'index.html'), hit);
  assert.deepEqual(opened, [prefix + 'v3.11.1']);
});

test('CDN fallback survives failed fetches and failed cache writes', async () => {
  const { request, hit, response } = worker();
  assert.equal(await request('https://cdn.jsdelivr.net/offline'), hit);
  assert.equal(await request('https://cdn.jsdelivr.net/model.js'), response);
});
