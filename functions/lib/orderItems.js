/**
 * Re-price storefront order lines from the D1 catalog.
 * Client qty/name/sku choose the line; client unit_price_cents is ignored.
 * Order minimum: 1 vial, or at least 1 kit (any mix). Every vial is priced to clear the
 * $25 show-me-source minimum on its own, so a single vial is a valid order (Remy, 2026-11-30).
 * True kit_only products (HGH, no vial_price) cannot be ordered as vials. Vial-only rows
 * (RETA 66MG: kit_only + vial===pack, or pack_price 0) are sold as singles and priced from vial_price.
 */

/** An order needs this many single vials unless it has at least one kit. */
export const MIN_ORDER_VIALS = 1;

/** Flat shipping per order (show-me-source dropship). */
export const SHIPPING_CENTS = 1500;

export function dollarsToCents(d) {
  return Math.round(Number(d) * 100);
}

export function isBacName(name) {
  return /bac\s*water/i.test(String(name || ''));
}

export function skuFrom(name, kind) {
  const base = String(name)
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toUpperCase();
  return `${base}-${kind === 'vial' ? 'VIAL' : 'KIT'}`.slice(0, 64);
}

export function stripLineSuffix(itemName) {
  return String(itemName || '')
    // The shop labels kits "X (Kit (10))"; also accept "(Kit)", "(10-Pack / Kit)", "(Vial)".
    // (Kept in sync with shared/customer.js.)
    .replace(/\s+\((?:10-Pack \/ Kit|Kit \(10\)|Kit|Vial)\)\s*$/i, '')
    .trim();
}

export function lineKind(item) {
  const name = String((item && item.name) || '');
  const sku = String((item && item.sku) || '').toUpperCase();
  if (/\(\s*Vial\s*\)\s*$/i.test(name) || /(?:^|-)VIAL$/.test(sku)) return 'vial';
  return 'kit';
}

export function isKitOnly(row) {
  return !!(row && (row.kit_only === true || row.kit_only === 1 || row.kit_only === '1'));
}

/** Sold as singles: no pack, or kit_only dummy pack equal to vial (RETA 66MG). */
export function isVialOnlyListing(row) {
  const vial = Number(row && row.vial_price);
  const pack = Number(row && row.pack_price);
  if (!Number.isFinite(vial) || vial <= 0) return false;
  if (!Number.isFinite(pack) || pack <= 0) return true;
  return isKitOnly(row) && vial === pack;
}

export function vialCents(row) {
  const n = Number(row && row.vial_price);
  if (!Number.isFinite(n) || n <= 0) return null;
  return dollarsToCents(n);
}

export function packCents(row) {
  const n = Number(row && row.pack_price);
  if (!Number.isFinite(n) || n <= 0) return null;
  return dollarsToCents(n);
}

/**
 * @param {object[]} items
 * @param {object[]} catalog
 * @returns {{ ok: true, items: object[], peptideKits: number, bacKits: number } | { ok: false, status: number, error: string, message: string, item?: object }}
 */
export function normalizeOrderItems(items, catalog) {
  const byName = new Map((catalog || []).map((r) => [r.name, r]));
  const normalizedItems = [];
  let peptideKits = 0;
  let bacKits = 0;
  let vialCount = 0;

  for (const it of items || []) {
    const itemName = String(it.name || '').trim().slice(0, 200);
    const qty = parseInt(it.qty, 10);
    const productName = stripLineSuffix(itemName);
    if (!productName || !Number.isFinite(qty) || qty < 1) {
      return {
        ok: false,
        status: 400,
        error: 'validation_failed',
        message: 'invalid item line',
        item: it,
      };
    }
    const row = byName.get(productName);
    if (!row) {
      return {
        ok: false,
        status: 400,
        error: 'validation_failed',
        message: `Unknown product: ${productName}`,
      };
    }

    const kind = lineKind(it);
    if (kind === 'vial') {
      const unit = vialCents(row);
      if (unit == null) {
        return {
          ok: false,
          status: 400,
          error: 'validation_failed',
          message: isKitOnly(row)
            ? `${productName} is kit-only and cannot be ordered as a vial`
            : `No catalog vial price for ${productName}`,
        };
      }
      normalizedItems.push({
        sku: skuFrom(row.name, 'vial'),
        name: `${row.name} (Vial)`,
        qty,
        unit_price_cents: unit,
      });
      vialCount += qty;
      continue;
    }

    if (isVialOnlyListing(row) || packCents(row) == null) {
      return {
        ok: false,
        status: 400,
        error: 'validation_failed',
        message: isVialOnlyListing(row)
          ? `${productName} is sold as a single vial, not a 10-pack`
          : `No catalog kit price for ${productName}`,
      };
    }
    const unit = packCents(row);
    const kitLabel = isKitOnly(row) && !isVialOnlyListing(row) ? 'Kit' : '10-Pack / Kit';
    normalizedItems.push({
      sku: skuFrom(row.name, 'kit'),
      name: `${row.name} (${kitLabel})`,
      qty,
      unit_price_cents: unit,
    });
    if (isBacName(row.name)) bacKits += qty;
    else peptideKits += qty;
  }

  const kitCount = peptideKits + bacKits;
  if (kitCount < 1 && vialCount < MIN_ORDER_VIALS) {
    return {
      ok: false,
      status: 400,
      error: 'order_minimum',
      message: 'Add at least one vial or kit to your order',
    };
  }

  return { ok: true, items: normalizedItems, peptideKits, bacKits, vialCount, kitCount };
}
