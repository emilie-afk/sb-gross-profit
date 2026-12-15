// Read-only reporting API (contract v1) for a separate management dashboard's server.
//
//   GET /api/readonly/v1                       what this app offers (datasets, filters, limits)
//   GET /api/readonly/v1/datasets/:name        a list (bounded, paginated where needed)
//   GET /api/readonly/v1/datasets/:name/:id    one record, where the dataset has records
//   Authorization: Bearer <READONLY_API_TOKEN>
//
// Rules this module enforces for every route of the read-only API:
// - Its own credential only (READONLY_API_TOKEN, plus READONLY_API_TOKEN_NEXT during a rotation). Sessions,
//   site passwords, collector and other machine secrets are never accepted here, and this credential reaches
//   nothing else in the app. A token shorter than 32 characters counts as not set.
// - Off unless READONLY_API_ENABLED is exactly "true" (503 reporting_disabled). Enabled without a usable token, or
//   with a token equal to another configured secret of the app, it fails closed (503). These checks only ever switch
//   this API off: they never change how the app's other routes authenticate.
// - Datasets can be switched on one by one: READONLY_API_DATASETS (comma-separated names), when set, is the full list
//   served. A dataset marked optIn (sensitive or not yet approved) is served only when that list names it, so it stays
//   off by default (403 dataset_disabled).
// - Each source read gets an AbortSignal (ctx.signal) that fires at the timeout; sources pass it on where they can
//   (fetch, database statement timeouts). A read that cannot be cancelled keeps counting against a small per-instance
//   concurrency cap until it really ends, so abandoned work cannot pile up (503 busy).
// - GET and HEAD only. Nothing here writes, generates, checks, collects, sends or calls a paid service.
// - The credential is never accepted in the address; responses are private and never cached by intermediaries;
//   no CORS headers (CORS is not authentication, and the caller is a server).
// - Errors are { error: { code, message, ref } } with fixed messages: no stack, SQL or upstream text.
// - Logs carry a code and a reference only, never a credential or response content.
//
// This file is self-contained on purpose: each app keeps its own copy and its own credential.
export const SCHEMA_VERSION = '1.0';
export const BASE_PATH = '/api/readonly/v1';
const MIN_TOKEN = 32;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ApiError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || null; }
}
export const invalid = (msg) => new ApiError(400, 'invalid_request', msg);
export const notFound = (msg = 'No such record.') => new ApiError(404, 'not_found', msg);
/** The source the app reads from could not be read right now (nothing usable to return). */
export const unavailable = (msg = 'The source data is unavailable right now.') => new ApiError(503, 'source_unavailable', msg);
/** Throws if the read was abandoned (timeout); call between steps of a long read so it stops early. */
export function checkAborted(signal) { if (signal && signal.aborted) throw new ApiError(504, 'source_timeout', 'The source did not answer in time.'); }

/** Names of the datasets switched on for this deployment (see READONLY_API_DATASETS). */
export function enabledDatasets(datasets, env) {
  const raw = getEnv(env, 'READONLY_API_DATASETS').trim();
  const listed = raw ? new Set(raw.split(',').map((x) => x.trim()).filter(Boolean)) : null;
  const on = new Set();
  for (const [name, d] of Object.entries(datasets)) if (listed ? listed.has(name) : !d.optIn) on.add(name);
  return on;
}

