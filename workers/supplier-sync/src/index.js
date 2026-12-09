/**
 * spbc-supplier-sync: scheduled Worker that keeps the SPBC catalog (D1 springfieldpeps-db)
 * in line with show-me-source (SMS) prices and stock. Decisions live in plan.js.
 *
 * Secrets (Remy sets them himself with `wrangler secret put`; never commit or print them):
 *   SMS_SITE_KEY      the show-me-source site key
 *   SMS_PRICING_CODE  Remy's pricing code
 *   RESEND_API_KEY    optional: sends "back in stock" emails (with RESTOCK_FROM)
 * Vars:
 *   DRY_RUN = "1"     log what would change, change nothing (default until Remy says go)
 *   RESTOCK_FROM      sender for back-in-stock emails, on a domain verified in Resend
 */
import { planSync, feedProblem } from './plan.js';
import { ensureSyncSchema, getSettings, getSetting, setSetting } from './schema.js';
import { sendEmail, emailReady, esc, wrap, siteUrl } from './email.js';
import { sendPush } from './push.js';
import { missingCheckoutHooks, checkoutLooksBroken } from './checkout.js';
import { updateProductMeta, sendRestockEmails } from './extras.js';
import { paymentReminders, dailyDigest, priceDropAlerts, autoMatch, computeBestSellers, syncBreakAlert, placeTexts } from './jobs.js';
import { handleEmail } from './mailbox.js';
import { reviewRequests, cleanupOldData, restockReminders } from './customers.js';
import { healthCheck } from './health.js';
import { partnerPriceList } from './partner.js';
import { settleCodes } from './codes.js';
import { ordersApi, ordersReady } from './orders.js';

export { ensureSyncSchema };

