/**
 * GET /api/admin/handoff?t=<b64url(payload)>.<b64url(sig)>
 *
 * One-tap entry from the Remy Admin hub into the SPBC admin, WITHOUT weakening password login.
 * The hub signs a fresh single-use token (payload {n: nonce, iat: unix seconds}) with the shared
 * REMY_ADMIN_HANDOFF_SECRET. We verify signature + freshness + the sign-out-everywhere epoch,
 * burn the nonce (single use, fail closed), then set the NORMAL spbc_admin cookie and 302 to /admin.
 *
 * OFF unless REMY_ADMIN_HANDOFF_SECRET is set. Every outcome is logged (no token/secret). Refusals
 * are rate-limited per IP through the same throttle as login.
 */
import { createSessionCookie, verifyHandoffToken } from '../../lib/auth.js';
import { loginLocked, noteLoginResult } from '../../lib/loginThrottle.js';

function ipOf(request) {
  return (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown')
    .split(',')[0]
    .trim()
    .slice(0, 64);
}
function log(obj) {
  try {
    console.log(JSON.stringify(obj));
  } catch (_) {
    /* ignore */
  }
}

async function ensureNonceTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS remy_admin_handoff_nonces (
         nonce TEXT PRIMARY KEY,
         created_at TEXT NOT NULL DEFAULT (datetime('now'))
       )`
    )
    .run();
}

/** Claim the nonce: true on first use, false on replay. Throws on DB trouble (caller fails closed). */
async function claimNonce(db, nonce) {
  await ensureNonceTable(db);
  await db.prepare("DELETE FROM remy_admin_handoff_nonces WHERE created_at < datetime('now', '-10 minutes')").run();
  const r = await db
    .prepare('INSERT INTO remy_admin_handoff_nonces (nonce) VALUES (?) ON CONFLICT(nonce) DO NOTHING')
    .bind(nonce)
    .run();
  return Number(r && r.meta && r.meta.changes) === 1;
}

async function handle({ request, env }) {
  const ip = ipOf(request);
  const t = (() => {
    try {
      return new URL(request.url).searchParams.get('t') || '';
    } catch {
      return '';
    }
  })();

  const v = await verifyHandoffToken(t, env);
  if (!v.ok) {
    log({ msg: 'handoff.refused', reason: v.reason, ip });
    return new Response('Unauthorized', { status: 401 });
  }

  // Single-use nonce. If we can't record it, refuse rather than risk a replay (fail closed).
  let fresh;
  try {
    if (!env.DB) throw new Error('no_db');
    fresh = await claimNonce(env.DB, v.payload.n);
  } catch (e) {
    log({ msg: 'handoff.refused', reason: 'nonce_store_error', ip });
    return new Response('Unavailable', { status: 503 });
  }
  if (!fresh) {
    log({ msg: 'handoff.refused', reason: 'replay', ip });
    return new Response('Unauthorized', { status: 401 });
  }

  if (!env.ADMIN_SESSION_SECRET) {
    log({ msg: 'handoff.refused', reason: 'not_configured', ip });
    return new Response('Admin auth not configured', { status: 500 });
  }

  const cookie = await createSessionCookie(env);
  // Deep link into a specific SPBC tab/order. to + order are allow-listed in verifyHandoffToken, so
  // this is always a same-origin fragment on /admin — never an open redirect.
  const dest = '/admin' + (v.payload.to ? '#' + v.payload.to + (v.payload.order ? '/' + v.payload.order : '') : '');
  log({ msg: 'handoff.ok', ip, to: v.payload.to || null });
  return new Response(null, { status: 302, headers: { Location: dest, 'Set-Cookie': cookie } });
}

export async function onRequestGet(ctx) {
  const locked = await loginLocked(ctx.request, ctx.env);
  if (locked) return locked;
  const res = await handle(ctx);
  // Count refusals (401) against the per-IP login throttle; 302/503/500 are no-ops.
  await noteLoginResult(ctx.request, ctx.env, res.status);
  return res;
}
