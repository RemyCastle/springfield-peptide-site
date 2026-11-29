/**
 * GET /api/admin/place-queue-summary — PII-LIGHT snapshot of the "to place at show-me-source"
 * queue, for the Remy Admin hub. Returns ONLY counts and order_number / status / days_waiting.
 * No names, emails, phones, addresses, items or amounts, and it NEVER calls the per-order detail
 * route — it reads the orders LIST plus the supplier_orders "placed" set, same as the queue, but
 * exposes only the safe fields. Cookie OR read-only service token (it is on the allow-list).
 */
import { json, requireAdminOrToken } from '../../lib/auth.js';
import { proxyOrdersAdmin } from '../../lib/ordersProxy.js';
import { ensureSyncSchema } from '../../../workers/supplier-sync/src/schema.js';

/** Pure: shape the PII-light summary from a paid-orders list + the set of already-placed numbers. */
export function summarizePlaceQueue(paid, placedSet, now = Date.now()) {
  const whenOf = (o) => Date.parse((o && (o.paid_at || o.created_at)) || '') || 0;
  const daysOf = (o) => {
    const t = whenOf(o);
    return t ? Math.round(((now - t) / 86400000) * 10) / 10 : 0;
  };
  const todo = (paid || []).filter((o) => o && !placedSet.has(o.order_number)).sort((a, b) => whenOf(a) - whenOf(b)); // oldest first
  const waiting = (paid || []).filter((o) => o && placedSet.has(o.order_number));
  const orders = todo.slice(-50).map((o) => ({
    order_number: String(o.order_number),
    status: String(o.status),
    days_waiting: daysOf(o),
  }));
  return {
    ok: true,
    to_place: todo.length,
    awaiting_supplier: waiting.length,
    oldest_days: todo.length ? daysOf(todo[0]) : null,
    orders, // newest last, max 50
  };
}

export async function onRequestGet({ request, env }) {
  const denied = await requireAdminOrToken(request, env);
  if (denied) return denied;
  await ensureSyncSchema(env.DB);

  // Paid, non-partner-retail orders — the LIST endpoint only (never /orders/<n> detail).
  const paid = [];
  for (let page = 1; page <= 5; page++) {
    const qs = new URLSearchParams({ status: 'paid', exclude_partner_retail: '1', limit: '100', page: String(page) });
    const res = await proxyOrdersAdmin(env, `/admin/orders?${qs}`);
    if (!res.ok) return json({ ok: false, error: 'upstream_unavailable' }, res.status);
    paid.push(...(res.data.orders || []).filter((o) => o.status === 'paid'));
    if (!res.data.total_pages || page >= res.data.total_pages) break;
  }

  let placedSet = new Set();
  try {
    const rows = (await env.DB.prepare('SELECT order_number FROM supplier_orders').all()).results || [];
    placedSet = new Set(rows.map((r) => r.order_number));
  } catch {
    /* supplier_orders table not present yet -> nothing placed */
  }

  return json(summarizePlaceQueue(paid, placedSet));
}
