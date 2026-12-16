import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import '../face-config.js';
import '../face-history.js';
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

test('a malformed manifest leaves the previous report untouched', t => {
  for (const [name, change] of [
    ['blank dataset', m => { m.dataset = '  '; }],
    ['blank license', m => { m.provenance.license = '\t'; }],
    ['object license', m => { m.provenance.license = {}; }],
    ['duplicate sample', m => { m.samples[1].id = ' 1 '; }],
    ['blank AU', m => {
      m.samples[0].labels[' '] = 1;
      m.samples[0].predictions[' '] = 1;
    }],
    ['invalid extra prediction', m => { m.samples[1].predictions.au1 = null; }],
  ]) {
    const { manifest, output, run } = syntheticEvaluation(t);
    change(manifest);
    writeFileSync(output, 'previous report');
    const result = run();
    assert.equal(result.status, 1, name);
    if (name === 'duplicate sample') assert.match(result.stderr, /duplicate sample ID/i);
    assert.equal(result.stdout, '', name);
    assert.equal(readFileSync(output, 'utf8'), 'previous report', name);
  }
});

test('trim IDs without folding case or internal spaces, and score only labeled AUs', t => {
  const { manifest, run } = syntheticEvaluation(t);
  manifest.samples[0].id = 0;
  manifest.samples[0].subjectId = ' A B ';
  manifest.samples[1].subjectId = 'A B';
  manifest.samples[1].predictions.au1 = 1;
  manifest.samples.push({ ...manifest.samples[0], id: 'a b', subjectId: 'a b' });
  manifest.samples.push({ ...manifest.samples[1], id: 'A B', subjectId: 'AB' });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const { crossSubject } = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(crossSubject), ['A B', 'AB', 'a b']);
  assert.equal(crossSubject['A B'].heldOut.sampleCount, 2);
  assert.equal(crossSubject['A B'].heldOut.perAU.au1.fp, 1);
  assert.equal(crossSubject['A B'].developmentCount, 2);
});

test('the evaluation report cannot overwrite its own manifest', t => {
  const { input, manifest, run } = syntheticEvaluation(t);
  const result = run(input);
  assert.equal(readFileSync(input, 'utf8'), JSON.stringify(manifest));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /manifest/i);
});

function session(...snapshots) {
  return { startTime: 0, endTime: 1000, snapshots };
}

test('history sampling keeps the first frame at zero and stores only observed values', async () => {
  let now = 0, saved;
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess({ target: req }));
    return req;
  }
  const store = { put(value) { saved = value; return request(1); } };
  const db = { transaction: () => ({ objectStore: () => store }) };
  const scope = {
    Date: { now: () => now }, FaceConfig: globalThis.FaceConfig,
    indexedDB: { open: () => request(db) },
  };
  vm.runInNewContext(readFileSync('face-history.js', 'utf8'), scope);
  const history = scope.FaceHistory.create();
  await history.init();
  history.startSession('synthetic');
  history.addSnapshot(null);
  for (now of [0, 1999, 2000, 3000, 4000]) {
    history.addSnapshot({ observables: { values: { browRaise: 0, cheekRaise: 0.45678, mouthOpening: NaN } } });
  }
  await history.endSession();
  assert.deepEqual(Array.from(saved.snapshots, snap => snap.t), [0, 2000, 4000]);
  assert.deepEqual({ ...saved.snapshots[0].obs }, { browRaise: 0, cheekRaise: 0.457 });
});

test('empty or paused history has no measured values or trend direction', () => {
  const { computeTrend } = globalThis.FaceHistory;
  assert.equal(computeTrend([]), null);
  const trend = computeTrend([
    session(), session({ qa: 'pause', q: 0.2, obs: { browRaise: 0.9 } }),
    session({ obs: { browRaise: null, mouthOpening: NaN, cheekRaise: '1' } }),
  ]);
  assert.deepEqual(trend.avgObservables, {});
  assert.deepEqual(trend.trendDirection, {});
  assert.equal(trend.totalFrames, 2);
  assert.equal(trend.quality.paused, 1);
});

test('one observed zero is a measurement but cannot establish a trend', () => {
  const trend = globalThis.FaceHistory.computeTrend([
    session({ qa: 'pause' }), session({ obs: { browRaise: 0 } }), session({ obs: {} }),
  ]);
  assert.deepEqual(trend.avgObservables, { browRaise: 0 });
  assert.deepEqual(trend.trendDirection, {});
});

test('trend uses per-observable session means and keeps valid sessions equally weighted', () => {
  const trend = globalThis.FaceHistory.computeTrend([
    session({ obs: { browRaise: 0.8, cheekRaise: 0 } }, { obs: { cheekRaise: 0.5 } }),
    session({ qa: 'pause', obs: {} }),
    session({ qa: 'downweight', obs: { browRaise: 0.8, cheekRaise: 0.75 } }, { qa: 'pause' }),
  ]);
  assert.deepEqual(trend.avgObservables, { browRaise: 0.8, cheekRaise: 0.5 });
  assert.deepEqual(trend.trendDirection, { browRaise: 'stable', cheekRaise: 'up' });
  assert.equal(trend.quality.downweighted, 1);
  assert.equal(trend.quality.paused, 2);
  assert.equal(trend.totalFrames, 5);
  assert.equal(trend.totalDurationMs, 3000);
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
