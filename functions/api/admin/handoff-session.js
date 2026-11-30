/**
 * POST /api/admin/handoff-session
 *
 * Hands the Remy Admin SERVER a short-lived SPBC admin session so it can act as a signed-in admin
 * on Remy's behalf, WITHOUT the cookie ever touching a browser. Remy Admin then relays its rebuilt
 * screens' calls to /api/admin/<path> with `Cookie: spbc_admin=<value>`.
 *
 * Body: { "t": "<hand-off token>" } — same format/secret as /handoff, but the signed payload MUST
 * carry purpose:"proxy". A browser hand-off token (no "proxy" purpose) is refused here, and the
 * browser /handoff refuses a "proxy" token — so one can never be swapped for the other.
 *
 * Verifies: signature + 60s freshness + future skew + sign-out-everywhere epoch + single-use nonce
 * (shared table with /handoff, fail closed), rate-limited per IP through the same login throttle.
 *
 * 200 -> { "cookie": "<spbc_admin value>", "exp": <unix s> }. NO Set-Cookie. The value is a normal
 * spbc_admin session, but short-lived (<= 12h) and killed by "sign out everywhere" (it's the normal
 * cookie, so verifySession's epoch check applies). OFF unless REMY_ADMIN_HANDOFF_SECRET is set.
 */
import { buildSessionValue, verifyHandoffToken, PROXY_SESSION_MAX_AGE_SEC, json } from '../../lib/auth.js';
import { claimNonce } from '../../lib/handoffNonce.js';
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

async function handle({ request, env }) {
  const ip = ipOf(request);
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const t = body && typeof body.t === 'string' ? body.t : '';

  const v = await verifyHandoffToken(t, env);
  if (!v.ok) {
    log({ msg: 'handoff_session.refused', reason: v.reason, ip });
    return json({ error: 'Unauthorized' }, 401);
  }
  // This endpoint ONLY mints a cookie for a server-proxy token. A browser hand-off token is refused.
  if (v.payload.purpose !== 'proxy') {
    log({ msg: 'handoff_session.refused', reason: 'wrong_purpose', ip });
    return json({ error: 'Unauthorized' }, 401);
  }

  // Single-use nonce (shared with /handoff). If we can't record it, refuse rather than risk replay.
  let fresh;
  try {
    if (!env.DB) throw new Error('no_db');
    fresh = await claimNonce(env.DB, v.payload.n);
  } catch (e) {
    log({ msg: 'handoff_session.refused', reason: 'nonce_store_error', ip });
    return json({ error: 'Unavailable' }, 503);
  }
  if (!fresh) {
    log({ msg: 'handoff_session.refused', reason: 'replay', ip });
    return json({ error: 'Unauthorized' }, 401);
  }

  if (!env.ADMIN_SESSION_SECRET) {
    log({ msg: 'handoff_session.refused', reason: 'not_configured', ip });
    return json({ error: 'Admin auth not configured' }, 500);
  }

  // Short-lived (<= 12h) normal spbc_admin session value, returned as JSON (NEVER Set-Cookie).
  const { value, exp } = await buildSessionValue(env, { maxAgeSec: PROXY_SESSION_MAX_AGE_SEC });
  log({ msg: 'handoff_session.ok', ip, exp });
  // The body carries a live session value — never let any intermediary cache it.
  return json({ cookie: value, exp }, 200, { 'Cache-Control': 'no-store' });
}

export async function onRequestPost(ctx) {
  const locked = await loginLocked(ctx.request, ctx.env);
  if (locked) return locked;
  const res = await handle(ctx);
  // Count refusals (401) against the per-IP login throttle; 200/503/500 are no-ops.
  await noteLoginResult(ctx.request, ctx.env, res.status);
  return res;
}