const enc = new TextEncoder();
async function sha256(s) { return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', enc.encode(s))); }
/** Constant-time comparison of two strings (hashed first, so lengths never leak). */
export async function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
/** Non-secret key identifier (for rotation checks): 16 hex characters of SHA-256 over a fixed prefix and the key. */
export async function keyId(token) { return hex(await sha256('sb-readonly-key-id:' + token)).slice(0, 16); }
const ref = () => hex(globalThis.crypto.getRandomValues(new Uint8Array(6)));

const getEnv = (env, k) => { const v = env && typeof env.get === 'function' ? env.get(k) : env ? env[k] : undefined; return typeof v === 'string' ? v : ''; };

/** Opaque cursor: base64url of a small JSON object. */
const b64u = (str) => btoa(String.fromCharCode(...enc.encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
export function encodeCursor(obj) {
  return b64u(JSON.stringify(obj));
}
export function decodeCursor(s) {
  if (s == null) return null;
  if (typeof s !== 'string' || s.length > 400 || !/^[A-Za-z0-9_-]+$/.test(s)) throw invalid('Invalid cursor.');
  try { const v = JSON.parse(unb64u(s)); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* fall through */ }
  throw invalid('Invalid cursor.');
}

/** Offset pagination over an in-memory list (lists the app already holds bounded). */
export function paginate(items, q) {
  const offset = q.cursor ? Number(q.cursor.o) : 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > items.length) throw invalid('Invalid cursor.');
  const page = items.slice(offset, offset + q.limit);
  const next = offset + q.limit < items.length ? encodeCursor({ o: offset + q.limit }) : null;
  return { page, pagination: { limit: q.limit, next_cursor: next, has_more: next !== null, total: items.length } };
}

const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const isDate = (s) => DATE_RE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

/**
 * Parses and validates the query for one dataset. Unknown parameters are refused so a caller never believes a
 * filter was applied when it was not.
 *   spec.params: { name: { re?: RegExp, values?: string[] } }   extra filters this dataset supports
 *   spec.dates:  { maxDays, required? }                           from/to support (inclusive dates)
 *   spec.page:   { default, max }                                 limit/cursor support
 */
export function parseQuery(url, spec) {
  const allowed = new Set(Object.keys(spec.params || {}));
  if (spec.dates) { allowed.add('from'); allowed.add('to'); }
  if (spec.page) { allowed.add('limit'); allowed.add('cursor'); }
  const q = { filters: {} };
  for (const k of new Set(url.searchParams.keys())) {
    if (!allowed.has(k)) throw invalid(`Unknown parameter: ${k.slice(0, 40)}.`);
    if (url.searchParams.getAll(k).length > 1) throw invalid(`Repeat a parameter at most once: ${k.slice(0, 40)}.`);
  }
  for (const [k, rule] of Object.entries(spec.params || {})) {
    const v = url.searchParams.get(k);
    if (v === null) continue;
    if (v.length > 120 || (rule.values && !rule.values.includes(v)) || (rule.re && !rule.re.test(v))) throw invalid(`Invalid value for ${k}.`);
    q.filters[k] = v;
  }
  if (spec.dates) {
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    if ((from !== null && !isDate(from)) || (to !== null && !isDate(to))) throw invalid('from and to must be dates (YYYY-MM-DD).');
    if (spec.dates.required && (from === null || to === null)) throw invalid('from and to are required.');
    if (from && to && to < from) throw invalid('to must be on or after from.');
    if (from && to && dayDiff(from, to) + 1 > spec.dates.maxDays) throw invalid(`The date range may cover at most ${spec.dates.maxDays} days.`);
    q.from = from; q.to = to;
    if (from && !to) q.to = addDays(from, spec.dates.maxDays - 1);
    if (to && !from) q.from = addDays(to, -(spec.dates.maxDays - 1));
  }
  if (spec.page) {
    const raw = url.searchParams.get('limit');
    const limit = raw === null ? spec.page.default : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > spec.page.max) throw invalid(`limit must be 1-${spec.page.max}.`);
    q.limit = limit;
    q.cursor = decodeCursor(url.searchParams.get('cursor'));
  }
  return q;
}

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store, private, max-age=0',
  pragma: 'no-cache',
  vary: 'Authorization',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};
function respond(body, status, extra, head) {
  return new Response(head ? null : JSON.stringify(body), { status, headers: { ...HEADERS, ...(extra || {}) } });
}

/** Small fixed-window limiter, per function instance (best effort; no storage is added for this integration). */
function limiter(limit, windowMs) {
  const hits = new Map();
  return (key, now) => {
    const cur = hits.get(key);
    if (!cur || now - cur.start >= windowMs) { hits.set(key, { start: now, n: 1 }); if (hits.size > 5000) hits.clear(); return 0; }
    cur.n += 1;
    return cur.n > limit ? Math.ceil((cur.start + windowMs - now) / 1000) : 0;
  };
}

/**
 * Creates the request handler.
 *   app            { id, name, url }                          the source app (url: its public address)
 *   datasets       { [name]: { description, query, list(ctx), detail?(ctx, id), idRe?, cacheMs?, timezone?, currency? } }
 *   otherSecrets   names of the app's other secrets; the read-only token must differ from each configured one
 *   timeoutMs      bound for one source read (default 8000)
 *   rate           { limit, windowMs } per credential (default 120 per minute)
 *   maxConcurrent  source reads allowed to run at once on one instance (default 4)
 * A dataset may set optIn: true (served only when READONLY_API_DATASETS names it). list/detail receive ctx.signal.
 * A dataset's list/detail returns { data, status?, status_reasons?, data_updated_at?, period?, pagination?, links?,
 * timezone?, currency?, units?, filters?, completeness? }. data_updated_at must come from the source; omitted means unknown.
 * completeness reports what a bounded read covered (records read, unreadable, caps), so truncation is never silent.
 */
