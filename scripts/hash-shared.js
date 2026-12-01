/**
 * Content-hash shared site-header/atmosphere/age-gate and rewrite HTML refs.
 * Source of truth: unhashed files (site-header.css, site-header.js, …).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const shared = path.join(root, 'shared');

const pairs = [
  ['site-header.css', 'site-header'],
  ['site-header.js', 'site-header'],
  ['site-atmosphere.css', 'site-atmosphere'],
  ['site-atmosphere.js', 'site-atmosphere'],
  ['age-gate.js', 'age-gate'],
  ['store.js', 'store'],
  ['calculator.js', 'calculator'],
  ['track.js', 'track'],
  ['admin-tools.js', 'admin-tools'],
  ['customer.js', 'customer'],
  ['spbc-2026.css', 'spbc-2026'],
];

const mapping = {};

for (const [srcName, base] of pairs) {
  const src = path.join(shared, srcName);
  if (!fs.existsSync(src)) {
    console.error('Missing', src);
    process.exit(1);
  }
  const buf = fs.readFileSync(src);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const ext = path.extname(srcName);
  const destName = `${base}.${hash}${ext}`;
  fs.writeFileSync(path.join(shared, destName), buf);

  const reOld = new RegExp(`^${base}\\.[a-f0-9]{8}\\${ext}$`);
  for (const f of fs.readdirSync(shared)) {
    if (reOld.test(f) && f !== destName) {
      fs.unlinkSync(path.join(shared, f));
      console.log('removed', f);
    }
  }
  mapping[`${base}${ext}`] = destName;
  console.log(`${srcName} -> ${destName}`);
}

// Content-hash the brand logos so a changed image gets a new URL (cache-safe swaps).
// Referenced via {{mark_webp}} / {{wordmark_webp}} tokens in the partials; build-pages
// resolves the hashed name, so no HTML rewrite is needed here.
const brandDir = path.join(root, 'assets', 'brand');
for (const srcName of ['spbc-mark-h96.webp', 'spbc-wordmark-h120.webp']) {
  const src = path.join(brandDir, srcName);
  if (!fs.existsSync(src)) {
    console.error('Missing', src);
    process.exit(1);
  }
  const buf = fs.readFileSync(src);
  const ext = path.extname(srcName);
  const base = path.basename(srcName, ext);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const destName = `${base}.${hash}${ext}`;
  fs.writeFileSync(path.join(brandDir, destName), buf);
  const reOld = new RegExp(`^${base}\\.[a-f0-9]{8}\\${ext}$`);
  for (const f of fs.readdirSync(brandDir)) {
    if (reOld.test(f) && f !== destName) {
      fs.unlinkSync(path.join(brandDir, f));
      console.log('removed', f);
    }
  }
  console.log(`${srcName} -> ${destName}`);
}

const htmlFiles = [
  'index.html',
  'calculator.html',
  'contact.html',
  'track.html',
  'admin.html',
  'qr.html',
  'my-orders.html',
  'review.html',
  'lab-reports.html',
  'email-preferences.html',
  'privacy.html',
];

const rewrites = [
  [/\/shared\/site-header\.[a-f0-9]{8}\.css/g, `/shared/${mapping['site-header.css']}`],
  [/\/shared\/site-header\.[a-f0-9]{8}\.js/g, `/shared/${mapping['site-header.js']}`],
  [/\/shared\/site-atmosphere\.[a-f0-9]{8}\.css/g, `/shared/${mapping['site-atmosphere.css']}`],
  [/\/shared\/site-atmosphere\.[a-f0-9]{8}\.js/g, `/shared/${mapping['site-atmosphere.js']}`],
  [/\/shared\/age-gate\.[a-f0-9]{8}\.js/g, `/shared/${mapping['age-gate.js']}`],
  [/\/shared\/store\.[a-f0-9]{8}\.js/g, `/shared/${mapping['store.js']}`],
  [/\/shared\/calculator\.[a-f0-9]{8}\.js/g, `/shared/${mapping['calculator.js']}`],
  [/\/shared\/track\.[a-f0-9]{8}\.js/g, `/shared/${mapping['track.js']}`],
  [/\/shared\/admin-tools\.[a-f0-9]{8}\.js/g, `/shared/${mapping['admin-tools.js']}`],
  [/\/shared\/customer\.[a-f0-9]{8}\.js/g, `/shared/${mapping['customer.js']}`],
  [/\/shared\/spbc-2026\.[a-f0-9]{8}\.css/g, `/shared/${mapping['spbc-2026.css']}`],
  [/\/shared\/titration\.[a-f0-9]{8}\.js/g, `/shared/${mapping['titration.js']}`],
];

for (const hf of htmlFiles) {
  const p = path.join(root, hf);
  if (!fs.existsSync(p)) continue;
  let t = fs.readFileSync(p, 'utf8');
  const orig = t;
  for (const [re, rep] of rewrites) t = t.replace(re, rep);
  if (t !== orig) {
    fs.writeFileSync(p, t);
    console.log('updated', hf);
  } else {
    console.log('no change', hf);
  }
}

console.log(JSON.stringify(mapping, null, 2));
