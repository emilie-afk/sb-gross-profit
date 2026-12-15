/**
 * reporting.js — GET /v1/reporting/weeks (X-Reporting-Secret only)
 * ==================================================================
 * Read-only weekly gross-profit totals for the Marketing Dashboard's server. One record per PUBLISHED week:
 * drafts, blocked, provisional and superseded revisions are never returned, so a figure reaches the dashboard
 * only after it passed this app's own publication controls. A later published revision of the same week replaces
 * the earlier one under the same record id with a higher revision number.
 *
 * Returned per week: stable ids, the reporting dates and timezone, the scope (the Shopify store), completeness,
 * revision and publication times, store-level totals, and the same totals by order date ("days": operating
 * revenue, known product cost, shipping expense and operating GP summed over the week's orders per business date,
 * as the dashboard's period view adds them up), and per day the product figures by store/vendor ("days[].vendors":
 * units, known-cost product revenue, known product cost, known-cost product GP before shipping, and the product
 * revenue and lines whose cost is missing; the same lines and labels as the app's store breakdown). Never
 * returned: orders, order lines, SKUs, customers, catalog or policy detail, verification reports, publication
 * holds, actors, notes or any secret.
 *
 * Paginated in week order with an opaque cursor (the last week returned). D1 cost: at most limit + 1 rows.
 */
import { ApiError, json, intParam, WEEK_RE } from './http.js';
import { getSettings } from './db.js';
import { DEFAULT_REPORTING_TIMEZONE } from '../../shared/schedule.js';
import { PROFITABILITY_STATUS } from '../../shared/metrics.js';

export const REPORTING_PAGE_MAX = 52;
export const REPORTING_SCHEMA_VERSION = 1;

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const P = s => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const num = v => (v === null || v === undefined ? null : Number(v));

/** complete | provisional | partial, with the plain reasons. A partial week (store start mid-week) is partial. */
export function completenessOf(profitabilityStatus, partialWeek) {
  const reasons = [];
  if (profitabilityStatus === PROFITABILITY_STATUS.PROVISIONAL_MISSING_COSTS || profitabilityStatus === PROFITABILITY_STATUS.PROVISIONAL_MISSING_COSTS_AND_SHIPPING) reasons.push('missing_product_costs');
  if (profitabilityStatus === PROFITABILITY_STATUS.PROVISIONAL_MISSING_SHIPPING || profitabilityStatus === PROFITABILITY_STATUS.PROVISIONAL_MISSING_COSTS_AND_SHIPPING) reasons.push('missing_shipping_costs');
  if (profitabilityStatus === PROFITABILITY_STATUS.PROVISIONAL_HPD_PASS_THROUGH) reasons.push('assumed_dropship_shipping');
  if (profitabilityStatus && !Object.values(PROFITABILITY_STATUS).includes(profitabilityStatus)) reasons.push('unknown_status');
  if (partialWeek) reasons.push('partial_week');
  const completeness = partialWeek ? 'partial' : reasons.length ? 'provisional' : 'complete';
  return { completeness, reasons };
}

const c2 = v => Math.round((Number(v) || 0) * 100) / 100;
/**
 * Totals by business date for the given snapshots, summed inside D1 (no order row reaches the Worker): chunked
 * snapshots from their stored order parts' text, row snapshots from snapshot_order. Operating GP per day =
 * operating revenue − known product cost − shipping expense, as the dashboard's period view computes it.
 */
async function dayTotals(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const list = JSON.stringify(ids);
  const [chunked, rows] = await db.batch([
    db.prepare(`SELECT b.snapshot_id AS id, json_extract(o.value, '$.business_date') AS d, COUNT(*) AS n,
        SUM(COALESCE(json_extract(o.value, '$.operating_revenue'), 0)) AS rev, SUM(COALESCE(json_extract(o.value, '$.known_product_cogs'), 0)) AS cogs,
        SUM(COALESCE(json_extract(o.value, '$.ship_paid'), 0)) AS ship
      FROM snapshot_blob b, json_each(b.body_text, '$.orders') o
      WHERE b.snapshot_id IN (SELECT value FROM json_each(?1)) AND b.part >= 'orders:' AND b.part < 'orders;' AND b.body_text IS NOT NULL
      GROUP BY b.snapshot_id, d`).bind(list),
    db.prepare(`SELECT o.snapshot_id AS id, o.business_date AS d, COUNT(*) AS n, SUM(COALESCE(o.operating_revenue, 0)) AS rev,
        SUM(COALESCE(o.known_product_cogs, 0)) AS cogs, SUM(COALESCE(o.ship_paid, 0)) AS ship
      FROM snapshot_order o WHERE o.snapshot_id IN (SELECT value FROM json_each(?1)) GROUP BY o.snapshot_id, o.business_date`).bind(list),
  ]);
  for (const r of [...(chunked.results || []), ...(rows.results || [])]) {
    if (typeof r.d !== 'string' || !WEEK_RE.test(r.d)) continue;
    const rev = c2(r.rev), cogs = c2(r.cogs), ship = c2(r.ship);
    (out.get(r.id) || out.set(r.id, []).get(r.id)).push({ date: r.d, orders: Number(r.n), gross_profit: c2(rev - cogs - ship),
      gross_profit_revenue_basis: rev, product_cost: cogs, shipping_cost: ship });
  }
  for (const v of out.values()) v.sort((a, b) => (a.date < b.date ? -1 : 1));
  return out;
}

