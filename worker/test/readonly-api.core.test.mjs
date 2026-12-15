// Contract tests for the read-only API core (synthetic values only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReadonlyApi, BASE_PATH } from '../src/readonly-api.js';

const TOKEN = 'synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa';
const NEXT = 'synthetic-readonly-token-bbbbbbbbbbbbbbbbbbbb';
const OTHER = 'synthetic-other-secret-cccccccccccccccccccccc';
const env = (o = {}) => ({ READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, APP_OTHER_SECRET: OTHER, ...o });
let calls = 0;
const api = (limit = 100) => createReadonlyApi({
  app: { id: 'synthetic-app', name: 'Synthetic', url: 'https://example.test' },
  otherSecrets: ['APP_OTHER_SECRET'],
  rate: { limit, windowMs: 60000 },
  log: () => {},
  timeoutMs: 50,
  datasets: {
    items: {
      description: 'items', cacheMs: 60000,
      query: { params: { kind: { values: ['a', 'b'] } }, dates: { maxDays: 31 }, page: { default: 2, max: 3 } },
      list: async ({ query }) => { calls++; return { data: [{ id: 1 }], period: { from: query.from, to: query.to } }; },
      detail: async (_c, id) => { if (id !== 'x1') { const e = new Error('raw db text secret'); throw e; } return { data: { id } }; },
    },
    slow: { description: 'slow', list: () => new Promise((r) => setTimeout(() => r({ data: [] }), 500)) },
    none: { description: 'none', list: async () => ({ data: [] }) },
  },
});
const get = (h, path, { token = TOKEN, method = 'GET', e = env(), headers = {} } = {}) =>
  h(new Request('https://app.example.test' + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }), e);
const body = async (r) => JSON.parse(await r.text());

test('disabled, unconfigured and misconfigured fail closed', async () => {
  const h = api();
  assert.equal((await get(h, BASE_PATH, { e: env({ READONLY_API_ENABLED: '' }) })).status, 503);
  assert.equal((await body(await get(h, BASE_PATH, { e: env({ READONLY_API_ENABLED: 'yes' }) }))).error.code, 'reporting_disabled');
  assert.equal((await body(await get(h, BASE_PATH, { e: env({ READONLY_API_TOKEN: '' }) }))).error.code, 'reporting_not_configured');
  assert.equal((await body(await get(h, BASE_PATH, { token: 'short', e: env({ READONLY_API_TOKEN: 'short' }) }))).error.code, 'reporting_not_configured');
  const r = await get(h, BASE_PATH, { token: OTHER, e: env({ READONLY_API_TOKEN: OTHER }) });
  assert.equal(r.status, 503); assert.equal((await body(r)).error.code, 'reporting_misconfigured');
});

test('missing, invalid and revoked credentials are rejected', async () => {
  const h = api();
  const r = await get(h, BASE_PATH, { token: null });
  assert.equal(r.status, 401); assert.match(r.headers.get('www-authenticate'), /Bearer/);
  assert.equal((await get(h, BASE_PATH, { token: 'x'.repeat(40) })).status, 401);
  assert.equal((await get(h, BASE_PATH, { token: OTHER })).status, 401, 'another secret of the app is not a read-only credential');
  // Revoked: the token was replaced, so the old one fails, also for a cached dataset.
  assert.equal((await get(h, BASE_PATH + '/datasets/items')).status, 200);
  assert.equal((await get(h, BASE_PATH + '/datasets/items', { e: env({ READONLY_API_TOKEN: NEXT }) })).status, 401);
  assert.equal((await get(h, BASE_PATH, { headers: { authorization: `Basic ${TOKEN}` }, token: null })).status, 401);
});

test('rotation: both slots work while NEXT is set, and the slot is reported', async () => {
  const h = api();
  const e = env({ READONLY_API_TOKEN_NEXT: NEXT });
  const a = await get(h, BASE_PATH, { e }), b = await get(h, BASE_PATH, { token: NEXT, e });
  assert.equal(a.headers.get('x-readonly-key-slot'), '1'); assert.equal(b.headers.get('x-readonly-key-slot'), '2');
});

test('read-only: every other method is refused before anything runs', async () => {
  const h = api();
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await get(h, BASE_PATH + '/datasets/items', { method });
    assert.equal(r.status, 405); assert.equal(r.headers.get('allow'), 'GET, HEAD');
  }
});

test('credential in the address is refused', async () => {
  const r = await get(api(), BASE_PATH + '?token=' + TOKEN, { token: null });
  assert.equal(r.status, 400); assert.equal((await body(r)).error.code, 'credential_in_url');
});