export function createReadonlyApi({ app, datasets, otherSecrets = [], timeoutMs = 8000, rate = { limit: 120, windowMs: 60000 }, maxConcurrent = 4, log = defaultLog }) {
  const perToken = limiter(rate.limit, rate.windowMs);
  const failures = limiter(20, 60000);
  const cache = new Map();
  let inFlight = 0; // source reads still running on this instance, including ones a timeout has abandoned

  return async function handle(req, env = (typeof process !== 'undefined' ? process.env : {})) {
    const url = new URL(req.url);
    const head = req.method === 'HEAD';
    const now = Date.now();
    try {
      if (req.method !== 'GET' && !head) throw new ApiError(405, 'method_not_allowed', 'This API is read-only: use GET.', { allow: 'GET, HEAD' });
      for (const k of url.searchParams.keys()) if (/^(token|access_token|api_key|key|secret|auth)$/i.test(k)) throw new ApiError(400, 'credential_in_url', 'Send the credential in the Authorization header, never in the address.');

      // ---- configuration (fail closed) ----
      if (getEnv(env, 'READONLY_API_ENABLED') !== 'true') throw new ApiError(503, 'reporting_disabled', 'The read-only API is switched off for this app.');
      const tokens = ['READONLY_API_TOKEN', 'READONLY_API_TOKEN_NEXT'].map((k) => getEnv(env, k)).filter((t) => t.length >= MIN_TOKEN);
      if (!tokens.length) throw new ApiError(503, 'reporting_not_configured', 'The read-only API has no credential configured.');
      for (const name of otherSecrets) {
        const other = getEnv(env, name);
        if (other) for (const t of tokens) if (await safeEqual(t, other)) throw new ApiError(503, 'reporting_misconfigured', 'The read-only credential must differ from every other secret of this app.');
      }

      // ---- authentication ----
      const ip = req.headers.get('x-nf-client-connection-ip') || req.headers.get('cf-connecting-ip') || 'unknown';
      const m = /^Bearer ([A-Za-z0-9._~+/=-]{1,512})$/.exec(req.headers.get('authorization') || '');
      let slot = 0;
      if (m) for (let i = 0; i < 2; i++) { const t = getEnv(env, i ? 'READONLY_API_TOKEN_NEXT' : 'READONLY_API_TOKEN'); if (t.length >= MIN_TOKEN && await safeEqual(m[1], t)) slot = slot || i + 1; }
      if (!slot) {
        const wait = failures('fail:' + ip, now);
        if (wait) throw new ApiError(429, 'rate_limited', 'Too many failed attempts. Try again later.', { retryAfter: wait });
        throw new ApiError(401, 'unauthorized', 'A valid read-only credential is required.', { auth: true });
      }
      const presented = m[1];
      const kid = await keyId(presented);
      const wait = perToken('tok:' + kid, now);
      if (wait) throw new ApiError(429, 'rate_limited', 'Too many requests. Slow down.', { retryAfter: wait });

      // ---- routing ----
      const path = url.pathname.replace(/\/+$/, '');
      if (!path.startsWith(BASE_PATH)) throw notFound('No such endpoint.');
      const rest = path.slice(BASE_PATH.length);
      const extra = { 'x-readonly-key-slot': String(slot) };
      if (rest === '' || rest === '/meta') {
        if ([...url.searchParams.keys()].length) throw invalid('This endpoint takes no parameters.');
        return respond(envelope(app, null, { data: meta(app, datasets, enabledDatasets(datasets, env)), data_updated_at: null }, {}, now), 200, extra, head);
      }
      const dm = /^\/datasets\/([a-z0-9_-]{1,60})(?:\/([^/]{1,200}))?$/.exec(rest);
      if (!dm) throw notFound('No such endpoint.');
      const ds = Object.prototype.hasOwnProperty.call(datasets, dm[1]) ? datasets[dm[1]] : null;
      if (!ds) throw notFound('No such dataset.');
      if (!enabledDatasets(datasets, env).has(dm[1])) throw new ApiError(403, 'dataset_disabled', 'This dataset is not switched on for this integration.');
      let id = null;
      if (dm[2] !== undefined) {
        if (!ds.detail) throw notFound('This dataset has no record detail.');
        try { id = decodeURIComponent(dm[2]); } catch { throw invalid('Invalid record id.'); }
        if (!(ds.idRe || /^[A-Za-z0-9:._-]{1,160}$/).test(id)) throw invalid('Invalid record id.');
      }
      const q = id === null ? parseQuery(url, ds.query || {}) : parseQuery(url, ds.detailQuery || {});
      // configuration that changes what a dataset returns is part of the key, so a cached answer never outlives it
      const cacheKey = `${dm[1]}|${id ?? ''}|${url.searchParams.toString()}|${getEnv(env, 'READONLY_API_INCLUDE_FIELDS')}`;
      const hit = ds.cacheMs ? cache.get(cacheKey) : null;
      let result;
      if (hit && now - hit.at < ds.cacheMs) result = hit.result;
      else {
        if (inFlight >= maxConcurrent) throw new ApiError(503, 'busy', 'The source is busy. Try again shortly.', { retryAfter: 5 });
        const ac = new AbortController();
        const ctx = { req, url, env, query: q, now: new Date(now), signal: ac.signal };
        inFlight += 1;
        const work = Promise.resolve().then(() => (id === null ? ds.list(ctx) : ds.detail(ctx, id)));
        work.then(() => { inFlight -= 1; }, () => { inFlight -= 1; });
        result = await withTimeout(work, ds.timeoutMs || timeoutMs, ac);
        if (ds.cacheMs) { cache.set(cacheKey, { at: now, result }); if (cache.size > 200) cache.delete(cache.keys().next().value); }
      }
      return respond(envelope(app, dm[1], result, { ...q, ds }, now), 200, extra, head);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, 'internal_error', 'Something went wrong while reading this app.');
      const r = ref();
      if (!(e instanceof ApiError) || err.status >= 500) log({ app: app.id, code: err.code, status: err.status, ref: r });
      const extra = {};
      if (err.extra?.allow) extra.allow = err.extra.allow;
      if (err.extra?.retryAfter) extra['retry-after'] = String(err.extra.retryAfter);
      if (err.extra?.auth) extra['www-authenticate'] = 'Bearer realm="readonly"';
      return respond({ schema_version: SCHEMA_VERSION, app: app.id, error: { code: err.code, message: err.message, ref: r } }, err.status, extra, head);
    }
  };
}