/**
 * Product figures per business date and store (the line's store label, as in the app's store breakdown), summed
 * inside D1: product lines only (Route, gift cards and shipping-only rows never count), each line dated by its
 * order's business date. Chunked snapshots join each lines:k part to its orders:k part; row snapshots join
 * snapshot_line to snapshot_order. A line whose cost is missing adds to missing_cost_* only, never to profit.
 */
async function vendorDayTotals(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const list = JSON.stringify(ids);
  const select = (src) => `SELECT ln.sid AS id, od.d AS d, COALESCE(NULLIF(TRIM(ln.store), ''), 'Unknown') AS store,
      SUM(COALESCE(ln.qty, 0)) AS units,
      SUM(CASE WHEN ln.cogs IS NOT NULL THEN COALESCE(ln.rev, 0) ELSE 0 END) AS krev,
      SUM(CASE WHEN ln.cogs IS NOT NULL THEN ln.cogs ELSE 0 END) AS kcogs,
      SUM(CASE WHEN ln.cogs IS NULL THEN COALESCE(ln.rev, 0) ELSE 0 END) AS mrev,
      SUM(CASE WHEN ln.cogs IS NULL THEN 1 ELSE 0 END) AS mlines
    FROM ${src}
    WHERE json_extract(ln.flags, '$.isProductLine') = 1
    GROUP BY ln.sid, od.d, store`;
  const [chunked, rows] = await db.batch([
    db.prepare(select(`(SELECT lb.snapshot_id AS sid, substr(lb.part, 7) AS k, json_extract(l.value, '$.order_name') AS n,
          json_extract(l.value, '$.store') AS store, json_extract(l.value, '$.qty') AS qty, json_extract(l.value, '$.contract_revenue') AS rev,
          json_extract(l.value, '$.line_cogs') AS cogs, json_extract(l.value, '$.flags') AS flags
        FROM snapshot_blob lb, json_each(lb.body_text, '$.lines') l
        WHERE lb.snapshot_id IN (SELECT value FROM json_each(?1)) AND lb.part >= 'lines:' AND lb.part < 'lines;' AND lb.body_text IS NOT NULL) ln
      JOIN (SELECT ob.snapshot_id AS sid, substr(ob.part, 8) AS k, json_extract(o.value, '$.order_name') AS n, json_extract(o.value, '$.business_date') AS d
        FROM snapshot_blob ob, json_each(ob.body_text, '$.orders') o
        WHERE ob.snapshot_id IN (SELECT value FROM json_each(?1)) AND ob.part >= 'orders:' AND ob.part < 'orders;' AND ob.body_text IS NOT NULL) od
      ON od.sid = ln.sid AND od.k = ln.k AND od.n = ln.n`)).bind(list),
    db.prepare(select(`(SELECT snapshot_id AS sid, order_name AS n, store, qty, contract_revenue AS rev, line_cogs AS cogs, flags
        FROM snapshot_line WHERE snapshot_id IN (SELECT value FROM json_each(?1))) ln
      JOIN (SELECT snapshot_id AS sid, order_name AS n, business_date AS d FROM snapshot_order WHERE snapshot_id IN (SELECT value FROM json_each(?1))) od
      ON od.sid = ln.sid AND od.n = ln.n`)).bind(list),
  ]);
  for (const r of [...(chunked.results || []), ...(rows.results || [])]) {
    if (typeof r.d !== 'string' || !WEEK_RE.test(r.d)) continue;
    const byDay = out.get(r.id) || out.set(r.id, new Map()).get(r.id);
    const krev = c2(r.krev), kcogs = c2(r.kcogs);
    (byDay.get(r.d) || byDay.set(r.d, []).get(r.d)).push({ vendor: String(r.store).slice(0, 120), units: Number(r.units) || 0,
      known_cost_revenue: krev, known_product_cost: kcogs, known_cost_gp: c2(krev - kcogs),
      missing_cost_revenue: c2(r.mrev), missing_cost_lines: Number(r.mlines) || 0 });
  }
  for (const byDay of out.values()) for (const v of byDay.values()) v.sort((a, b) => b.known_cost_revenue - a.known_cost_revenue || (a.vendor < b.vendor ? -1 : 1));
  return out;
}

