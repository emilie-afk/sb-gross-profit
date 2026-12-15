/**
 * GET /api/readonly/v1 — the management dashboard's read-only credential (Bearer READONLY_API_TOKEN).
 * Synthetic snapshots only. Its own credential and nothing else; published weeks only, identical to the reporting
 * records minus the per-vendor breakdown; GET only; no CORS; collisions fail closed; nothing is written but the
 * Worker's own usage meter.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, call, rnd } from './helpers.mjs';

const TOKEN = 'synthetic-readonly-token-' + 'a'.repeat(24);
const ro = (env, p = '', token = TOKEN, method = 'GET', headers = {}) => call(env, method, `/api/readonly/v1${p}`, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });
const rep = (env, q = '') => call(env, 'GET', `/v1/reporting/weeks${q}`, { headers: { 'X-Reporting-Secret': env.REPORTING_SECRET } });
let seq = 0;
async function snap(env, week, { revision = 1, status = 'published', profit = 100, revenue = 400, pstatus = 'complete', partialWeek = null } = {}) {
  const id = `snp_${(++seq).toString(16).padStart(20, '0')}`;
  await env.DB.prepare(`INSERT INTO snapshot (snapshot_id, week_start, revision, status, computed_at, engine_version, catalog_rev, policy, profitability_status, published_at, reason)
    VALUES (?1, ?2, ?3, ?4, '2026-10-01T00:00:00Z', 'test', 'cat-private-rev', '{"locked":true,"secretNote":"policy detail"}', ?5, ?6, 'internal reason text')`)
    .bind(id, week, revision, status, pstatus, status === 'published' ? '2026-10-02T00:00:00Z' : null).run();
  await env.DB.prepare(`INSERT INTO snapshot_totals (snapshot_id, operating_revenue, shopify_net_revenue_incl_pass_through, operating_gp_after_shipping, operating_gp_margin,
      route_collected, route_remitted, route_net, known_product_cogs, known_cost_product_revenue, known_cost_product_gp, known_cost_product_margin,
      missing_cost_revenue, missing_cost_units, missing_cost_lines, cost_coverage_by_revenue, cost_coverage_by_units, shipping_collected, shipping_expense,
      shipstation_expense, hpd_shipping_expense, orders_requiring_shipstation_rate, orders_with_valid_shipstation_rate, shipstation_expense_coverage,
      hpd_orders_actual, hpd_orders_pass_through, insurance_disclosed, profitability_status, labels, revenue_bridge)
    VALUES (?1, ?2, ?2, ?3, 25, 1, 1, 0, 200, ?2, 200, 50, 0, 0, 0, 100, 100, 20, 30, 30, 0, 10, 10, 100, 0, 0, 0, ?4, ?5, '{"orders":["#100001"]}')`)
    .bind(id, revenue, profit, pstatus, JSON.stringify(partialWeek ? { partialWeek } : {})).run();
  return id;
}
const weeks = ['2026-08-31', '2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28'];
const roEnv = (extra = {}) => makeEnv({ READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, REPORTING_SECRET: rnd(), DASHBOARD_READER_SECRET: rnd(), VERIFY_SECRET: rnd(), GATE_SECRET: rnd(), ...extra });

test('off, unset and colliding tokens fail closed; other credentials never work', async () => {
  const env = await roEnv();
  assert.equal((await ro({ ...env, READONLY_API_ENABLED: 'false' })).status, 503);
  assert.equal((await ro({ ...env, READONLY_API_TOKEN: '' })).json.error.code, 'reporting_not_configured');
  for (const other of [env.ADMIN_SECRET, env.INGEST_SECRET, env.REPORTING_SECRET, env.DASHBOARD_READER_SECRET, env.VERIFY_SECRET, env.GATE_SECRET, env.SESSION_SIGNING_KEY]) {
    assert.equal((await ro(env, '/datasets/weeks', other)).status, 401);
  }
  assert.equal((await ro(env, '/datasets/weeks', null, 'GET', { 'X-Reporting-Secret': env.REPORTING_SECRET })).status, 401);
  // A read-only token equal to another secret switches off only the read-only API; the app's own routes keep working
  // exactly as before, whether the read-only API is on or off, and gain no new way in.
  for (const name of ['ADMIN_SECRET', 'REPORTING_SECRET', 'INGEST_SECRET']) {
    for (const enabled of ['true', 'false']) {
      const bad = { ...env, READONLY_API_ENABLED: enabled, READONLY_API_TOKEN: env[name] };
      const r = await ro(bad, '/datasets/weeks', env[name]);
      assert.equal(r.status, 503); assert.equal(r.json.error.code, enabled === 'true' ? 'reporting_misconfigured' : 'reporting_disabled');
      assert.equal((await call(bad, 'GET', '/v1/admin/settings', { headers: { 'X-Admin-Secret': env.ADMIN_SECRET } })).status, 200, `${name} ${enabled}`);
      assert.equal((await rep(bad, '?from=2026-08-01&to=2026-12-31')).status, 200);
      assert.equal((await call(bad, 'GET', '/v1/admin/settings', { headers: { 'X-Admin-Secret': env.REPORTING_SECRET } })).status === 200, false, 'no extra permission');
    }
  }
});

test('the read-only token opens nothing else and cannot write', async () => {
  const env = await roEnv();
  for (const [m, p] of [['GET', '/v1/weeks'], ['GET', '/v1/reporting/weeks'], ['GET', '/v1/admin/settings'], ['POST', '/v1/admin/publish'], ['POST', '/v1/collect/orders']]) {
    const r = await call(env, m, p, { headers: { Authorization: `Bearer ${TOKEN}`, 'X-Reporting-Secret': TOKEN, 'X-Admin-Secret': TOKEN, 'X-Ingest-Secret': TOKEN } });
    assert.ok([400, 401, 403, 404].includes(r.status), `${m} ${p} → ${r.status}`);
  }
  for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await ro(env, '/datasets/weeks', TOKEN, m)).status, 405);
});

test('published weeks only; same figures as the reporting records; vendor breakdown withheld; no CORS', async () => {
  const env = await roEnv();
  await snap(env, weeks[0], { pstatus: 'complete' });
  await snap(env, weeks[1], { pstatus: 'provisional_missing_costs_and_shipping' });
  await snap(env, weeks[2], { status: 'draft' });
  await snap(env, weeks[3], { status: 'blocked' });
  const before = (await env.DB.prepare("SELECT (SELECT COUNT(*) FROM snapshot) s, (SELECT COUNT(*) FROM settings) t").first());
  const r = await ro(env, '/datasets/weeks?from=2026-08-01&to=2026-12-31', TOKEN, 'GET', { Origin: 'https://sb-profit.netlify.app' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(r.json.data.map((w) => w.id), [`gp:week:${weeks[0]}`, `gp:week:${weeks[1]}`]);
  const theirs = (await rep(env, '?from=2026-08-01&to=2026-12-31')).json.weeks;
  assert.deepEqual(r.json.data.map((w) => w.totals), theirs.map((w) => w.totals));
  assert.deepEqual(r.json.data.map((w) => ({ ...w, days: w.days })), theirs.map((w) => ({ ...w, days: w.days.map(({ vendors, ...d }) => d) })));
  assert.ok(r.json.data.every((w) => w.days.every((d) => !('vendors' in d))));
  assert.equal(r.json.status, 'partial'); assert.deepEqual(r.json.status_reasons, ['missing_product_costs', 'missing_shipping_costs']);
  assert.equal(r.json.timezone, 'America/Los_Angeles'); assert.equal(r.json.currency, 'USD');
  assert.equal(r.json.data_updated_at, '2026-10-02T00:00:00Z');
  const text = JSON.stringify(r.json);
  for (const s of ['policy detail', 'internal reason text', '#100001', 'cat-private-rev']) assert.ok(!text.includes(s), s);
  const after = (await env.DB.prepare("SELECT (SELECT COUNT(*) FROM snapshot) s, (SELECT COUNT(*) FROM settings) t").first());
  assert.deepEqual(after, before);
  const d = await ro(env, `/datasets/weeks/gp:week:${weeks[0]}`);
  assert.equal(d.status, 200); assert.equal(d.json.data.id, `gp:week:${weeks[0]}`);
  assert.equal((await ro(env, `/datasets/weeks/gp:week:${weeks[2]}`)).status, 404, 'a draft week is not found');
});

test('pagination, limits and empty results', async () => {
  const env = await roEnv();
  for (const w of weeks) await snap(env, w);
  const p1 = await ro(env, '/datasets/weeks?limit=2');
  assert.deepEqual(p1.json.data.map((w) => w.period.week_start), weeks.slice(0, 2));
  const p2 = await ro(env, `/datasets/weeks?limit=2&cursor=${p1.json.pagination.next_cursor}`);
  assert.deepEqual(p2.json.data.map((w) => w.period.week_start), weeks.slice(2, 4));
  assert.equal((await ro(env, '/datasets/weeks?limit=53')).status, 400);
  assert.equal((await ro(env, '/datasets/weeks?from=2020-01-01&to=2026-01-01')).status, 400);
  const e = await ro(env, '/datasets/weeks?from=2020-01-01&to=2020-02-01');
  assert.equal(e.json.status, 'empty'); assert.deepEqual(e.json.data, []);
});