test('envelope, headers and no CORS', async () => {
  const r = await get(api(), BASE_PATH + '/datasets/items?from=2026-01-01&to=2026-01-31&kind=a');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control'), /no-store/); assert.match(r.headers.get('cache-control'), /private/);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const b = await body(r);
  for (const k of ['schema_version', 'app', 'dataset', 'generated_at', 'data_updated_at', 'data_updated_at_basis', 'status', 'timezone', 'filters', 'period', 'pagination', 'links', 'data']) assert.ok(k in b, k);
  assert.equal(b.data_updated_at, null); assert.equal(b.data_updated_at_basis, 'unknown');
  assert.deepEqual(b.filters, { kind: 'a' });
  const empty = await body(await get(api(), BASE_PATH + '/datasets/none'));
  assert.equal(empty.status, 'empty'); assert.deepEqual(empty.data, []);
});

test('input validation and limits', async () => {
  const h = api();
  const bad = ['?nope=1', '?kind=z', '?from=2026-02-30', '?from=2026-03-01&to=2026-01-01', '?from=2026-01-01&to=2026-06-01', '?limit=0', '?limit=4', '?limit=x', '?cursor=***', '?kind=a&kind=b'];
  for (const s of bad) assert.equal((await get(h, BASE_PATH + '/datasets/items' + s)).status, 400, s);
  assert.equal((await get(h, BASE_PATH + '/datasets/unknown')).status, 404);
  assert.equal((await get(h, BASE_PATH + '/datasets/none/abc')).status, 404);
});

test('errors never leak internal text; timeouts are 504', async () => {
  const h = api();
  const r = await get(h, BASE_PATH + '/datasets/items/zz');
  assert.equal(r.status, 500);
  const t = await r.text(); assert.ok(!t.includes('raw db text'));
  assert.equal((await get(h, BASE_PATH + '/datasets/slow')).status, 504);
});

test('rate limit per credential', async () => {
  const h = api(5);
  let last;
  for (let i = 0; i < 7; i++) last = await get(h, BASE_PATH);
  assert.equal(last.status, 429); assert.ok(Number(last.headers.get('retry-after')) > 0);
});

test('opt-in datasets stay off until READONLY_API_DATASETS names them; the list can switch any dataset off', async () => {
  const h = createReadonlyApi({
    app: { id: 'synthetic-app', name: 'Synthetic', url: 'https://example.test' }, log: () => {},
    datasets: {
      open: { description: 'open', list: async () => ({ data: [1] }) },
      sensitive: { description: 'sensitive', optIn: true, list: async () => ({ data: [2] }), detail: async () => ({ data: 2 }) },
    },
  });
  let r = await get(h, BASE_PATH + '/datasets/sensitive');
  assert.equal(r.status, 403); assert.equal((await body(r)).error.code, 'dataset_disabled');
  assert.equal((await get(h, BASE_PATH + '/datasets/sensitive/x1')).status, 403);
  const m = (await body(await get(h, BASE_PATH))).data.datasets;
  assert.deepEqual(m.map((d) => [d.name, d.enabled, d.opt_in]), [['open', true, false], ['sensitive', false, true]]);
  const e = env({ READONLY_API_DATASETS: 'sensitive' });
  assert.equal((await get(h, BASE_PATH + '/datasets/sensitive', { e })).status, 200);
  assert.equal((await get(h, BASE_PATH + '/datasets/open', { e })).status, 403, 'when the list is set it is the full list');
});

test('a timeout aborts the source signal, and abandoned reads count against the concurrency cap', async () => {
  let aborted = 0; const pending = [];
  const h = createReadonlyApi({
    app: { id: 'synthetic-app', name: 'Synthetic', url: 'https://example.test' }, log: () => {}, timeoutMs: 20, maxConcurrent: 1,
    datasets: {
      stuck: { description: 'stuck', list: ({ signal }) => new Promise((res) => { signal.addEventListener('abort', () => aborted++); pending.push(res); }) },
      quick: { description: 'quick', list: async () => ({ data: [] }) },
    },
  });
  const r = await get(h, BASE_PATH + '/datasets/stuck');
  assert.equal(r.status, 504); assert.equal(aborted, 1);
  // the stuck read has not ended, so the instance refuses more source work instead of piling it up
  const busy = await get(h, BASE_PATH + '/datasets/quick');
  assert.equal(busy.status, 503); assert.equal((await body(busy)).error.code, 'busy'); assert.equal(busy.headers.get('retry-after'), '5');
  pending.forEach((res) => res({ data: [] })); await new Promise((r2) => setTimeout(r2, 5));
  assert.equal((await get(h, BASE_PATH + '/datasets/quick')).status, 200);
});

test('a source that rejects with an AbortError is reported as a timeout', async () => {
  const h = createReadonlyApi({
    app: { id: 'synthetic-app', name: 'Synthetic', url: 'https://example.test' }, log: () => {}, timeoutMs: 20,
    datasets: { f: { description: 'f', list: ({ signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))) } },
  });
  const r = await get(h, BASE_PATH + '/datasets/f');
  assert.equal(r.status, 504); assert.equal((await body(r)).error.code, 'source_timeout');
});
