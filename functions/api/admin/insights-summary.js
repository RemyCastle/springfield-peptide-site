/**
 * GET /api/admin/insights-summary — PII-LIGHT operational snapshot for the Remy Admin hub.
 *
 * Same aggregate sections as /api/admin/insights, but the customer-identifying `reorder_due` list
 * (names + emails of buyers due to re-order) is stripped. Uses a WHITELIST of safe sections, not a
 * blacklist, so any per-customer field the Worker might add later cannot leak through this path.
 * The full /api/admin/insights (with reorder_due, for the cookie admin UI) stays cookie-only.
 * Cookie OR read-only service token (this path is on the allow-list).
 */
import { json, requireAdminOrToken } from '../../lib/auth.js';
import { proxyOrdersAdmin } from '../../lib/ordersProxy.js';

// Aggregate / count sections only. Deliberately omits `reorder_due` (per-customer name + email).
const SAFE_SECTIONS = Object.freeze([
  'ok',
  'generated_at',
  'funnel',
  'time_to_pay',
  'held',
  'coin_mix',
  'alt_pay_requests',
  'unshipped',
  'delivery',
  'reorder', // counts only: buyers / repeat_buyers / due
  'velocity', // product name + units/orders; no customer data
]);

/** Pure: keep only the whitelisted aggregate sections; drop reorder_due and anything unlisted. */
export function summarizeInsights(data) {
  const out = {};
  if (data && typeof data === 'object') {
    for (const k of SAFE_SECTIONS) if (k in data) out[k] = data[k];
  }
  return out;
}

export async function onRequestGet({ request, env }) {
  const denied = await requireAdminOrToken(request, env);
  if (denied) return denied;
  const r = await proxyOrdersAdmin(env, '/admin/insights');
  if (!r.ok) return json({ ok: false, error: 'upstream_unavailable' }, r.status || 502);
  return json(summarizeInsights(r.data));
}
