/**
 * GET /api/admin/insights — operational snapshot for the admin Insights tab.
 * Session-auth on the site; proxies the read-only snapshot from the spbc-orders Worker.
 * (Wallet balance and supplier cost-drift are loaded client-side from their own endpoints.)
 */
import { json, requireAdmin } from '../../lib/auth.js';
import { proxyOrdersAdmin } from '../../lib/ordersProxy.js';

// Full insights (incl. reorder_due: customer names + emails) is cookie-only. The Remy Admin token
// reads /api/admin/insights-summary (aggregates, no reorder_due) instead.
export async function onRequestGet({ request, env }) {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const r = await proxyOrdersAdmin(env, '/admin/insights');
  return json(r.data, r.status);
}
