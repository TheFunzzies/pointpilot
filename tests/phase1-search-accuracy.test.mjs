import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(os.tmpdir(), 'pp-phase1-'));
process.env.POINTPILOT_DATA_DIR = dir;
process.env.POINTPILOT_REFERENCE_URL = 'http://127.0.0.1:9/unreachable.json';
process.env.POINTPILOT_CABINS_URL = 'http://127.0.0.1:9/unreachable.json';

const { saveUser, updateSettings } = await import('../lib/settings.mjs');
const { normalizeFlightAward, normalizeHotelAward, saveAwards, queryFlights } = await import('../lib/awards.mjs');
const { findTrip, trimOptions } = await import('../lib/finder.mjs');
const { searchTrip } = await import('../lib/search.mjs');
const { findHotels } = await import('../lib/hotelfinder.mjs');
const { mapAvailability, searchSeatsAero } = await import('../lib/seatsaero.mjs');
const { mapTrip } = await import('../lib/flights.mjs');
const { convertMinorToUsd } = await import('../lib/fx.mjs');
const { buildReport } = await import('../lib/readiness.mjs');
const { writeJson } = await import('../lib/store.mjs');
const { dataFile } = await import('../lib/paths.mjs');

test.after(() => rm(dir, { recursive: true, force: true }));

const day = n => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const response = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('Area 1: trimOptions and findTrip preserve reachable programs, nonstops, and late-window dates', async () => {
  const earliest = day(40), latest = day(98);
  await updateSettings({ seatsAeroApiKey: '' });
  await writeJson(dataFile('award-cache.json'), []);
  await saveUser({ balances: [{ code: 'chase', balance: 200000, cpp: 1.6 }] });

  // Flood the target day with 10 cheap unreachable awards (AA/Delta) plus connecting Chase-reachable options,
  // and put a valid Chase->Aeroplan nonstop round trip later in the 58-day window.
  const awards = [];
  for (let i = 0; i < 10; i++) {
    awards.push(normalizeFlightAward({ id: `aa-out-${i}`, program: 'american', origin: 'JFK', destination: 'HND', date: day(85), cabin: 'business', mileageCost: 45000 + i * 500, totalTaxes: 20, direct: false, airlines: 'AA' }));
    awards.push(normalizeFlightAward({ id: `aa-back-${i}`, program: 'american', origin: 'HND', destination: 'JFK', date: day(92), cabin: 'business', mileageCost: 45000 + i * 500, totalTaxes: 20, direct: false, airlines: 'AA' }));
  }
  // Fill earlier days with cheap Delta flights that would previously starve late dates at perDirection=120.
  for (let d = 40; d < 80; d++) {
    for (let k = 0; k < 4; k++) {
      awards.push(normalizeFlightAward({ id: `dl-${d}-${k}`, program: 'delta', origin: 'JFK', destination: 'HND', date: day(d), cabin: 'business', mileageCost: 35000 + k * 100, totalTaxes: 25, direct: false, airlines: 'DL' }));
    }
  }
  // Actual fundable target via Chase -> Aeroplan nonstop on NH.
  awards.push(normalizeFlightAward({
    id: 'ac-out', program: 'aeroplan', origin: 'JFK', destination: 'HND', date: day(85), cabin: 'business', mileageCost: 75000, totalTaxes: 60, direct: true, airlines: 'NH',
    flights: [{ id: 'f1', origin: 'JFK', destination: 'HND', departUtc: `${day(85)}T12:00:00Z`, arriveUtc: `${day(86)}T15:00:00Z`, depart: { date: day(85), time: '12:00' }, arrive: { date: day(86), time: '15:00' }, arriveDayOffset: 1, totalDurationMin: 840, stops: 0, layovers: [], flightNumbers: ['NH109'], airlines: ['ANA'], segments: [{ carrier: 'NH', airline: 'ANA', origin: 'JFK', destination: 'HND' }], product: { type: 'THE Room', aircraft: 'Boeing 777-300ER', score: 5 }, mileageCost: 75000, taxes: 60 }]
  }));
  awards.push(normalizeFlightAward({ id: 'ac-back', program: 'aeroplan', origin: 'HND', destination: 'JFK', date: day(92), cabin: 'business', mileageCost: 75000, totalTaxes: 60, direct: true, airlines: 'NH' }));
  await saveAwards(awards);

  const r = await findTrip({ origins: 'JFK', destination: 'HND', earliest, latest, nights: 7, cabin: 'business', includeUnfunded: true }, { allowApi: false, allowGoogle: false, positioning: false });
  assert.equal(r.best.type, 'points');
  assert.equal(r.best.legs[0].program, 'aeroplan');
  assert.equal(r.best.legs[0].departTime, '12:00');
  assert.equal(r.best.legs[0].seatProduct, 'THE Room');
  assert.equal(r.best.legs[0].durationMin, 840);
  // Unfunded awards and all-awards calendar remain visible with exact shortfall math.
  assert.ok(r.unfundedAwards.length > 0);
  assert.equal(r.unfundedAwards[0].affordable, false);
  assert.ok(r.unfundedAwards[0].shortfallPoints > 0);
  assert.equal(r.unfundedAwards[0].reachable, false);
  assert.ok(r.allAwards.some(a => a.affordable) && r.allAwards.some(a => !a.affordable));
  assert.ok(r.calendar.allOutbound.length > r.calendar.outbound.length);

  // Program & airline filters isolate exact awards.
  const filtered = await findTrip({ origins: 'JFK', destination: 'HND', earliest, latest, nights: 7, cabin: 'business', programs: 'aeroplan', airlines: 'NH' }, { allowApi: false, allowGoogle: false, positioning: false });
  assert.equal(filtered.best.legs[0].program, 'aeroplan');
  assert.equal(filtered.counts.outbound, 1);

  // trimOptions keeps a low-fee variant alongside a cheaper high-fee award in the same bucket.
  const trimmed = trimOptions([
    { date: day(85), program: 'ba', direct: true, mileageCost: 50000, totalTaxes: 450 },
    { date: day(85), program: 'ba', direct: true, mileageCost: 55000, totalTaxes: 80 }
  ]);
  assert.equal(trimmed.length, 2);
});

