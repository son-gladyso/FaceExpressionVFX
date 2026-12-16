import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import '../face-export.js';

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
