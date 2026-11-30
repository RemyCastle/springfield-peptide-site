/**
 * Tests for the Remy Admin link (feat/remy-admin-link): read-only service token + signed hand-off.
 * Node-assert (SPBC's site has no vitest). Run: node scripts/test-remy-admin-link.mjs
 */
import assert from 'node:assert/strict';
import {
  verifyServiceToken,
  requireAdminOrToken,
  requireAdmin,
  verifyHandoffToken,
  verifySession,
  buildSessionValue,
  signHandoff,
  sha256Hex,
  PROXY_SESSION_MAX_AGE_SEC,
} from '../functions/lib/auth.js';
import { onRequestGet as handoffGet } from '../functions/api/admin/handoff.js';
import { onRequestPost as handoffSessionPost } from '../functions/api/admin/handoff-session.js';
import { summarizePlaceQueue } from '../functions/api/admin/place-queue-summary.js';
import { summarizeReceipts } from '../functions/api/admin/receipts-summary.js';
import { summarizeInsights } from '../functions/api/admin/insights-summary.js';

const TOKEN = 'remy-admin-test-token-123';
const HANDOFF_SECRET = 'handoff-test-secret-abc';
const SESSION_SECRET = 'session-test-secret-xyz';

function req(method, path, { token } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  return new Request('https://springfieldpbc.com' + path, { method, headers });
}