function defaultLog(o) { try { console.error('[readonly-api]', JSON.stringify(o)); } catch { /* never fail on logging */ } }

async function withTimeout(p, ms, ac) {
  let t;
  try {
    return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => { ac?.abort(); rej(new ApiError(504, 'source_timeout', 'The source did not answer in time.')); }, ms); })]);
  } catch (e) {
    // fetch rejects with an AbortError once the signal fires; report it as the timeout it is
    if (ac?.signal.aborted && !(e instanceof ApiError)) throw new ApiError(504, 'source_timeout', 'The source did not answer in time.');
    throw e;
  } finally { clearTimeout(t); }
}

const STATUSES = new Set(['ok', 'empty', 'partial', 'stale']);
function envelope(app, dataset, r, q, now) {
  const ds = q.ds || {};
  const status = r.status && STATUSES.has(r.status) ? r.status : (Array.isArray(r.data) && r.data.length === 0 ? 'empty' : 'ok');
  const updated = typeof r.data_updated_at === 'string' && r.data_updated_at ? r.data_updated_at : null;
  const filters = { ...(q.filters || {}), ...(r.filters || {}) };
  return {
    schema_version: SCHEMA_VERSION,
    app: app.id,
    app_name: app.name,
    dataset,
    generated_at: new Date(now).toISOString(),
    data_updated_at: updated,
    data_updated_at_basis: updated ? (r.data_updated_at_basis || 'source') : 'unknown',
    status,
    status_reasons: Array.isArray(r.status_reasons) ? r.status_reasons : [],
    timezone: r.timezone ?? ds.timezone ?? null,
    currency: r.currency ?? ds.currency ?? null,
    units: r.units ?? ds.units ?? null,
    filters,
    period: r.period ?? (q.from || q.to ? { from: q.from ?? null, to: q.to ?? null } : null),
    pagination: r.pagination ?? null,
    completeness: r.completeness ?? null,
    links: { app: app.url, ...(r.links || {}) },
    data: r.data,
  };
}

function meta(app, datasets, on) {
  return {
    app: { id: app.id, name: app.name, url: app.url },
    contract: { schema_version: SCHEMA_VERSION, base_path: BASE_PATH },
    saved_records: app.savedRecords ?? 'available',
    notes: app.notes || [],
    datasets: Object.entries(datasets).map(([name, d]) => ({
      name, description: d.description, detail: !!d.detail, enabled: on.has(name), opt_in: !!d.optIn,
      filters: Object.keys(d.query?.params || {}),
      dates: d.query?.dates ? { max_days: d.query.dates.maxDays, required: !!d.query.dates.required } : null,
      pagination: d.query?.page ? { default_limit: d.query.page.default, max_limit: d.query.page.max } : null,
      timezone: d.timezone ?? null, currency: d.currency ?? null, cache_seconds: d.cacheMs ? Math.round(d.cacheMs / 1000) : 0,
      recommended_poll_minutes: d.pollMinutes ?? null,
    })),
  };
}

/** Copies only the listed fields (allowlist), turning undefined into null so the schema stays stable. */
export function pick(obj, fields) {
  const out = {};
  for (const f of fields) out[f] = obj == null || obj[f] === undefined ? null : obj[f];
  return out;
}
