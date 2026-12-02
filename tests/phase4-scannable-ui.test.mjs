import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = await mkdtemp(path.join(os.tmpdir(), 'pp-phase4-'));
process.env.POINTPILOT_DATA_DIR = dir;
process.env.POINTPILOT_REFERENCE_URL = 'http://127.0.0.1:9/unreachable.json';
process.env.POINTPILOT_CABINS_URL = 'http://127.0.0.1:9/unreachable.json';

const { saveUser, updateSettings } = await import('../lib/settings.mjs');
const { normalizeFlightAward, normalizeHotelAward, saveAwards } = await import('../lib/awards.mjs');
const { findTrip } = await import('../lib/finder.mjs');
const { findHotels } = await import('../lib/hotelfinder.mjs');
const { writeJson } = await import('../lib/store.mjs');
const { dataFile } = await import('../lib/paths.mjs');

test.after(() => rm(dir, { recursive: true, force: true }));

const day = n => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test('Phase 4 finder returns ranked deals, bank metadata, verdict tags, and Dates x Programs matrix', async () => {
  await updateSettings({ seatsAeroApiKey: '' });
  await writeJson(dataFile('award-cache.json'), []);
  await saveUser({ balances: [{ code: 'chase', balance: 180000, cpp: 1.6 }] });

  const d1 = day(45), d2 = day(46), r1 = day(52), r2 = day(53);
  await saveAwards([
    normalizeFlightAward({ id: 'ac-o1', program: 'aeroplan', origin: 'JFK', destination: 'HND', date: d1, cabin: 'business', mileageCost: 75000, totalTaxes: 60, direct: true, airlines: 'NH', remainingSeats: 2 }),
    normalizeFlightAward({ id: 'ac-o2', program: 'aeroplan', origin: 'JFK', destination: 'HND', date: d2, cabin: 'business', mileageCost: 80000, totalTaxes: 60, direct: true, airlines: 'NH', remainingSeats: 4 }),
    normalizeFlightAward({ id: 'ba-o1', program: 'ba', origin: 'JFK', destination: 'HND', date: d1, cabin: 'business', mileageCost: 72000, totalTaxes: 420, direct: true, airlines: 'JL', remainingSeats: 2 }),
    normalizeFlightAward({ id: 'aa-o1', program: 'american', origin: 'JFK', destination: 'HND', date: d1, cabin: 'business', mileageCost: 60000, totalTaxes: 20, direct: true, airlines: 'JL', remainingSeats: 1 }),
    normalizeFlightAward({ id: 'ac-r1', program: 'aeroplan', origin: 'HND', destination: 'JFK', date: r1, cabin: 'business', mileageCost: 75000, totalTaxes: 60, direct: true, airlines: 'NH', remainingSeats: 2 }),
    normalizeFlightAward({ id: 'ba-r2', program: 'ba', origin: 'HND', destination: 'JFK', date: r2, cabin: 'business', mileageCost: 72000, totalTaxes: 420, direct: true, airlines: 'JL', remainingSeats: 2 })
  ]);

  const r = await findTrip(
    { origins: 'JFK', destination: 'HND', earliest: day(44), latest: day(55), nights: 7, cabin: 'business' },
    { allowApi: false, allowGoogle: false, cash: false, positioning: false }
  );

  // Deals list has multiple ranked funded combinations enriched with bank & verdict metadata.
  assert.ok(Array.isArray(r.deals) && r.deals.length >= 2, 'should return ranked deals array');
  assert.equal(r.deals[0].affordable, true);
  assert.ok(r.deals[0].fundingBanks.includes('chase'), 'fundingBanks should include chase');
  assert.ok(r.deals[0].transferBanks.includes('chase'), 'transferBanks should include chase');
  assert.ok(['great', 'good', 'points', 'cash'].includes(r.deals[0].verdict));
  assert.equal(r.cashBenchmark, null);

  // Unfunded awards also carry transferBanks for bank-currency filtering.
  assert.ok(r.unfundedAwards.length > 0);
  assert.ok(Array.isArray(r.unfundedAwards[0].transferBanks));

  // Dates x Programs matrix covers outbound and return with funded/unfunded flags.
  assert.ok(r.matrix && r.matrix.programs.length >= 3, 'matrix should list seen programs');
  assert.equal(r.matrix.rows.length, 2, 'matrix should have two outbound dates');
  assert.equal(r.matrix.minPoints, 60000);
  const row1 = r.matrix.rows.find(x => x.date === d1);
  assert.ok(row1.cells.aeroplan?.fundable === true && row1.cells.aeroplan?.direct === true);
  assert.ok(row1.cells.american?.fundable === false);
  assert.ok(r.matrix.return && r.matrix.return.rows.length === 2, 'round-trip search should include return matrix');
});

