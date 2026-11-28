/**
 * Watch show-me-source's shop page for changes that would break the admin "SPBC Fill"
 * auto-fill bookmarklet (defined in admin.html). The bookmarklet drives these hooks; if
 * they disappear or get renamed, the fill silently stops placing orders correctly.
 *
 * This file is pure (no imports) so the check can be unit-tested without the Worker runtime.
 */

/** Tokens the SPBC Fill bookmarklet needs to find on the logged-in show-me-source shop page. */
export const CHECKOUT_HOOKS = [
  'setProductQty', // cart: the function the bookmarklet calls (it bails entirely without this)
  'id="qty-', // cart: per-product quantity inputs it reads/sets
  'id="fname"',
  'id="lname"',
  'id="email"', // must be set to supplier@springfieldpbc.com
  'id="phone"',
  'id="addr1"',
  'id="city"',
  'id="state"',
  'id="zip"',
  'id="shipping"', // shipping method
  'id="ck-plain"', // "No Show Me Source branding in the package"
];

/** Which hooks are missing from the fetched shop HTML (substring match, same as the DOM uses). */
export function missingCheckoutHooks(html) {
  const h = String(html || '');
  return CHECKOUT_HOOKS.filter((t) => !h.includes(t));
}

/**
 * Is the auto-fill broken by a page change? The bookmarklet cannot do anything without
 * setProductQty, and a handful of missing fields means the checkout was restructured.
 */
export function checkoutLooksBroken(missing) {
  return missing.includes('setProductQty') || missing.length >= 4;
}