export async function reportingWeeks(request, env) {
  const out = await reportingWeeksData(new URL(request.url), env);
  return json(out, 200, { 'Cache-Control': 'no-store' });
}

/** The published weekly records as data (shared by /v1/reporting/weeks and the read-only API). */
export async function reportingWeeksData(url, env) {
  for (const k of url.searchParams.keys()) if (!['from', 'to', 'cursor', 'limit'].includes(k)) throw new ApiError(400, 'bad_query', `Unknown parameter ${k}`);
  const from = url.searchParams.get('from') || '0000-01-01';
  const to = url.searchParams.get('to') || '9999-12-31';
  const cursor = url.searchParams.get('cursor');
  if (!WEEK_RE.test(from) || !WEEK_RE.test(to) || (cursor !== null && !WEEK_RE.test(cursor))) throw new ApiError(400, 'bad_query', 'from, to and cursor must be YYYY-MM-DD');
  if (from > to) throw new ApiError(400, 'bad_query', 'from must not be after to');
  const limit = intParam(url, 'limit', 26, { min: 1, max: REPORTING_PAGE_MAX });

  const rows = (await env.DB.prepare(`SELECT s.snapshot_id, s.week_start, s.revision, s.computed_at, s.published_at, s.profitability_status,
      t.operating_revenue, t.operating_gp_after_shipping, t.known_product_cogs, t.shipping_expense,
      t.known_cost_product_revenue, t.missing_cost_revenue, t.missing_cost_lines, t.cost_coverage_by_revenue,
      t.orders_requiring_shipstation_rate, t.orders_with_valid_shipstation_rate, json_extract(t.labels, '$.partialWeek') AS partial_week
    FROM snapshot s JOIN snapshot_totals t ON t.snapshot_id = s.snapshot_id
    WHERE s.status = 'published' AND s.week_start >= ?1 AND s.week_start <= ?2 AND (?3 IS NULL OR s.week_start > ?3)
    ORDER BY s.week_start LIMIT ?4`).bind(from, to, cursor, limit + 1).all()).results || [];

  const page = rows.slice(0, limit);
  const days = await dayTotals(env.DB, page.map(r => r.snapshot_id));
  const vendorDays = await vendorDayTotals(env.DB, page.map(r => r.snapshot_id));
  const settings = await getSettings(env.DB);
  const timezone = settings.store_timezone || DEFAULT_REPORTING_TIMEZONE;
  const weeks = page.map(r => {
    const partialWeek = P(r.partial_week);
    const { completeness, reasons } = completenessOf(r.profitability_status, partialWeek);
    return {
      id: `gp:week:${r.week_start}`,                 // stable per week; a new published revision keeps it
      snapshot_id: r.snapshot_id,                    // this exact revision
      revision: r.revision,
      period: { start: partialWeek?.reportingStart || r.week_start, end: addDays(r.week_start, 6), week_start: r.week_start, granularity: partialWeek ? 'custom' : 'week', timezone },
      scope: { key: 'shopify_store', label: 'Shopify store (all Shopify sales channels; Route protection excluded)' },
      completeness, completeness_reasons: reasons,
      computed_at: r.computed_at, published_at: r.published_at,
      currency: 'USD',
      totals: {
        gross_profit: num(r.operating_gp_after_shipping),            // operating GP after shipping
        gross_profit_revenue_basis: num(r.operating_revenue),        // the revenue that profit was calculated on
        product_cost: num(r.known_product_cogs),                     // known product costs only; see missing_cost_*
        shipping_cost: num(r.shipping_expense),
        known_cost_product_revenue: num(r.known_cost_product_revenue),
        missing_cost_revenue: num(r.missing_cost_revenue),
        missing_cost_lines: num(r.missing_cost_lines),
        cost_coverage_by_revenue_pct: num(r.cost_coverage_by_revenue),
        orders_requiring_shipping_cost: num(r.orders_requiring_shipstation_rate),
        orders_with_shipping_cost: num(r.orders_with_valid_shipstation_rate),
      },
      days: (days.get(r.snapshot_id) || []).filter(d => d.date >= (partialWeek?.reportingStart || r.week_start) && d.date <= addDays(r.week_start, 6))
        .map(d => ({ ...d, vendors: vendorDays.get(r.snapshot_id)?.get(d.date) || [] })),
    };
  });
  return {
    ok: true, schema_version: REPORTING_SCHEMA_VERSION, source: 'sb-gross-profit', status_filter: 'published',
    weeks, next_cursor: rows.length > limit ? page[page.length - 1].week_start : null,
  };
}
