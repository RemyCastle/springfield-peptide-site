/**
 * POST /api/admin/other-sales — record an outside / cash / show-me-source sale.
 *
 * Session-authed on the storefront (same-origin cookie), then proxied to the
 * spbc-orders Other Sales API, which creates the real order + vendor cost lines
 * (profit flows via supplier_cost_cents). The spbc-orders admin token stays
 * server-side here — it is never sent to the browser.
 *
 * Request / response bodies pass through unchanged; see spbc-orders
 * src/routes/otherSales.ts for the field shape.
 */
import { json, requireAdmin } from '../../lib/auth.js';
import { proxyOrdersAdmin } from '../../lib/ordersProxy.js';

export async function onRequestPost({ request, env }) {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  let body;
  try {
    body = await request.text();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }

  const res = await proxyOrdersAdmin(env, '/admin/other-sales', {
    method: 'POST',
    body,
    contentType: 'application/json',
  });
  return json(res.data, res.status);
}
