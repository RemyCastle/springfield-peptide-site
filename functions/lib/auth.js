const COOKIE_NAME = 'spbc_admin';
const MAX_AGE_SEC = 60 * 60 * 24 * 7; // 7 days

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  const parts = header.split(';');
  for (const part of parts) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function b64urlEncode(buf) {
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecodeToBytes(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacSign(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return b64urlEncode(sig);
}

async function hmacVerify(secret, message, signatureB64url) {
  const expected = await hmacSign(secret, message);
  return timingSafeEqualStr(expected, signatureB64url);
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) {
    // still walk to reduce timing leak on length
    let x = 0;
    for (let i = 0; i < ab.length; i++) x |= ab[i];
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function sessionSecret(env) {
  return String(env.ADMIN_SESSION_SECRET || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r?\n$/g, '')
    .trim();
}

// A shorter-lived admin session for the Remy Admin server-side proxy (handoff-session). <= 12h.
const PROXY_SESSION_MAX_AGE_SEC = 12 * 60 * 60;

/**
 * Build the signed session value `b64url(payload).sig`, plus its exp. For the default 7-day cookie
 * the payload stays `admin:<exp>` (unchanged). For a shorter-lived session (the Remy Admin proxy)
 * the payload is `admin:<exp>:<iat>` so verifySession can honour the true expiry AND the
 * sign-out-everywhere epoch (which otherwise reconstructs the issue time as exp - MAX_AGE_SEC).
 */
async function buildSessionValue(env, { maxAgeSec = MAX_AGE_SEC } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + maxAgeSec;
  const payload = maxAgeSec === MAX_AGE_SEC ? `admin:${exp}` : `admin:${exp}:${iat}`;
  const sig = await hmacSign(sessionSecret(env), payload);
  const value = `${b64urlEncode(new TextEncoder().encode(payload))}.${sig}`;
  return { value, exp, iat };
}

async function createSessionCookie(env, { maxAgeSec = MAX_AGE_SEC } = {}) {
  const { value } = await buildSessionValue(env, { maxAgeSec });
  // Path=/; Secure; SameSite=Lax so cookie is sent on top-level navigations
  // and same-site fetches. Avoid encoding the value (breaks some clients).
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function clearSessionCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

async function verifySession(request, env) {
  const secret = sessionSecret(env);
  if (!secret) return false;
  const raw = getCookie(request, COOKIE_NAME);
  if (!raw) return false;
  const [payloadB64, sig] = raw.split('.');
  if (!payloadB64 || !sig) return false;
  let payload;
  try {
    payload = new TextDecoder().decode(b64urlDecodeToBytes(payloadB64));
  } catch {
    return false;
  }
  const ok = await hmacVerify(secret, payload, sig);
  if (!ok) return false;
  const parts = payload.split(':');
  if (parts[0] !== 'admin') return false;
  const exp = parseInt(parts[1], 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  // Issue time: explicit for short-lived sessions (`admin:<exp>:<iat>`), else reconstructed from the
  // fixed 7-day cookie. "Sign out everywhere" / password change: cookies issued before then stop.
  const iat = parts.length >= 3 ? parseInt(parts[2], 10) : exp - MAX_AGE_SEC;
  if (!Number.isFinite(iat) || iat < (await sessionEpoch(env))) return false;
  return true;
}

/** Unix seconds of the last "sign out everywhere" (0 = never). */
async function sessionEpoch(env) {
  if (!env || !env.DB) return 0;
  try {
    const r = await env.DB.prepare("SELECT value FROM site_settings WHERE key = 'admin_session_epoch'").first();
    return Number(r && r.value) || 0;
  } catch {
    return 0; // table not created yet
  }
}

/** End every admin session (all devices). The caller then issues a fresh cookie if it wants one. */
async function revokeAllSessions(env, atSec = Math.floor(Date.now() / 1000)) {
  await env.DB.prepare(
    "INSERT INTO site_settings (key, value) VALUES ('admin_session_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
  )
    .bind(String(atSec))
    .run();
}

async function requireAdmin(request, env) {
  const ok = await verifySession(request, env);
  if (!ok) return json({ error: 'Unauthorized' }, 401);
  return null;
}

// ===========================================================================
// Remy Admin link (feat/remy-admin-link): a READ-ONLY service token for a short
// allow-list of GET endpoints, and a single-use signed hand-off that opens the
// normal admin session. Both are OFF unless their secret is set. Password login
// and cookie sessions are untouched.
// ===========================================================================

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Read-only service token: Authorization: Bearer <token>, whose SHA-256 hex must equal
 * REMY_ADMIN_TOKEN_SHA256 (only the hash is stored; the token never is). Returns false when the
 * hash is unset/malformed (feature off) or on any mismatch (constant-time). Grants nothing on its
 * own — requireAdminOrToken decides which routes accept it.
 */
async function verifyServiceToken(request, env) {
  const expected = String((env && env.REMY_ADMIN_TOKEN_SHA256) || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false; // unset or not a sha-256 hex -> off
  const auth = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return false;
  const got = await sha256Hex(m[1].trim());
  return timingSafeEqualStr(got, expected);
}

/** The ONLY routes the read-only service token may reach — exact GET paths, enforced here. */
// Least-privilege: only what the Remy Admin hub needs, all PII-light reads. Deliberately NOT
// here: /orders (list — customer rows), /orders/<n> (detail PII), /money (full ledger + emails),
// /supplier-queue (server-side per-order shipping detail), /receipts (full rows — email subjects,
// amounts, order-match suggestions), /insights (full — reorder_due carries customer names+emails).
// The hub uses the PII-light SUMMARY endpoints instead: insights-summary (aggregate sections, no
// reorder_due), place-queue-summary (counts + order#/status/days), receipts-summary (count + ids).
const SERVICE_TOKEN_GET_ALLOWLIST = Object.freeze([
  '/api/admin/insights-summary', // PII-light: aggregate sections only (no reorder_due)
  '/api/admin/wallet',
  '/api/admin/health',
  '/api/admin/receipts-summary', // PII-light: pending count + integer ids only
  '/api/admin/place-queue-summary', // PII-light to-place queue
]);

function isServiceTokenAllowedPath(request) {
  try {
    return request.method === 'GET' && SERVICE_TOKEN_GET_ALLOWLIST.includes(new URL(request.url).pathname);
  } catch {
    return false;
  }
}

/**
 * Gate for the read-only allow-listed GET endpoints: a valid cookie session, OR — only on an
 * allow-listed GET path — a valid service token. Every other route keeps requireAdmin (cookie
 * only), so a token on a write, detail or non-listed route returns 401.
 */
async function requireAdminOrToken(request, env) {
  if (await verifySession(request, env)) return null;
  if (isServiceTokenAllowedPath(request) && (await verifyServiceToken(request, env))) return null;
  return json({ error: 'Unauthorized' }, 401);
}

const HANDOFF_MAX_AGE_SEC = 60;
const HANDOFF_FUTURE_SKEW_SEC = 5;

// A hand-off may name where to land (optional). Re-validated HERE so the redirect never trusts the
// hub: an unknown tab becomes null (plain /admin, sign-in still succeeds), and an order only rides
// along with to:"orders". These are the exact admin.html tab ids.
const HANDOFF_TABS = Object.freeze([
  'orders', 'place', 'products', 'sync', 'money', 'report', 'checkpay', 'codes', 'tools', 'email', 'insights',
]);
const HANDOFF_ORDER_RE = /^[A-Z0-9]{6,20}$/;

/** Build a hand-off token: b64url(JSON{n,iat}) + "." + b64url(HMAC-SHA256(secret, that b64url)). */
async function signHandoff(secret, payloadObj) {
  const payloadB64 = b64urlEncode(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(secret, payloadB64);
  return `${payloadB64}.${sig}`;
}

/**
 * Verify a hand-off token's signature, freshness and the sign-out-everywhere epoch. Does NOT
 * consume the single-use nonce — the route does that with a D1 side effect. Returns
 * { ok:true, payload:{n,iat,to,order,purpose} } or { ok:false, reason }.
 */
async function verifyHandoffToken(t, env, opts = {}) {
  const secret = String((env && env.REMY_ADMIN_HANDOFF_SECRET) || '').trim();
  if (!secret) return { ok: false, reason: 'off' };
  const parts = String(t || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
  const [payloadB64, sig] = parts;
  if (!(await hmacVerify(secret, payloadB64, sig))) return { ok: false, reason: 'bad_sig' };
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecodeToBytes(payloadB64)));
  } catch {
    return { ok: false, reason: 'bad_payload' };
  }
  const iat = Number(payload && payload.iat);
  const nonce = String((payload && payload.n) || '');
  if (!Number.isFinite(iat) || !nonce) return { ok: false, reason: 'bad_payload' };
  const now = Number.isFinite(opts.now) ? opts.now : Math.floor(Date.now() / 1000);
  if (now - iat > HANDOFF_MAX_AGE_SEC) return { ok: false, reason: 'expired' };
  if (iat - now > HANDOFF_FUTURE_SKEW_SEC) return { ok: false, reason: 'future' };
  if (iat < (await sessionEpoch(env))) return { ok: false, reason: 'pre_epoch' };
  // Optional deep-link target, re-validated here (never trust the hub). An unknown tab -> null, so
  // the sign-in still succeeds and simply lands on /admin. order only with to:"orders".
  const to = HANDOFF_TABS.includes(payload.to) ? payload.to : null;
  const order = to === 'orders' && HANDOFF_ORDER_RE.test(String(payload.order || '')) ? String(payload.order) : null;
  // Domain separation: routes decide which purpose they accept (browser /handoff refuses "proxy";
  // /handoff-session requires "proxy"). Exposed here, enforced there.
  const purpose = typeof payload.purpose === 'string' ? payload.purpose : null;
  return { ok: true, payload: { n: nonce, iat, to, order, purpose } };
}

function formatMoney(n) {
  if (n == null || Number.isNaN(n)) return null;
  const num = Number(n);
  return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, (m) => (m.includes('.') ? m.replace(/0+$/, '').replace(/\.$/, '') : m));
}

/** Customer-facing product shape — never include internal fields (source, etc.). */
function productToPublic(row) {
  return {
    id: row.id,
    name: row.name,
    vial_price: row.vial_price == null ? null : Number(row.vial_price),
    pack_price: Number(row.pack_price),
    kit_only: !!row.kit_only,
    sort_order: row.sort_order,
    active: !!row.active,
  };
}

/** Admin product shape — includes private catalog metadata. */
function productToAdmin(row) {
  return {
    ...productToPublic(row),
    // Admin only — never on public storefront API
    supplier_id: row.supplier_id == null ? null : Number(row.supplier_id),
    supplier_name:
      row.supplier_name == null || row.supplier_name === ''
        ? null
        : String(row.supplier_name),
    // Optional free-text notes (warehouse SKU, etc.)
    source: row.source == null || row.source === '' ? null : String(row.source),
    updated_at: row.updated_at || null,
  };
}

export {
  json,
  createSessionCookie,
  buildSessionValue,
  clearSessionCookie,
  revokeAllSessions,
  verifySession,
  requireAdmin,
  requireAdminOrToken,
  verifyServiceToken,
  signHandoff,
  verifyHandoffToken,
  sha256Hex,
  isServiceTokenAllowedPath,
  SERVICE_TOKEN_GET_ALLOWLIST,
  HANDOFF_MAX_AGE_SEC,
  PROXY_SESSION_MAX_AGE_SEC,
  timingSafeEqualStr,
  productToPublic,
  productToAdmin,
  COOKIE_NAME,
};
