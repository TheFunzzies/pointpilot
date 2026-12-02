import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const read = f => readFileSync(path.join(pub, f), 'utf8');

const html = read('index.html');
const app = read('app.js');
const finder = read('finder-ui.js');
const css = read('styles.css');

test('Phase 2 navigation: 5 primary top-level tabs + pinned Settings outside submenu', () => {
  const navMatch = html.match(/<nav aria-label="Primary">([\s\S]*?)<details class="nav-more">/);
  assert.ok(navMatch, 'primary nav block should exist before Tools disclosure');
  const primaryViews = [...navMatch[1].matchAll(/data-view="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(primaryViews, ['finder', 'hub-deals', 'builder', 'alerts', 'wallet']);
  assert.match(html, /class="sidebottom"[\s\S]*data-view="system"/, 'Settings should be pinned in sidebar footer');
});

test('Phase 2 CSP compliance: no inline event handlers or scripts in finder-ui.js and index.html', () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\son(click|change|input|load|error|submit|keydown)\s*=/i);
  assert.doesNotMatch(finder, /\son(click|change|input)=["']/i);
});

test('Phase 2 Unified Search exposes Phase 1 flight/hotel filters, force refresh, clickable date strip, and shortfalls', () => {
  for (const id of ['fdProgram', 'fdAirline', 'fdSeatProduct', 'fdShowUnfunded', 'fdForceRefresh', 'fdHotelProgram', 'fdHotelRoomType', 'fdHotelName', 'fdHotelRank', 'advProgram', 'advCarrier', 'advHotelName', 'advForceRefresh']) {
    assert.ok(html.includes(`id="${id}"`), `missing control #${id}`);
  }
  assert.match(html, /data-fdmode="exact"/);
  assert.match(html, /data-search-back="flights"/);
  assert.match(finder, /<button type="button" class="\$\{cls\}" data-fd-day=/, 'date strip tiles must be interactive buttons');
  assert.match(finder, /taxesConvertedFrom/);
  assert.match(finder, /unfundedAwards/);
  assert.match(finder, /shortfallPoints/);
  assert.match(finder, /bypassCache: true/);
});

test('Phase 2 Deals & Explore hub, Wallet sub-tabs, Alert creator, Trips safety check, and Quick Setup banner', () => {
  for (const tab of ['opps', 'explore', 'discover', 'cash']) {
    assert.match(html, new RegExp(`data-hub="${tab}"`));
    assert.match(html, new RegExp(`id="hubPanel-${tab}"`));
  }
  for (const tab of ['balances', 'expirations', 'buy', 'sync']) {
    assert.match(html, new RegExp(`data-wtab="${tab}"`));
    assert.match(html, new RegExp(`id="walletPanel-${tab}"`));
  }
  assert.ok(html.indexOf('id="walletGroups"') < html.indexOf('id="expirationHeading"'), 'Wallet balances should precede expirations');
  for (const id of ['toggleAlertCreator', 'alertCreator', 'submitAlertCreator', 'fdOnboarding', 'topWalletPill']) {
    assert.ok(html.includes(`id="${id}"`), `missing element #${id}`);
  }
  assert.match(html, /id="view-builder"[\s\S]*data-readiness="trip"/, 'Trips header should surface Pre-Transfer Safety Check');
  assert.match(app, /function setDealsHubTab\(/);
  assert.match(app, /function setWalletTab\(/);
  assert.match(css, /\.fd-day\.selected/);
  assert.match(css, /\.onboard-banner/);
});
