/**
 * GET /api/admin/receipts-summary — PII-LIGHT snapshot of the "payments to check" queue, for the
 * Remy Admin hub. Returns ONLY { ok, count, ids }: the pending count and the integer row ids (the
 * consumer uses an id as a dedupe key for phone alerts). NO email subjects, amounts, sources, or
 * order-match suggestions. The full receipts review queue (those rows) stays cookie-only at
 * /api/admin/receipts. Cookie OR read-only service token (this path is on the allow-list).
 */
import { json, requireAdminOrToken } from '../../lib/auth.js';
import { proxyOrdersAdmin } from '../../lib/ordersProxy.js';

/** Pure: reduce the worker's receipts payload to count + integer ids only (no PII). */
export function summarizeReceipts(data) {
  const rows = data && Array.isArray(data.receipts) ? data.receipts : [];
  const ids = rows.map((r) => Number(r && r.id)).filter((n) => Number.isInteger(n));
  const rawCount = Number(data && data.count);
  const count = Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : ids.length;
  return { ok: true, count, ids };
}

export async function onRequestGet({ request, env }) {
  const denied = await requireAdminOrToken(request, env);
  if (denied) return denied;
  const r = await proxyOrdersAdmin(env, '/admin/receipts?status=pending');
  if (!r.ok) return json({ ok: false, error: 'upstream_unavailable' }, r.status || 502);
  return json(summarizeReceipts(r.data));
}