test('Phase 4 hotelfinder enriches stays with transferBanks, fundingBanks, and valueTier', async () => {
  await updateSettings({ seatsAeroApiKey: '', serpApiKey: '' });
  await writeJson(dataFile('award-cache.json'), []);
  await saveUser({ balances: [{ code: 'chase', balance: 150000, cpp: 1.8 }] });

  const ci = day(50);
  await saveAwards([
    normalizeHotelAward({ id: 'ph-tokyo', program: 'hyatt', name: 'Park Hyatt Tokyo', location: 'Tokyo', city: 'Tokyo', checkIn: ci, roomType: 'standard', nightlyPoints: 30000, cashValue: 800 }),
    normalizeHotelAward({ id: 'conrad-tokyo', program: 'hilton', name: 'Conrad Tokyo', location: 'Tokyo', city: 'Tokyo', checkIn: ci, roomType: 'standard', nightlyPoints: 95000, cashValue: 600 })
  ]);

  const r = await findHotels({ destination: 'Tokyo', checkIn: ci, nights: 3 }, { allowApi: false, allowGoogle: false });
  const ph = r.hotels.find(h => h.program === 'hyatt');
  const conrad = r.hotels.find(h => h.program === 'hilton');
  assert.ok(ph && conrad);
  assert.ok(ph.transferBanks.includes('chase'), 'Hyatt should list Chase as transfer bank');
  assert.ok(ph.fundingBanks.includes('chase'), 'Funded Hyatt stay should list Chase in fundingBanks');
  assert.equal(ph.valueTier, 'great');
  assert.ok(conrad.transferBanks.includes('amex'), 'Hilton should list Amex as transfer bank');
});

test('Phase 4 UI structure, CSP compliance, slim search bar, filter chips, scannable rows, and calendar matrix', () => {
  const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
  const html = readFileSync(path.join(pub, 'index.html'), 'utf8');
  const finder = readFileSync(path.join(pub, 'finder-ui.js'), 'utf8');
  const css = readFileSync(path.join(pub, 'styles.css'), 'utf8');

  // Slim command bar + collapsible filter popover with live badge
  assert.match(html, /class="card searchbox fd-form fd-slim-bar"/);
  assert.match(html, /id="fdMoreFilters"/);
  assert.match(html, /id="fdFilterCount"/);

  // Scannable rows, benchmark strip, instant chip bars, and Dates x Programs matrix
  for (const token of ['fd-bench', 'fdChipBar', 'fdHotelChipBar', 'data-fchip', 'data-hchip', 'data-fdview="matrix"', 'data-mcell-date', 'data-toggle-row', 'award-row', 'fd-drawer']) {
    assert.ok(finder.includes(token), `finder-ui.js missing Phase 4 feature token: ${token}`);
  }
  for (const sel of ['.fd-slim-bar', '.fd-bench', '.chip-bar', '.fchip.active', '.award-row-main', '.matrix-table', '.matrix-cell.low', '.fd-drawer']) {
    assert.ok(css.includes(sel), `styles.css missing Phase 4 selector: ${sel}`);
  }

  // CSP & honest wording invariants
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\son(click|change|input|load|error|submit|keydown)\s*=/i);
  assert.doesNotMatch(finder, /\son(click|change|input)=["']/i);
  assert.doesNotMatch(finder, /live confirmed|API verified/i);
});
