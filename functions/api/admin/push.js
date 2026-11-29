/**
 * POST /api/admin/push?action=subscribe|unsubscribe|test
 * Session-auth on the site; proxies to the spbc-orders Worker (Bearer) which stores the
 * subscription and sends the Web Push, so alerts reach every subscribed device.
 */
import { json, requireAdmin } from '../../lib/auth.js';
import { proxyOrdersAdmin } from '../../lib/ordersProxy.js';

export async function onRequestPost({ request, env }) {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const action = new URL(request.url).searchParams.get('action') || 'subscribe';
  const path =
    action === 'unsubscribe'
      ? '/admin/push/unsubscribe'
      : action === 'test'
        ? '/admin/push/test'
        : '/admin/push/subscribe';

  const body = action === 'test' ? '{}' : (await request.text()) || '{}';
  const r = await proxyOrdersAdmin(env, path, { method: 'POST', body, contentType: 'application/json' });
  return json(r.data, r.status);
}