test('Area 2: seats.aero forwards directOnly, sources, carriers, respects scoped cache replacement, and supports bypassCache', async () => {
  const D = day(55);
  await updateSettings({ seatsAeroApiKey: 'pro_phase1_test' });
  await writeJson(dataFile('award-cache.json'), []);
  await writeJson(dataFile('provider-search-cache.json'), []);
  await saveUser({ balances: [{ code: 'chase', balance: 200000 }] });

  // Seed a connecting United award that must survive a nonstop Aeroplan-only refresh.
  await saveAwards([normalizeFlightAward({ id: 'keep-ua', dataSource: 'seats.aero', program: 'united', origin: 'BOS', destination: 'NRT', date: D, cabin: 'business', mileageCost: 80000, totalTaxes: 50, direct: false })]);

  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    urls.push(String(url));
    return response({
      data: [{
        ID: 'ac-direct-1', Date: D, Source: 'aeroplan', UpdatedAt: new Date().toISOString(),
        Route: { OriginAirport: 'BOS', DestinationAirport: 'NRT', Source: 'aeroplan' },
        JAvailable: true, JMileageCost: 75000, JRemainingSeats: 2, JDirect: true, JAirlines: 'NH', JTotalTaxes: 8500, TaxesCurrency: 'CAD'
      }],
      hasMore: false
    });
  };
  try {
    const r1 = await findTrip({ origins: 'BOS', destination: 'NRT', earliest: D, latest: D, tripType: 'one-way', cabin: 'business', nonstopOnly: true, programs: ['aeroplan'], airlines: ['NH'] }, { allowGoogle: false, cash: false, positioning: false });
    assert.equal(urls.length, 1);
    assert.match(urls[0], /only_direct_flights=true/);
    assert.match(urls[0], /sources=aeroplan/);
    assert.match(urls[0], /carriers=NH/);
    assert.equal(r1.best.legs[0].program, 'aeroplan');

    // Scoped replacement preserved the cached United connecting row.
    const stored = await queryFlights({ origins: ['BOS'], destinations: ['NRT'], start: D, end: D, cabin: 'business' });
    assert.ok(stored.some(r => r.program === 'united' && r.direct === false));
    assert.ok(stored.some(r => r.program === 'aeroplan' && r.direct === true));

    // Repeat identical query uses cache (no new API call); bypassCache=true forces a fresh call.
    await findTrip({ origins: 'BOS', destination: 'NRT', earliest: D, latest: D, tripType: 'one-way', cabin: 'business', nonstopOnly: true, programs: ['aeroplan'], airlines: ['NH'] }, { allowGoogle: false, cash: false, positioning: false });
    assert.equal(urls.length, 1);
    await findTrip({ origins: 'BOS', destination: 'NRT', earliest: D, latest: D, tripType: 'one-way', cabin: 'business', nonstopOnly: true, programs: ['aeroplan'], airlines: ['NH'], bypassCache: true }, { allowGoogle: false, cash: false, positioning: false });
    assert.equal(urls.length, 2);

    // Product hunt in searchTrip forwards the product's carrier to seats.aero.
    urls.length = 0;
    await searchTrip({ origins: 'BOS', destination: 'CDG', departDate: D, flexDays: 0, product: 'AF|first|La Première' });
    assert.equal(urls.length, 1);
    assert.match(urls[0], /carriers=AF/);

    // Direct searchSeatsAero omits unsupported sources safely.
    urls.length = 0;
    await searchSeatsAero({ apiKey: 'pro_phase1_test', origins: ['BOS'], destinations: ['CDG'], start: D, end: D, cabin: 'business', sources: ['aeroplan', 'southwest'], carriers: ['AF', 'INVALID'], fetchImpl: globalThis.fetch });
    assert.match(urls[0], /sources=aeroplan(?:&|$)/);
    assert.match(urls[0], /carriers=AF(?:&|$)/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Area 3: FX converts non-USD taxes accurately across decimals while keeping readiness cautious', () => {
  assert.deepEqual(convertMinorToUsd(10000, 'USD'), { usd: 100, originalAmount: 100, currency: 'USD', rate: 1, converted: false });
  const cad = convertMinorToUsd(10000, 'CAD'); // CA$100
  assert.equal(cad.converted, true);
  assert.equal(cad.originalAmount, 100);
  assert.equal(cad.usd, 72);
  const jpy = convertMinorToUsd(15000, 'JPY'); // ¥15,000 (zero-decimal)
  assert.equal(jpy.originalAmount, 15000);
  assert.equal(jpy.usd, 99);
  const kwd = convertMinorToUsd(10000, 'KWD'); // 10.000 KWD (three-decimal)
  assert.equal(kwd.originalAmount, 10);
  assert.equal(kwd.usd, 32.5);
  assert.equal(convertMinorToUsd(5000, 'XXX'), null);

  const D = day(60);
  const avail = mapAvailability({
    ID: 'gbp-1', Date: D, Source: 'virginatlantic',
    Route: { OriginAirport: 'JFK', DestinationAirport: 'LHR', Source: 'virginatlantic' },
    JAvailable: true, JMileageCost: 47500, JTotalTaxes: 50000, TaxesCurrency: 'GBP',
    AvailabilityTrips: [{
      ID: 't-gbp', Cabin: 'business', MileageCost: 47500, TotalTaxes: 50000, TaxesCurrency: 'GBP', RemainingSeats: 2,
      AvailabilitySegments: [{ Order: 0, FlightNumber: 'VS46', OriginAirport: 'JFK', DestinationAirport: 'LHR', DepartsAt: `${D}T20:00:00Z`, ArrivesAt: `${day(61)}T08:00:00Z` }]
    }]
  }, 'business');
  assert.equal(avail.totalTaxes, 635); // £500 * 1.27
  assert.equal(avail.taxesCurrency, 'GBP');
  assert.equal(avail.taxesConvertedFrom.amount, 500);
  assert.equal(avail.flights[0].taxes, 635);
  assert.equal(avail.flights[0].taxesCurrency, 'GBP');

  const mappedTrip = mapTrip({
    ID: 't-eur', Cabin: 'business', MileageCost: 50000, TotalTaxes: 25000, TaxesCurrency: 'EUR',
    AvailabilitySegments: [{ Order: 0, FlightNumber: 'AF7', OriginAirport: 'JFK', DestinationAirport: 'CDG', DepartsAt: `${D}T20:00:00Z`, ArrivesAt: `${day(61)}T09:00:00Z` }]
  });
  assert.equal(mappedTrip.taxes, 270); // €250 * 1.08
  assert.equal(mappedTrip.taxesCurrency, 'EUR');

  // Readiness must still treat FX-converted GBP fees as unconfirmed in USD.
  const now = Date.parse('2026-10-20T12:00:00Z');
  const at = new Date(now).toISOString();
  const report = buildReport({
    scope: 'trip',
    trip: { schemaVersion: 2, revision: 0, travelers: 1, segments: [{ id: 'leg1', award: { ...avail, flight: avail.flights[0] } }], transitions: [] },
    stay: { stays: [] },
    user: { balances: [{ code: 'virginatlantic', balance: 50000 }] },
    transfers: { programs: {}, banks: {}, lastUpdated: '2026-10-20' },
    results: { leg1: { evidence: { method: 'live', requestedAt: at, observedAt: at, source: 'seats.aero', complete: true }, match: { mileageCost: 47500, totalTaxes: 635, taxesCurrency: 'GBP', remainingSeats: 2 }, code: 'MATCHED' } },
    now
  });
  assert.equal(report.items.find(i => i.category === 'fees').status, 'unknown');
});

test('Area 4: hotel finder supports program/roomType/hotelName filters, flexible-date cash matching, shortfalls and balanced ranking', async () => {
  const D = day(75);
  const D1 = day(76);
  await updateSettings({ seatsAeroApiKey: '', serpApiKey: 'serp_test' });
  await writeJson(dataFile('award-cache.json'), []);
  await writeJson(dataFile('provider-search-cache.json'), []);
  await saveUser({ balances: [{ code: 'hyatt', balance: 60000, cpp: 1.7 }, { code: 'marriott', balance: 400000, cpp: 0.7 }] });

  await saveAwards([
    // Sweet spot: 15k/nt Hyatt (3 nights = 45k pts = $765 value vs $1,650 cash => 2.16x return, $885 savings)
    normalizeHotelAward({ program: 'hyatt', name: 'Andaz Tokyo', location: 'Tokyo, Japan', city: 'Tokyo', searchLocation: 'tokyo', checkIn: D, nightlyPoints: 15000, cashValue: 550, roomType: 'standard' }),
    // Suite at same hotel (accessible via roomType: 'any' or 'suite')
    normalizeHotelAward({ program: 'hyatt', name: 'Andaz Tokyo', location: 'Tokyo, Japan', city: 'Tokyo', searchLocation: 'tokyo', checkIn: D, nightlyPoints: 30000, cashValue: 1100, roomType: 'suite' }),
    // Expensive Marriott points sink: 120k/nt (3 nights = 360k pts = $2,520 value vs $3,500 cash => 1.39x return, $980 savings)
    normalizeHotelAward({ program: 'marriott', name: 'Edition Tokyo', location: 'Tokyo, Japan', city: 'Tokyo', searchLocation: 'tokyo', checkIn: D, nightlyPoints: 120000, cashValue: 1166.67, roomType: 'standard' }),
    // Flexible-date hotel (+1 day) with no program cash rate -> matched via nearby Google Hotels offer
    normalizeHotelAward({ program: 'hyatt', name: 'Grand Hyatt Tokyo', location: 'Tokyo, Japan', city: 'Tokyo', searchLocation: 'tokyo', checkIn: D1, nightlyPoints: 18000, cashValue: null, roomType: 'standard' })
  ]);

  const fakeFetch = async () => response({
    properties: [
      { name: 'Grand Hyatt Tokyo', total_rate: { extracted_lowest: 1500 }, rate_per_night: { extracted_lowest: 500 }, overall_rating: 4.7, extracted_hotel_class: 5, link: 'https://example.com/gh' }
    ]
  });

  // Balanced ranking puts the 2.16x Hyatt sweet spot ahead of the 1.39x Marriott points sink.
  const balanced = await findHotels({ destination: 'Tokyo', checkIn: D, nights: 3, flexDays: 2, roomType: 'any' }, { allowApi: false, allowGoogle: true, fetchImpl: fakeFetch });
  assert.equal(balanced.hotels[0].name, 'Andaz Tokyo');
  assert.equal(balanced.hotels[0].roomType, 'standard');
  // Flexible-date Grand Hyatt got matched to nearby Google cash rate and flagged cashDateEstimated.
  const gh = balanced.hotels.find(h => h.name === 'Grand Hyatt Tokyo');
  assert.equal(gh.cashUsd, 1500);
  assert.equal(gh.cashSource, 'google-nearby');
  assert.equal(gh.cashDateEstimated, true);
  // Unaffordable suite (90k pts vs 60k Hyatt held) exposes shortfallPoints=30000.
  const suite = balanced.hotels.find(h => h.roomType === 'suite');
  assert.equal(suite.shortfallPoints, 30000);

  // Explicit rank='savings' ranks raw dollar savings first (Edition Tokyo $980 > Andaz $885).
  const bySavings = await findHotels({ destination: 'Tokyo', checkIn: D, nights: 3, rank: 'savings' }, { allowApi: false, allowGoogle: false });
  assert.equal(bySavings.hotels[0].name, 'Edition Tokyo');

  // Chain + hotelName + roomType filters work precisely.
  const filtered = await findHotels({ destination: 'Tokyo', checkIn: D, nights: 3, programs: ['hyatt'], roomType: 'suite', hotelName: 'Andaz' }, { allowApi: false, allowGoogle: false });
  assert.equal(filtered.hotels.length, 1);
  assert.equal(filtered.hotels[0].roomType, 'suite');
  assert.equal(filtered.hotels[0].program, 'hyatt');
});
