/**
 * GET /api/admin/reports/sales — SPBC sales report, or one franchisee's.
 *
 *   ?partner_slug=patriotic   that franchisee's revenue/cost/profit
 *   (omitted)                 SPBC revenue by channel, plus NET PROFIT computed here from
 *                             the logged Show-Me-Source cost per product (supplier_map)
 *   ?from=&to=                ISO timestamps
 *
 * Session-auth on site; Bearer ORDERS_ADMIN_TOKEN upstream to spbc-orders.
 *
 * The spbc-orders Worker builds the revenue side but its database has no supplier cost. The
 * per-product cost lives here, in supplier_map.single_cost / bulk_cost (the Show-Me-Source
 * prices you log, the same ones the Money tab's bill-check uses), so net profit is finished
 * here. Shipping is reported as its own line, never folded into profit.
 */
import { json, requireAdmin } from '../../../lib/auth.js';
import { proxyOrdersAdmin } from '../../../lib/ordersProxy.js';
import { ensureSyncSchema } from '../../../../workers/supplier-sync/src/schema.js';

/** Base catalog key: drop a trailing unit "(vial)"/"(10-pack)"/"(10-vial kit)" and squeeze spaces. */
const baseKey = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\s*\([^)]*\b(?:vial|pack|kit|pk)\b[^)]*\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

const isKitLine = (name) => /\b(?:pack|kit|pk)\b/i.test(String(name || ''));

export async function onRequestGet({ request, env }) {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const qs = new URLSearchParams();
  for (const key of ['partner_slug', 'from', 'to']) {
    const v = url.searchParams.get(key);
    if (v) qs.set(key, v);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const result = await proxyOrdersAdmin(env, `/admin/reports/sales${suffix}`);
  const data = result.data;

  // Only the SPBC-wide report needs cost added; franchisee reports already have exact cost.
  if (result.status === 200 && data && data.scope === 'spbc' && Array.isArray(data.products)) {
    try {
      await enrichWithCost(env, data);
    } catch (err) {
      // Never let a cost-lookup problem take down the revenue report.
      data.notes = [
        'Net profit could not be calculated right now (supplier-cost lookup failed) — revenue figures below are still correct.',
        ...(Array.isArray(data.notes) ? data.notes : []),
      ];
    }
  }

  return json(data, result.status);
}

/**
 * Join each product line to its logged Show-Me-Source cost and finish net profit on `data`.
 * single_cost = $/vial, bulk_cost = $/vial inside a kit (×10 = the kit). Dollars -> cents.
 */
async function enrichWithCost(env, data) {
  await ensureSyncSchema(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT spbc_name, single_cost, bulk_cost FROM supplier_map
      WHERE skip = 0 AND spbc_name IS NOT NULL AND single_cost IS NOT NULL`
  ).all();

  const costByKey = new Map();
  for (const r of results || []) {
    const key = baseKey(r.spbc_name);
    if (!key) continue;
    costByKey.set(key, {
      vial: r.single_cost != null ? Math.round(Number(r.single_cost) * 100) : null,
      kit: r.bulk_cost != null ? Math.round(Number(r.bulk_cost) * 10 * 100) : null,
    });
  }

  let totalCost = 0;
  let unknownRevenue = 0;
  const unmapped = new Set();
  let costedAny = false;

  for (const p of data.products) {
    const entry = costByKey.get(baseKey(p.product));
    const unit = entry ? (isKitLine(p.product) ? entry.kit ?? entry.vial : entry.vial ?? entry.kit) : null;
    if (unit == null) {
      p.cost_cents = null;
      p.profit_cents = null;
      p.margin_pct = null;
      unknownRevenue += p.revenue_cents;
      unmapped.add(p.product);
    } else {
      const cost = unit * p.units;
      p.cost_cents = cost;
      p.profit_cents = p.revenue_cents - cost;
      p.margin_pct = p.revenue_cents ? Math.round((p.profit_cents / p.revenue_cents) * 1000) / 10 : null;
      totalCost += cost;
      costedAny = true;
    }
  }

  const notes = [];
  if (costedAny) {
    data.cost_cents = totalCost;
    data.profit_cents = data.revenue_cents - totalCost;
    data.margin_pct = data.revenue_cents ? Math.round((data.profit_cents / data.revenue_cents) * 1000) / 10 : null;
    data.revenue_unknown_cost_cents = unknownRevenue;
    data.cost_basis = 'logged_sms';
    notes.push(
      'Net profit = revenue − your logged Show-Me-Source cost per product (single/kit prices). ' +
        'Shipping is a separate line, not in profit.'
    );
    if (unknownRevenue > 0) {
      notes.push(
        `Profit counts $${(unknownRevenue / 100).toFixed(2)} of sales at unknown cost — ${unmapped.size} product(s) ` +
          `have no logged Show-Me-Source price yet (${[...unmapped].slice(0, 4).join(', ')}). Add their cost in Codes for exact profit.`
      );
    }
  } else {
    // Nothing is price-mapped: stay honest, keep it revenue-only with a clear next step.
    data.cost_cents = null;
    data.profit_cents = null;
    data.margin_pct = null;
    notes.push(
      'Net profit needs your logged Show-Me-Source prices — none of these products have a single/kit cost yet. ' +
        'Add them in the Codes tab and profit appears here.'
    );
  }

  // Keep the Worker's scope / discount notes after the profit note.
  data.notes = [...notes, ...(Array.isArray(data.notes) ? data.notes : [])];
}
