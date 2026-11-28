import assert from 'node:assert';
import { CHECKOUT_HOOKS, missingCheckoutHooks, checkoutLooksBroken } from '../src/checkout.js';

// A page that still has every hook the bookmarklet needs.
const goodHtml = `
<script>function setProductQty(id, n){/*...*/}</script>
<input id="qty-123" value="0">
<input id="fname"><input id="lname"><input id="email"><input id="phone">
<input id="addr1"><input id="city"><input id="state"><input id="zip">
<select id="shipping"></select>
<input type="checkbox" id="ck-plain">
`;

assert.deepEqual(missingCheckoutHooks(goodHtml), [], 'a current page misses nothing');
assert.equal(checkoutLooksBroken(missingCheckoutHooks(goodHtml)), false, 'current page is not broken');

// They renamed the cart function -> the bookmarklet bails -> broken.
const noQtyFn = goodHtml.replace('setProductQty', 'setCartQty');
assert.ok(missingCheckoutHooks(noQtyFn).includes('setProductQty'));
assert.equal(checkoutLooksBroken(missingCheckoutHooks(noQtyFn)), true, 'missing setProductQty is broken');

// A rebuilt checkout with different field ids -> many missing -> broken.
const rebuilt = '<script>function setProductQty(){}</script><input id="qty-1"><input name="first_name"><input name="last_name"><input name="contact_email">';
assert.ok(missingCheckoutHooks(rebuilt).length >= 4);
assert.equal(checkoutLooksBroken(missingCheckoutHooks(rebuilt)), true, 'restructured fields are broken');

// A single cosmetic change (one field gone) is NOT treated as broken (avoid false alarms).
const oneGone = goodHtml.replace('id="phone"', 'id="telephone"');
assert.deepEqual(missingCheckoutHooks(oneGone), ['id="phone"']);
assert.equal(checkoutLooksBroken(missingCheckoutHooks(oneGone)), false, 'one changed field is not an alert');

assert.ok(CHECKOUT_HOOKS.includes('setProductQty'));
console.log('checkout.test.mjs: all assertions passed');
