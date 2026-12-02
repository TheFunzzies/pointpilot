import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { buildBookingGuide, BANK_TRANSFER_URLS } = await import('../lib/booking-guide.mjs');

const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const read = f => readFileSync(path.join(pub, f), 'utf8');

test('Phase 3 flight booking guide: 3 steps, advisories, bank portal, bonus/hold tip, and rebook payload', () => {
  const transfers = {
    banks: { chase: { name: 'Chase Ultimate Rewards', minTransfer: 1000, increment: 1000 }, amex: { name: 'American Express Membership Rewards', minTransfer: 1000, increment: 1000 } },
    programs: {
      flyingblue: { transfers: { amex: { ratio: [1, 1], days: 2, bonusPct: 0.25, bonusEnds: '2099-05-01' } } },
      united: { transfers: { chase: { ratio: [1, 1], days: 0 } } }
    }
  };
  const guide = buildBookingGuide({
    kind: 'flight',
    travelers: 2,
    cabin: 'business',
    legs: [
      {
        dir: 'Outbound', pay: 'points', origin: 'JFK', destination: 'CDG', date: '2027-04-10',
        departTime: '19:30', arriveTime: '08:45', flightNumbers: ['AF7'], airlines: 'Air France',
        program: 'flyingblue', programName: 'Air France/KLM Flying Blue',
        pointsPerTraveler: 50000, taxesPerTraveler: 270, taxesCurrency: 'EUR',
        taxesConvertedFrom: { amount: 250, currency: 'EUR', rate: 1.08 },
        seats: 2, mixedCabinPct: 80, bookUrl: 'https://wwws.airfrance.us/deep'
      },
      {
        dir: 'Return', pay: 'points', origin: 'CDG', destination: 'JFK', date: '2027-04-17',
        flightNumbers: ['UA56'], program: 'united', programName: 'United MileagePlus',
        pointsPerTraveler: 70000, taxesPerTraveler: 95, seats: 4
      }
    ],
    plan: [
      { from: 'united', to: 'united', fromPoints: 40000, toPoints: 40000, direct: true },
      { from: 'amex', to: 'flyingblue', fromPoints: 80000, toPoints: 100000, direct: false, days: 2, bonusPct: 25 },
      { from: 'chase', to: 'united', fromPoints: 100000, toPoints: 100000, direct: false, days: 0 }
    ]
  }, { transfers, today: '2026-12-02' });

  assert.equal(guide.kind, 'flight');
  assert.equal(guide.step1.items.length, 2);
  assert.equal(guide.step1.items[0].bookUrl, 'https://wwws.airfrance.us/deep');
  assert.match(guide.step1.items[0].copyScript, /AF7.*JFK -> CDG.*2027-04-10.*business cabin.*2 travelers/);
  assert.ok(guide.step1.advisories.some(a => /Only 2 award seats/.test(a.text)));
  assert.ok(guide.step1.advisories.some(a => /Mixed cabin.*80%/.test(a.text)));
  assert.ok(guide.step1.advisories.some(a => /converted from EUR/.test(a.text)));

  assert.equal(guide.step2.needsTransfer, true);
  assert.equal(guide.step2.steps[0].kind, 'direct');
  assert.equal(guide.step2.steps[1].portalUrl, BANK_TRANSFER_URLS.amex);
  assert.equal(guide.step2.steps[1].bonusPct, 25);
  assert.equal(guide.step2.steps[1].slow, true);
  assert.match(guide.step2.steps[1].holdTip, /hold/i);
  assert.equal(guide.step2.steps[2].portalUrl, BANK_TRANSFER_URLS.chase);
  assert.equal(guide.step2.steps[2].slow, false);

  assert.ok(guide.step3.redepositNotes.some(n => /United MileagePlus redeposits award miles for free/.test(n)));
  assert.equal(guide.step3.rebookAlerts.length, 2);
  assert.deepEqual(
    guide.step3.rebookAlerts[0],
    { kind: 'rebook', program: 'flyingblue', origin: 'JFK', destination: 'CDG', date: '2027-04-10', cabin: 'business', travelers: 2, paidPoints: 50000, paidTaxes: 270, title: 'Booked JFK→CDG 2027-04-10 · Air France/KLM Flying Blue' }
  );
});

test('Phase 3 hotel booking guide & validation', () => {
  const guide = buildBookingGuide({
    kind: 'hotel',
    hotel: { name: 'Park Hyatt Tokyo', city: 'Tokyo', checkIn: '2027-05-01', checkOut: '2027-05-07', nights: 6, roomType: 'suite', program: 'hyatt', points: 240000, estimated: true },
    plan: [{ from: 'hyatt', to: 'hyatt', fromPoints: 240000, toPoints: 240000, direct: true }]
  });
  assert.equal(guide.kind, 'hotel');
  assert.equal(guide.step2.needsTransfer, false);
  assert.ok(guide.step1.advisories.some(a => /estimate/i.test(a.text)));
  assert.ok(guide.step1.advisories.some(a => /Hyatt/i.test(a.text)));
  assert.match(guide.step1.items[0].copyScript, /Park Hyatt Tokyo.*suite room/);
  assert.throws(() => buildBookingGuide({ kind: 'flight', legs: [] }), { status: 400 });
  assert.throws(() => buildBookingGuide({ kind: 'hotel', hotel: {} }), { status: 400 });
});

test('Phase 3 modal UI wiring, accessibility, and CSP compliance', () => {
  const html = read('index.html');
  const modalJs = read('booking-guide-ui.js');
  const finder = read('finder-ui.js');
  const app = read('app.js');

  assert.match(html, /id="bookModal"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.ok(html.includes('/booking-guide-ui.js'));
  assert.doesNotMatch(modalJs, /\son(click|change|input)=["']/i);
  assert.match(modalJs, /\/api\/booking-guide/);
  assert.match(modalJs, /kind: 'rebook'|rebookAlerts/);
  assert.match(finder, /data-fd="book-guide"/);
  assert.match(finder, /data-fd="book-stopover"/);
  assert.match(finder, /data-fd="book-hotel"/);
  assert.match(app, /id="awBookGuide"/);
  assert.match(app, /PPBookingGuide\.open/);
});