const DEFAULT_BASE = 'https://show-me-source.com';
/** SMS_BASE_URL only for local tests against a stub. */
const base = (env) => String(env.SMS_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
const UA = 'Mozilla/5.0 (compatible; spbc-supplier-sync/1.0)';

async function smsLogin(env) {
  const res = await fetch(`${base(env)}/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ site_key: env.SMS_SITE_KEY }).toString(),
  });
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const cookie = raw.filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error(`site key login returned no session (HTTP ${res.status})`);
  return cookie;
}

async function smsJson(env, path, cookie, init = {}) {
  const res = await fetch(`${base(env)}/${path}${path.includes('?') ? '&' : '?'}_=${Date.now()}`, {
    ...init,
    headers: { 'User-Agent': UA, Cookie: cookie, ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.success === false) {
    throw new Error(`${path}: HTTP ${res.status} ${data && data.error ? data.error : ''}`.trim());
  }
  return data;
}

/** Read the supplier catalog at Remy's pricing tier plus stock. */
export async function fetchSupplier(env) {
  if (!env.SMS_SITE_KEY || !env.SMS_PRICING_CODE) throw new Error('SMS_SITE_KEY / SMS_PRICING_CODE secrets are not set');
  const cookie = await smsLogin(env);
  const quote = await smsJson(env, 'inventory.php', cookie, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'promo_quote', promo_code: env.SMS_PRICING_CODE }),
  });
  const stock = await smsJson(env, 'inventory.php?stock=1', cookie);
  const feed = { ...(quote.products || {}), ...(quote.unlocked_products || {}) };
  // Full product rows (lab reports). Optional: the sync works without them.
  let details = {};
  try {
    const full = await smsJson(env, 'inventory.php', cookie);
    const list = full.products || {};
    details = Array.isArray(list) ? Object.fromEntries(list.map((r) => [String(r.id), r])) : list;
  } catch {
    details = {};
  }
  return { tier: quote.pricing_tier, feed, stock: stock.products || {}, details };
}

/**
 * Watch show-me-source's shop page so the admin "SPBC Fill" auto-fill cannot break silently.
 * Logs in with the site key, fetches the shop page, and confirms the hooks the bookmarklet
 * drives still exist. If they are gone, Remy is alerted once (email + the place-order text);
 * the alert resets when the page is fine again. It only looks and tells — it changes nothing.
 */
export async function checkoutWatch(env, db) {
  const settings = await getSettings(db);
  if (settings.checkout_watch_on === '0') return { skipped: 'off' };
  if (!env.SMS_SITE_KEY) return { skipped: 'no_key' };

  let html = '';
  try {
    const cookie = await smsLogin(env);
    const res = await fetch(`${base(env)}/`, { headers: { 'User-Agent': UA, Cookie: cookie } });
    html = await res.text();
    if (!res.ok || html.length < 400) throw new Error(`shop page HTTP ${res.status}`);
  } catch (e) {
    // A full outage is the price sync's job to alert on; don't double-alert from here.
    return { skipped: 'fetch_failed', error: String(e.message || e) };
  }
  // The login did not land us on the shop (still the site-key gate): not a checkout change.
  if (/enter your site key|name=["']?site_key/i.test(html)) return { skipped: 'not_logged_in' };

  const missing = missingCheckoutHooks(html);
  const broken = checkoutLooksBroken(missing);
  const alerted = String(await getSetting(db, 'checkout_watch_alerted', '')) === '1';

  if (!broken) {
    if (alerted) await setSetting(db, 'checkout_watch_alerted', '0'); // recovered → re-arm
    return { ok: true, missing };
  }
  if (!alerted) {
    const list = missing.join(', ') || 'page structure changed';
    if (settings.digest_to && emailReady(env)) {
      await sendEmail(env, {
        to: settings.digest_to,
        subject: 'SPBC: show-me-source checkout changed — the auto-fill may be broken',
        html: wrap(`<p>show-me-source's shop page changed, so the <strong>SPBC Fill</strong> auto-fill may no longer place orders correctly (it could miss items or the supplier@ email).</p>
<p>Hooks no longer found: <strong>${esc(list)}</strong>.</p>
<p>Open the SPBC admin → Place Orders and try Fill on one order. If it misfills, the fill needs updating to their new page.</p>`),
      });
    }
    await sendPush(env, { title: 'SPBC: show-me-source checkout changed', message: 'The auto-fill may be broken. Check Place Orders in the admin.', click: `${siteUrl(env)}/admin#place` });
    if (settings.place_text_to && emailReady(env)) {
      const body = `SPBC: show-me-source's checkout changed; the auto-fill may be broken (${list}). Check Place Orders in the admin.`;
      await sendEmail(env, { to: settings.place_text_to, subject: 'SPBC checkout changed', html: esc(body), text: body });
    }
    await setSetting(db, 'checkout_watch_alerted', '1');
  }
  return { ok: false, missing };
}

async function logEvent(db, e) {
  await db
    .prepare(
      'INSERT INTO supplier_sync_events (kind, status, spbc_name, supplier_id, vial, kit, detail) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(e.kind, e.status, e.spbc_name ?? null, e.supplier_id ?? null, e.vial ?? null, e.kit ?? null, JSON.stringify(e.detail ?? {}))
    .run();
}

/** Apply one approved price change (also used by the admin "Apply" button). */
export function priceStatement(db, a) {
  return db
    .prepare(
      "UPDATE products SET vial_price = ?, pack_price = ?, kit_only = ?, updated_at = datetime('now') WHERE id = ? AND name = ?"
    )
    .bind(a.to.vial, a.to.kit, a.to.kitOnly ? 1 : 0, a.product_id, a.spbc_name);
}

export async function runSync(env, { dryRun } = {}) {
  const db = env.DB;
  const dry = dryRun ?? String(env.DRY_RUN || '1') !== '0';
  await ensureSyncSchema(db);
  const status = dry ? 'dry_run' : 'done';

  let supplier;
  try {
    supplier = await fetchSupplier(env);
  } catch (err) {
    await logEvent(db, { kind: 'run', status: 'error', detail: { error: String(err.message || err) } });
    return { ok: false, error: String(err.message || err) };
  }

  const map = (await db.prepare('SELECT * FROM supplier_map').all()).results;
  const problem = feedProblem({ tier: supplier.tier, feed: supplier.feed, map });
  if (problem) {
    await logEvent(db, { kind: 'run', status: 'error', detail: { error: problem } });
    return { ok: false, error: problem };
  }

  const products = (await db.prepare('SELECT id, name, vial_price, pack_price, kit_only, active FROM products').all()).results;
  const decided = (
    await db
      .prepare("SELECT spbc_name, vial, kit, status FROM supplier_sync_events WHERE kind = 'hold_price' AND status IN ('pending', 'ignored')")
      .all()
  ).results;
  const knownNew = new Set(
    (await db.prepare("SELECT supplier_id FROM supplier_sync_events WHERE kind = 'new_product' AND status = 'pending'").all()).results.map(
      (r) => String(r.supplier_id)
    )
  );

  const { actions } = planSync({ feed: supplier.feed, stock: supplier.stock, map, products, decided });
  const counts = {};
  for (const a of actions) counts[a.kind] = (counts[a.kind] || 0) + 1;
  if (dry) {
    // Test mode: one summary row per run, nothing changed, no per-item rows to pile up.
    await logEvent(db, {
      kind: 'run',
      status: 'dry_run',
      detail: { tier: supplier.tier, feed_products: Object.keys(supplier.feed).length, counts, would_do: actions },
    });
    return { ok: true, dry, counts, actions };
  }
  for (const a of actions) {
    if (a.kind === 'price') {
      if (!dry) await priceStatement(db, a).run();
      await logEvent(db, { kind: 'price', status, spbc_name: a.spbc_name, supplier_id: a.supplier_id, vial: a.to.vial, kit: a.to.kit, detail: a });
    } else if (a.kind === 'hold_price') {
      await logEvent(db, { kind: 'hold_price', status: dry ? 'dry_run' : 'pending', spbc_name: a.spbc_name, supplier_id: a.supplier_id, vial: a.to.vial, kit: a.to.kit, detail: a });
    } else if (a.kind === 'hide' || a.kind === 'show') {
      if (!dry) {
        await db.batch([
          db.prepare("UPDATE products SET active = ?, updated_at = datetime('now') WHERE id = ? AND name = ?").bind(a.kind === 'show' ? 1 : 0, a.product_id, a.spbc_name),
          db.prepare("UPDATE supplier_map SET hidden_by_sync = ?, updated_at = datetime('now') WHERE supplier_id = ?").bind(a.kind === 'hide' ? 1 : 0, a.supplier_id),
        ]);
      }
      await logEvent(db, { kind: a.kind, status, spbc_name: a.spbc_name, supplier_id: a.supplier_id, detail: a });
    } else if (a.kind === 'new_product') {
      if (!knownNew.has(String(a.supplier_id))) {
        await logEvent(db, { kind: 'new_product', status: dry ? 'dry_run' : 'pending', supplier_id: a.supplier_id, vial: a.target.vial, kit: a.target.kit, detail: a });
      }
    } else {
      await logEvent(db, { kind: a.kind, status: 'error', spbc_name: a.spbc_name, supplier_id: a.supplier_id, detail: a });
    }
  }
  const metaUpdated = await updateProductMeta(db, {
    stock: supplier.stock,
    details: supplier.details,
    feed: supplier.feed,
    baseUrl: base(env),
  });
  const restock = await sendRestockEmails(db, env);
  const priceAlerts = await priceDropAlerts(env, db, actions.filter((a) => a.kind === 'price'));
  await logEvent(db, {
    kind: 'run',
    status,
    detail: { tier: supplier.tier, feed_products: Object.keys(supplier.feed).length, counts, meta_updated: metaUpdated, restock, price_alerts: priceAlerts },
  });
  return { ok: true, dry, counts, actions, restock };
}

/** Every 2 hours: price/stock sync + payment reminders. Daily (13:00 UTC): digest. */
export async function runScheduled(cron, env) {
  const db = env.DB;
  await ensureSyncSchema(db);
  if (cron === DIGEST_CRON) {
    await computeBestSellers(db).catch(() => null);
    const cleaned = await cleanupOldData(db).catch((e) => ({ error: String(e.message || e) }));
    if (!cleaned.skipped) await logEvent(db, { kind: 'cleanup', status: cleaned.error ? 'error' : 'done', detail: cleaned });
    const digest = await dailyDigest(env, db).catch((e) => ({ error: String(e.message || e) }));
    await logEvent(db, { kind: 'digest', status: digest.error ? 'error' : 'done', detail: digest });
    const restock = await restockReminders(env, db).catch((e) => ({ error: String(e.message || e) }));
    if (restock.sent || restock.error) await logEvent(db, { kind: 'restock_reminders', status: restock.error ? 'error' : 'done', detail: restock });
    // Once a day, make sure show-me-source's checkout still matches the SPBC Fill auto-fill.
    const checkout = await checkoutWatch(env, db).catch((e) => ({ skipped: 'error', error: String(e.message || e) }));
    if (checkout.ok === false || checkout.error) {
      await logEvent(db, { kind: 'checkout_watch', status: checkout.ok === false ? 'error' : 'done', detail: checkout });
    }
    return { digest, checkout };
  }
  const sync = await runSync(env);
  await syncBreakAlert(env, db).catch(() => null);
  const reviews = await reviewRequests(env, db).catch((e) => ({ error: String(e.message || e) }));
  if (reviews.sent || reviews.error) await logEvent(db, { kind: 'reviews', status: reviews.error ? 'error' : 'done', detail: reviews });
  const reminders = await paymentReminders(env, db).catch((e) => ({ error: String(e.message || e) }));
  if (!reminders.skipped) {
    await logEvent(db, { kind: 'reminders', status: reminders.error ? 'error' : 'done', detail: reminders });
  }
  const matched = await autoMatch(env, db).catch((e) => ({ error: String(e.message || e) }));
  const texts = await placeTexts(env, db).catch((e) => ({ error: String(e.message || e) }));
  // Solana stablecoin payments: confirm any that arrived while nobody had the pay page open.
  if (ordersReady(env)) {
    const sol = await ordersApi(env, '/admin/crypto/sweep', { method: 'POST', body: {} }).catch((e) => ({ error: String(e.message || e) }));
    if (sol && (sol.error || sol.paid)) await logEvent(db, { kind: 'crypto_sweep', status: sol.error ? 'error' : 'done', detail: sol });
    // A crypto payment just confirmed: send the "place it at show-me-source" alert now, not in 2 hours.
    if (sol && sol.paid) await placeTexts(env, db).catch(() => null);
  }
  // Referral credit is earned (and store credit kept or given back) once the order's status is final.
  if (ordersReady(env)) {
    const codes = await settleCodes(db, async (n) => {
      const d = await ordersApi(env, `/admin/orders/${encodeURIComponent(n)}`);
      return d && d.order ? d.order.status : null;
    }).catch((e) => ({ error: String(e.message || e) }));
    if (codes.error || codes.earned || codes.voided || codes.kept || codes.released) {
      await logEvent(db, { kind: 'codes', status: codes.error ? 'error' : 'done', detail: codes });
    }
  }
  if (texts.sent || texts.error) await logEvent(db, { kind: 'place_texts', status: texts.error ? 'error' : 'done', detail: texts });
  if (!matched.skipped && (matched.error || matched.paid || matched.shipped)) {
    await logEvent(db, { kind: 'auto_match', status: matched.error ? 'error' : 'done', detail: matched });
  }
  const health = await healthCheck(env, db).catch((e) => ({ ok: false, problems: [String(e.message || e)] }));
  return { sync, reminders, matched, health };
}

/** Constant-time-ish string compare for bearer tokens. */
function sameToken(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (!x || !y || x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

/**
 * GET /partner-prices  (Authorization: Bearer PARTNER_PRICES_TOKEN)
 * Partner wholesale prices only: product name + partner price. No supplier data.
 * Cached 30 minutes so admin page loads do not hit the supplier every time.
 */
async function partnerPrices(request, env, ctx) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const auth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!sameToken(auth, env.PARTNER_PRICES_TOKEN)) return json({ error: 'unauthorized' }, 401);

  const cache = caches.default;
  const cacheKey = new Request('https://partner-prices.cache/v1');
  const hit = await cache.match(cacheKey);
  if (hit) return json(await hit.json());

  let supplier;
  try {
    supplier = await fetchSupplier(env);
  } catch (err) {
    return json({ error: 'prices_unavailable' }, 503);
  }
  await ensureSyncSchema(env.DB);
  const map = (await env.DB.prepare('SELECT supplier_id, spbc_name, skip, low_inventory FROM supplier_map').all()).results;
  const products = partnerPriceList(
    { feed: supplier.feed, stock: supplier.stock, map },
    { vialMarkup: Number(env.PARTNER_VIAL_MARKUP ?? 15), kitMarkup: Number(env.PARTNER_KIT_MARKUP ?? 100) }
  );
  const body = { ok: true, updated_at: new Date().toISOString(), products };
  ctx.waitUntil(
    cache.put(cacheKey, new Response(JSON.stringify(body), { headers: { 'Cache-Control': 'max-age=1800' } }))
  );
  return json(body);
}

const DIGEST_CRON = '0 13 * * *'; // not exported: a Worker's main module may only export handlers

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event.cron, env));
  },
  /** supplier@springfieldpbc.com (Cloudflare Email Routing rule -> this Worker). */
  async email(message, env) {
    await handleEmail(message, env);
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/partner-prices') return partnerPrices(request, env, ctx);
    return new Response('spbc-supplier-sync: runs on a schedule. See the SPBC admin, Supplier sync tab.', {
      headers: { 'Content-Type': 'text/plain' },
    });
  },
};