// Minimal D1 mock: nonce single-use + session epoch + login-throttle no-ops.
function mockDB({ epoch = 0 } = {}) {
  const nonces = new Set();
  return {
    prepare(sql) {
      let bound = [];
      const api = {
        bind: (...a) => { bound = a; return api; },
        run: async () => {
          if (/INSERT INTO remy_admin_handoff_nonces/i.test(sql)) {
            const n = bound[0];
            if (nonces.has(n)) return { meta: { changes: 0 } };
            nonces.add(n);
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
        first: async () => {
          if (/admin_session_epoch/i.test(sql)) return epoch ? { value: String(epoch) } : null;
          if (/COUNT\(\*\)/i.test(sql)) return { n: 0 }; // throttle: never locked in tests
          return null;
        },
      };
      return api;
    },
  };
}

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; };
const setCookie = (res) => {
  const arr = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return arr[0] || res.headers.get('set-cookie') || '';
};

async function main() {
  const TOKEN_HASH = await sha256Hex(TOKEN);
  const tokEnv = { REMY_ADMIN_TOKEN_SHA256: TOKEN_HASH };
  const now = () => Math.floor(Date.now() / 1000);

  // --- Service token ---
  ok((await verifyServiceToken(req('GET', '/api/admin/insights', { token: TOKEN }), tokEnv)) === true, 'good token verifies');
  ok((await verifyServiceToken(req('GET', '/api/admin/insights', { token: 'wrong' }), tokEnv)) === false, 'wrong token fails');
  ok((await verifyServiceToken(req('GET', '/api/admin/insights'), tokEnv)) === false, 'missing token fails');
  ok((await verifyServiceToken(req('GET', '/api/admin/insights', { token: TOKEN }), {})) === false, 'unset hash = feature off');

  // --- Allow-list gate (no cookie; env has no ADMIN_SESSION_SECRET so verifySession is false) ---
  ok((await requireAdminOrToken(req('GET', '/api/admin/insights-summary', { token: TOKEN }), tokEnv)) === null, 'insights-summary GET + token -> allowed');
  ok((await requireAdminOrToken(req('GET', '/api/admin/insights', { token: TOKEN }), tokEnv))?.status === 401, 'insights FULL + token -> 401 (removed: reorder_due has customer name+email)');
  ok((await requireAdminOrToken(req('GET', '/api/admin/wallet', { token: TOKEN }), tokEnv)) === null, 'wallet GET + token -> allowed');
  ok((await requireAdminOrToken(req('GET', '/api/admin/place-queue-summary', { token: TOKEN }), tokEnv)) === null, 'place-queue-summary GET + token -> allowed');
  ok((await requireAdminOrToken(req('GET', '/api/admin/receipts-summary', { token: TOKEN }), tokEnv)) === null, 'receipts-summary GET + token -> allowed');
  ok((await requireAdminOrToken(req('GET', '/api/admin/receipts', { token: TOKEN }), tokEnv))?.status === 401, 'receipts FULL rows + token -> 401 (removed: subjects/amounts PII; use receipts-summary)');
  ok((await requireAdminOrToken(req('GET', '/api/admin/orders/ABC123', { token: TOKEN }), tokEnv))?.status === 401, 'order DETAIL + token -> 401 (not listed)');
  ok((await requireAdminOrToken(req('POST', '/api/admin/money', { token: TOKEN }), tokEnv))?.status === 401, 'POST + token -> 401 (writes cookie-only)');
  ok((await requireAdminOrToken(req('POST', '/api/admin/orders', { token: TOKEN }), tokEnv))?.status === 401, 'POST to orders (write) + token -> 401');
  ok((await requireAdminOrToken(req('PATCH', '/api/admin/orders/ABC123', { token: TOKEN }), tokEnv))?.status === 401, 'PATCH to orders detail (write) + token -> 401');
  ok((await requireAdminOrToken(req('GET', '/api/admin/codes', { token: TOKEN }), tokEnv))?.status === 401, 'non-listed GET + token -> 401');
  ok((await requireAdminOrToken(req('GET', '/api/admin/supplier-queue', { token: TOKEN }), tokEnv))?.status === 401, 'supplier-queue + token -> 401 (pulled: server-side per-order PII)');
  ok((await requireAdminOrToken(req('GET', '/api/admin/money', { token: TOKEN }), tokEnv))?.status === 401, 'money GET + token -> 401 (removed: full ledger PII)');
  ok((await requireAdminOrToken(req('GET', '/api/admin/orders', { token: TOKEN }), tokEnv))?.status === 401, 'orders LIST + token -> 401 (removed: customer rows)');
  ok((await requireAdminOrToken(req('GET', '/api/admin/insights-summary', { token: 'wrong' }), tokEnv))?.status === 401, 'listed GET + wrong token -> 401');
  ok((await requireAdmin(req('GET', '/api/admin/insights', { token: TOKEN }), tokEnv))?.status === 401, 'requireAdmin stays cookie-only (token -> 401)');

  // --- Hand-off token verification ---
  const hoEnv = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET };
  const validT = await signHandoff(HANDOFF_SECRET, { n: 'nonce-valid', iat: now() });
  ok((await verifyHandoffToken(validT, hoEnv)).ok === true, 'valid hand-off verifies');
  ok((await verifyHandoffToken(validT, {})).reason === 'off', 'hand-off off when secret unset');
  const forged = validT.slice(0, -3) + (validT.slice(-3) === 'AAA' ? 'BBB' : 'AAA');
  ok((await verifyHandoffToken(forged, hoEnv)).reason === 'bad_sig', 'forged signature -> bad_sig');
  ok((await verifyHandoffToken(await signHandoff('other', { n: 'x', iat: now() }), hoEnv)).reason === 'bad_sig', 'wrong-secret signature -> bad_sig');
  ok((await verifyHandoffToken(await signHandoff(HANDOFF_SECRET, { n: 'old', iat: now() - 61 }), hoEnv)).reason === 'expired', 'older than 60s -> expired');
  ok((await verifyHandoffToken(await signHandoff(HANDOFF_SECRET, { n: 'fut', iat: now() + 10 }), hoEnv)).reason === 'future', 'more than 5s future -> refused');
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, DB: mockDB({ epoch: now() }) };
    ok((await verifyHandoffToken(await signHandoff(HANDOFF_SECRET, { n: 'pe', iat: now() - 5 }), env)).reason === 'pre_epoch', 'issued before sign-out-everywhere -> pre_epoch');
  }

  // --- Hand-off deep-link target (re-validated server-side; the hub is not trusted) ---
  {
    const mk = (extra) => signHandoff(HANDOFF_SECRET, { n: 'dl', iat: now(), ...extra });
    const a = await verifyHandoffToken(await mk({ to: 'checkpay' }), hoEnv);
    ok(a.ok && a.payload.to === 'checkpay' && a.payload.order === null, 'valid tab -> to set, order null');
    const b = await verifyHandoffToken(await mk({ to: 'evil' }), hoEnv);
    ok(b.ok && b.payload.to === null && b.payload.order === null, 'unknown tab -> to null (sign-in still OK, lands /admin)');
    const c = await verifyHandoffToken(await mk({ to: 'orders', order: 'WC2WK9LSJH' }), hoEnv);
    ok(c.ok && c.payload.to === 'orders' && c.payload.order === 'WC2WK9LSJH', 'orders + valid order -> both set');
    const d = await verifyHandoffToken(await mk({ to: 'orders', order: 'bad order!' }), hoEnv);
    ok(d.ok && d.payload.to === 'orders' && d.payload.order === null, 'orders + bad order -> order dropped');
    const e = await verifyHandoffToken(await mk({ order: 'WC2WK9LSJH' }), hoEnv);
    ok(e.ok && e.payload.to === null && e.payload.order === null, 'order without to:orders -> ignored');
    const f = await verifyHandoffToken(await mk({ to: 'insights' }), hoEnv);
    ok(f.ok && f.payload.to === 'insights', 'another valid tab -> set');
  }

  // --- Hand-off route (full flow) ---
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'route-ok', iat: now() });
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res.status === 302, 'valid hand-off -> 302');
    ok(res.headers.get('Location') === '/admin', 'redirects to /admin');
    ok(/^spbc_admin=.+/.test(setCookie(res)) && /HttpOnly/.test(setCookie(res)), 'sets the normal spbc_admin cookie');
    const res2 = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res2.status === 401, 'same token again (replay) -> 401');
  }
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=aaa.bbb'), env });
    ok(res.status === 401, 'forged hand-off (route) -> 401');
  }
  {
    const env = { ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() }; // no hand-off secret
    const t = await signHandoff(HANDOFF_SECRET, { n: 'x', iat: now() });
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res.status === 401, 'hand-off off (no secret) -> 401');
  }

  // --- Hand-off ROUTE deep-link: Location carries the allow-listed same-origin fragment ---
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'r-ord', iat: now(), to: 'orders', order: 'WC2WK9LSJH' });
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res.status === 302 && res.headers.get('Location') === '/admin#orders/WC2WK9LSJH', 'route: orders+order -> /admin#orders/<ORDER>');
  }
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'r-tab', iat: now(), to: 'checkpay' });
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res.status === 302 && res.headers.get('Location') === '/admin#checkpay', 'route: tab -> /admin#<tab>');
  }
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'r-evil', iat: now(), to: 'evil', order: 'WC2WK9LSJH' });
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res.status === 302 && res.headers.get('Location') === '/admin', 'route: bad tab -> plain /admin (no fragment, sign-in still ok)');
  }

  // --- /handoff rejects a server-proxy token (domain separation) ---
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'h-proxy', iat: now(), purpose: 'proxy' });
    const res = await handoffGet({ request: req('GET', '/api/admin/handoff?t=' + encodeURIComponent(t)), env });
    ok(res.status === 401, 'browser /handoff + proxy token -> 401 (wrong_purpose)');
  }

  // --- POST /handoff-session: server-side proxy cookie (purpose:"proxy" required) ---
  const postReq = (path, bodyObj) =>
    new Request('https://springfieldpbc.com' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyObj) });
  const cookieReq = (value) => new Request('https://springfieldpbc.com/api/admin/orders', { headers: { Cookie: 'spbc_admin=' + value } });
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'ps-ok', iat: now(), purpose: 'proxy' });
    const res = await handoffSessionPost({ request: postReq('/api/admin/handoff-session', { t }), env });
    ok(res.status === 200, 'proxy token -> 200');
    ok(setCookie(res) === '', 'handoff-session sets NO cookie (returns JSON)');
    const bodyJson = await res.json();
    ok(typeof bodyJson.cookie === 'string' && bodyJson.cookie.includes('.'), 'returns a cookie VALUE in JSON');
    ok(bodyJson.exp > now() && bodyJson.exp <= now() + PROXY_SESSION_MAX_AGE_SEC + 2, 'exp is <= 12h out');
    // The returned value is a real, verifiable spbc_admin session.
    ok((await verifySession(cookieReq(bodyJson.cookie), { ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() })) === true, 'returned proxy cookie verifies as a session');
    // ...and sign-out-everywhere after it was minted kills it (epoch > its iat).
    ok((await verifySession(cookieReq(bodyJson.cookie), { ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB({ epoch: now() + 100 }) })) === false, 'sign-out-everywhere kills the proxy cookie');
  }
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'ps-browser', iat: now() }); // no purpose
    const res = await handoffSessionPost({ request: postReq('/api/admin/handoff-session', { t }), env });
    ok(res.status === 401, 'browser token (no purpose) at /handoff-session -> 401');
  }
  {
    const env = { REMY_ADMIN_HANDOFF_SECRET: HANDOFF_SECRET, ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const t = await signHandoff(HANDOFF_SECRET, { n: 'ps-replay', iat: now(), purpose: 'proxy' });
    ok((await handoffSessionPost({ request: postReq('/api/admin/handoff-session', { t }), env })).status === 200, 'first proxy use -> 200');
    ok((await handoffSessionPost({ request: postReq('/api/admin/handoff-session', { t }), env })).status === 401, 'replayed proxy token -> 401');
  }
  {
    const env = { ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() }; // no handoff secret
    const t = await signHandoff(HANDOFF_SECRET, { n: 'ps-off', iat: now(), purpose: 'proxy' });
    ok((await handoffSessionPost({ request: postReq('/api/admin/handoff-session', { t }), env })).status === 401, 'handoff-session off (no secret) -> 401');
  }
  // verifySession: legacy 7-day cookie still verifies; an expired short session is rejected.
  {
    const env = { ADMIN_SESSION_SECRET: SESSION_SECRET, DB: mockDB() };
    const legacy = (await buildSessionValue(env, {})).value; // default 7d, 2-part payload
    ok((await verifySession(cookieReq(legacy), env)) === true, 'legacy 7-day cookie still verifies');
    const expired = (await buildSessionValue(env, { maxAgeSec: -1 })).value; // exp in the past
    ok((await verifySession(cookieReq(expired), env)) === false, 'expired short session -> false');
  }

  // --- place-queue-summary: shape + NO PII (the summary is built from PII-laden input) ---
  {
    const nowMs = Date.now();
    const paid = [
      { order_number: 'AAA1', status: 'paid', paid_at: new Date(nowMs - 3 * 86400000).toISOString(), customer_email: 'jane@example.com', customer_name: 'Jane Doe', ship_line1: '1 Main St', ship_phone: '5551234', ship_city: 'Townsville' },
      { order_number: 'BBB2', status: 'paid', created_at: new Date(nowMs - 1 * 86400000).toISOString(), customer_email: 'bob@example.com', ship_line1: '2 Oak Ave' },
      { order_number: 'CCC3', status: 'paid', paid_at: new Date(nowMs - 5 * 86400000).toISOString(), customer_email: 'cid@example.com' }, // already placed
    ];
    const s = summarizePlaceQueue(paid, new Set(['CCC3']), nowMs);
    ok(s.ok === true && s.to_place === 2 && s.awaiting_supplier === 1, 'summary counts: 2 to place, 1 awaiting');
    ok(s.orders.length === 2, 'summary lists the 2 to-place orders');
    ok(s.orders.every((o) => Object.keys(o).sort().join(',') === 'days_waiting,order_number,status'), 'each order has ONLY order_number/status/days_waiting');
    ok(s.oldest_days >= 2.9 && s.oldest_days <= 3.1, 'oldest_days ~3 (oldest unplaced order)');
    ok(s.orders[s.orders.length - 1].order_number === 'BBB2', 'newest order is last');
    const str = JSON.stringify(s);
    ok(!str.includes('@'), 'no email addresses in summary JSON');
    ok(!/jane|doe|bob|main st|oak ave|townsville|5551234/i.test(str), 'no names/addresses/phones in summary JSON');
    const piiKey = /name|email|phone|address|line1|line2|ship|city|state|postal|customer|item|amount|total|price/i;
    const walk = (v) => (Array.isArray(v) ? v.every(walk) : v && typeof v === 'object' ? Object.keys(v).every((k) => !piiKey.test(k) && walk(v[k])) : true);
    ok(walk(s), 'no PII-shaped keys anywhere in summary');
  }

  // --- receipts-summary: count + integer ids ONLY (the worker payload is PII-laden) ---
  {
    const workerData = {
      ok: true,
      status: 'pending',
      count: 2,
      hidden_count: 3,
      receipts: [
        { id: 11, subject: 'Payment from Jane Doe', amount_cents: 28000, source: 'gmail', supplied_code: 'WC2WK9', options: [{ order_number: 'ABC123', customer_email: 'jane@example.com' }] },
        { id: 12, subject: 'Cash App $120', amount_cents: 12000, source: 'cashapp', supplied_code: 'DOC24' },
      ],
    };
    const s = summarizeReceipts(workerData);
    ok(Object.keys(s).sort().join(',') === 'count,ids,ok', 'receipts summary has ONLY ok/count/ids');
    ok(s.ok === true && s.count === 2, 'receipts summary count passes through');
    ok(Array.isArray(s.ids) && s.ids.join(',') === '11,12', 'receipts summary ids are the integer row ids');
    ok(s.ids.every((n) => Number.isInteger(n)), 'receipts summary ids are all integers');
    const str = JSON.stringify(s);
    ok(!str.includes('@') && !/jane|doe|payment|cash|gmail|cashapp|WC2WK9|DOC24|280|120/i.test(str), 'no subjects/amounts/codes/emails in receipts summary JSON');
    ok(summarizeReceipts({ ok: true }).count === 0 && summarizeReceipts(null).ids.length === 0, 'missing/empty receipts payload -> count 0, no ids');
  }

  // --- insights-summary: aggregates only, reorder_due (customer name+email) stripped ---
  {
    const fullInsights = {
      ok: true,
      generated_at: '2026-11-29T00:00:00.000Z',
      funnel: { created: 10, paid: 7 },
      held: { held: 1, held_cents: 500, to_check: 2 },
      unshipped: { total: 3, d4plus: 1 },
      delivery: { shipped: 5, no_tracking: 1 },
      alt_pay_requests: 4,
      reorder: { buyers: 20, repeat_buyers: 6, due: 3 },
      reorder_due: [
        { email: 'jane@example.com', name: 'Jane Doe', paid_orders: 2, last_paid: '2026-10-01' },
        { email: 'bob@example.com', name: 'Bob Smith', paid_orders: 1, last_paid: '2026-09-15' },
      ],
      velocity: [{ product: 'RETA 10MG', units: 12, orders: 9 }],
    };
    const s = summarizeInsights(fullInsights);
    ok(!('reorder_due' in s), 'insights summary DROPS reorder_due');
    ok(s.unshipped?.d4plus === 1 && s.held?.held_cents === 500 && s.delivery?.no_tracking === 1 && s.alt_pay_requests === 4, 'insights summary keeps the aggregate fields the hub reads');
    ok(s.reorder?.due === 3, 'insights summary keeps reorder COUNTS (no names)');
    const str = JSON.stringify(s);
    ok(!str.includes('@') && !/jane|doe|bob|smith/i.test(str), 'no customer names/emails in insights summary JSON');
    ok(summarizeInsights({ ok: true, secret_pii: 'x', reorder_due: [{ email: 'z@z.z' }] }).secret_pii === undefined, 'whitelist drops any unlisted (future) section');
  }

  console.log(`ok: ${pass} assertions — token allow-list (least privilege) + signed hand-off (browser + proxy; re-validated deep-link targets; purpose-separated) + short-lived proxy session + PII-light insights/place-queue/receipts summaries; writes & full PII rows cookie-only; off when secrets unset`);
}

main().catch((e) => { console.error(e); process.exit(1); });
