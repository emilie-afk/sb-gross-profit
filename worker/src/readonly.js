/**
 * readonly.js — GET /api/readonly/v1[...] for the management dashboard's server (contract v1; core: readonly-api.js)
 * ==================================================================================================================
 * Its own credential (Authorization: Bearer READONLY_API_TOKEN, plus READONLY_API_TOKEN_NEXT during a rotation),
 * switched on only by READONLY_API_ENABLED = "true". Separate from X-Reporting-Secret (the Marketing Dashboard) and
 * from every other class; auth.js refuses every route when the read-only token equals another secret.
 *
 * Serves PUBLISHED weekly gross profit only, built by reporting.js (the same records the Marketing Dashboard reads),
 * so figures always match the app's published weeks: drafts, blocked, provisional-unpublished and superseded
 * revisions never appear. Gross Profit owns profit and costs; `gross_profit_revenue_basis` is the revenue that
 * profit was calculated on (use it for margin, never another app's revenue). Per-vendor breakdowns are withheld
 * pending a field-access decision (vendor labels are treated as confidential). D1 cost per call: the same bounded
 * reads as /v1/reporting/weeks (limit + 1 snapshot rows plus two aggregate queries).
 */
import { createReadonlyApi, invalid, unavailable, notFound, encodeCursor } from './readonly-api.js';
import { reportingWeeksData } from './reporting.js';

export const app = { id: 'sb-gross-profit', name: 'Gross Profit Calculator', url: 'https://sb-profit.netlify.app/',
  notes: ['Published weeks only. Week = Monday to Sunday, America/Los_Angeles.', 'Per-vendor breakdowns are withheld pending a field-access decision.'] };
const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;
export const OTHER_SECRETS = ['INGEST_SECRET', 'ADMIN_SECRET', 'SESSION_SIGNING_KEY', 'VERIFY_SECRET', 'DASHBOARD_READER_SECRET', 'GATE_SECRET', 'REPORTING_SECRET', 'REPORTING_SECRET_NEXT'];

async function weeksPage(env, query, extra = {}) {
  const u = new URL('https://readonly.invalid/');
  if (query.from) u.searchParams.set('from', query.from);
  if (query.to) u.searchParams.set('to', query.to);
  if (query.cursor) { if (typeof query.cursor.w !== 'string' || !WEEK_RE.test(query.cursor.w)) throw invalid('Invalid cursor.'); u.searchParams.set('cursor', query.cursor.w); }
  u.searchParams.set('limit', String(extra.limit ?? query.limit));
  try { return await reportingWeeksData(u, env); }
  catch (e) { if (e && e.status === 400) throw invalid('Invalid query.'); throw unavailable('The weekly results could not be read.'); }
}
const encodeNext = (w) => encodeCursor({ w });
const strip = (w) => ({ ...w, days: (w.days || []).map(({ vendors, ...d }) => d) });

export const readonlyHandler = createReadonlyApi({
  app, otherSecrets: OTHER_SECRETS,
  datasets: {
    weeks: {
      description: 'Published weekly gross profit (Shopify store scope): totals, completeness, revision, and per business date totals.',
      pollMinutes: 360, cacheMs: 60_000, timezone: 'America/Los_Angeles', currency: 'USD', units: { amounts: 'dollars' },
      query: { dates: { maxDays: 731 }, page: { default: 26, max: 52 } },
      list: async ({ env, query }) => {
        const r = await weeksPage(env, query);
        const data = r.weeks.map(strip);
        const reasons = [...new Set(data.flatMap((w) => w.completeness_reasons))];
        const next = r.next_cursor ? encodeNext(r.next_cursor) : null;
        const updated = data.map((w) => w.published_at).filter(Boolean).sort().pop() || null;
        return { data, data_updated_at: updated, pagination: { limit: query.limit, next_cursor: next, has_more: !!next },
          status: !data.length ? 'empty' : data.some((w) => w.completeness !== 'complete') ? 'partial' : 'ok', status_reasons: reasons,
          filters: { publication: 'published_only' } };
      },
      idRe: /^gp:week:\d{4}-\d{2}-\d{2}$/,
      detail: async ({ env }, id) => {
        const week = id.slice(8);
        const r = await weeksPage(env, { from: week, to: week, limit: 1 });
        const w = r.weeks.find((x) => x.id === id);
        if (!w) throw notFound('No published result for this week.');
        return { data: strip(w), data_updated_at: w.published_at, status: w.completeness === 'complete' ? 'ok' : 'partial', status_reasons: w.completeness_reasons };
      },
    },
  },
});
export const isReadonlyPath = (p) => p === '/api/readonly/v1' || p.startsWith('/api/readonly/v1/');
