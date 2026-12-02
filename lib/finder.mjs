// Trip finder: "I want to go to X sometime in this window" -> the best way to pay for it.
//
// One pass gathers award space for the whole window (one seats.aero query per direction), cached
// cash fares (Travelpayouts, free) and, when needed, one or two live Google Flights prices. It then
// compares three ways to pay: all points, points one way + cash the other, or all cash. Everything
// is ranked by effective cost (points at the user's own values + fees + cash).
import { resolveAirports } from './places.mjs';
import { normalizeCabin, programId, programKind, programName, BOOKING_URLS } from './programs.mjs';
import { queryFlights } from './awards.mjs';
import { refreshFromApi, bestPerFlight, flightOptions } from './search.mjs';
import { loadHistory } from './history.mjs';
import { evaluateTrip, DEFAULT_PREFS } from './optimizer.mjs';
import { transferData } from './reference.mjs';
import { getSettings, loadUser, apiUsage } from './settings.mjs';
import { todayISO, planTransfer } from './transfers.mjs';
import { routeFares, metroCode } from './travelpayouts.mjs';
import { googleFlights, googleFlightsUrl } from './serpapi.mjs';
import { recordFares } from './cash.mjs';
import { describe, cityCodeOf } from './geo.mjs';
import { adviceFor, activeBonuses, reachablePrograms } from './playbook.mjs';
import { quotePointPurchases } from './buy-points.mjs';
import { assertCalendarDate, parseFiniteNumber, validateFlightPair } from './validate.mjs';
import { ApiError } from './errors.mjs';
import { mapLimit } from './util.mjs';

export const FINDER_LIMITS = Object.freeze({ maxSpanDays: 62, maxPairs: 600, perDate: 8, perDirection: 240, routeCombos: 6, googleAirports: 4, serpMonthlyReserve: 230 });

const bad = message => new ApiError(message, 400, 'INVALID_INPUT');
export const shift = (iso, days) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const monthsBetween = (a, b) => { const out = []; let m = a.slice(0, 7); while (m <= b.slice(0, 7) && out.length < 4) { out.push(m); const [y, mo] = m.split('-').map(Number); m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; } return out; };
const round2 = n => Math.round(n * 100) / 100;
const BANK_ORDER = ['chase', 'amex', 'capitalone', 'citi', 'bilt', 'wellsfargo', 'brex', 'ramp'];

function transferBanksFor(legs, transfers) {
  const banks = new Set();
  for (const l of legs || []) {
    if (!l?.program || (l.pay && l.pay !== 'points')) continue;
    for (const bankId of Object.keys(transfers?.programs?.[l.program]?.transfers || {})) {
      if (programKind(bankId) === 'bank') banks.add(bankId);
    }
  }
  return [...banks].sort((a, b) => {
    const ia = BANK_ORDER.indexOf(a), ib = BANK_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
}

function enrichOption(opt, cashTotal, transfers) {
  if (!opt) return opt;
  const fundingBanks = [...new Set((opt.plan || []).map(s => s.from).filter(Boolean))];
  const transferBanks = opt.type === 'cash' ? [] : transferBanksFor(opt.legs, transfers);
  const savingsUsd = cashTotal != null && opt.type !== 'cash' && opt.type !== 'unfunded' && opt.effectiveCostUsd != null
    ? round2(cashTotal - opt.effectiveCostUsd) : null;
  let verdict = 'points';
  if (opt.type === 'cash') {
    verdict = 'cash';
  } else if (opt.type === 'unfunded') {
    verdict = opt.cpp != null ? (opt.cpp >= 2.0 ? 'great' : opt.cpp >= 1.3 ? 'good' : 'cash') : 'points';
  } else if (cashTotal != null && opt.effectiveCostUsd != null) {
    if ((opt.cpp != null && opt.cpp >= 2.0) || opt.effectiveCostUsd <= cashTotal * 0.75) verdict = 'great';
    else if (opt.effectiveCostUsd <= cashTotal * 1.05 || (opt.cpp != null && opt.cpp >= 1.4)) verdict = 'good';
    else verdict = 'cash';
  }
  return {
    ...opt,
    affordable: opt.type !== 'unfunded',
    savingsUsd,
    verdict,
    fundingBanks,
    transferBanks
  };
}

function buildMatrix(rawOpts, fundedTrips, reach, travelers, transfers) {
  const fundedByKey = new Map();
  for (const t of fundedTrips || []) {
    const l = t.legs[0];
    const key = `${l.date}|${l.program}`;
    const cur = fundedByKey.get(key);
    if (!cur || t.totalSourcePoints < cur.points || (t.totalSourcePoints === cur.points && t.taxesUsd < cur.feesUsd)) {
      fundedByKey.set(key, {
        points: t.totalSourcePoints,
        feesUsd: round2(t.taxesUsd),
        direct: Boolean(l.direct),
        seats: l.remainingSeats ?? null,
        airlines: l.airlines || null,
        fundable: true,
        reachable: true
      });
    }
  }
  const rawByKey = new Map();
  const dateSet = new Set();
  const progStats = new Map();
  for (const l of rawOpts || []) {
    dateSet.add(l.date);
    const pts = Math.round(l.mileageCost) * travelers;
    const feesUsd = l.totalTaxes != null ? round2(l.totalTaxes * travelers) : null;
    const key = `${l.date}|${l.program}`;
    const cur = rawByKey.get(key);
    if (!cur || pts < cur.points || (pts === cur.points && (feesUsd ?? Infinity) < (cur.feesUsd ?? Infinity))) {
      rawByKey.set(key, {
        points: pts,
        feesUsd,
        direct: Boolean(l.direct),
        seats: l.remainingSeats ?? null,
        airlines: l.airlines || null,
        fundable: false,
        reachable: reach.has(l.program)
      });
    }
    const stat = progStats.get(l.program) || { id: l.program, minPoints: Infinity, hasFunded: false, reachable: reach.has(l.program) };
    if (pts < stat.minPoints) stat.minPoints = pts;
    if (fundedByKey.has(key)) stat.hasFunded = true;
    progStats.set(l.program, stat);
  }
  for (const t of fundedTrips || []) {
    const l = t.legs[0];
    dateSet.add(l.date);
    const stat = progStats.get(l.program) || { id: l.program, minPoints: Infinity, hasFunded: true, reachable: true };
    stat.hasFunded = true;
    if (t.totalSourcePoints < stat.minPoints) stat.minPoints = t.totalSourcePoints;
    progStats.set(l.program, stat);
  }
  const programs = [...progStats.values()]
    .sort((a, b) => Number(b.hasFunded) - Number(a.hasFunded) || Number(b.reachable) - Number(a.reachable) || a.minPoints - b.minPoints || a.id.localeCompare(b.id))
    .slice(0, 12)
    .map(p => ({
      id: p.id,
      name: programName(p.id),
      reachable: p.reachable,
      hasFunded: p.hasFunded,
      transferBanks: transferBanksFor([{ program: p.id, pay: 'points' }], transfers)
    }));
  const dates = [...dateSet].sort();
  let minPoints = Infinity;
  const rows = dates.map(date => {
    const cells = {};
    for (const p of programs) {
      const key = `${date}|${p.id}`;
      const cell = fundedByKey.get(key) || rawByKey.get(key) || null;
      if (cell) {
        cells[p.id] = cell;
        if (cell.points < minPoints) minPoints = cell.points;
      }
    }
    return { date, cells };
  });
  return { programs, rows, minPoints: Number.isFinite(minPoints) ? minPoints : null };
}

function parseList(raw) {
  if (raw == null || raw === '') return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[,;/]+/);
  return [...new Set(items.map(s => String(s ?? '').trim()).filter(Boolean))];
}

function normalizePrograms(raw) {
  const list = parseList(raw);
  const out = [];
  for (const item of list) {
    const id = programId(item);
    if (!id || programKind(id) !== 'airline') throw bad(`Unknown airline program "${item}".`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function normalizeAirlines(raw) {
  return parseList(raw).map(s => s.toUpperCase());
}

/** Validate and normalize a finder request. `homeAirports` fills in a missing origin. */
export function normalizeFinderQuery(input, { homeAirports = '', today = todayISO() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Describe the trip: where to, and roughly when.');
  const originsText = String(input.origins || homeAirports || '').trim();
  if (!originsText) throw bad('Enter where you are flying from, or save your home airports in Settings.');
  const destinationText = String(input.destination || '').trim();
  if (!destinationText) throw bad('Enter where you want to go.');
  if (originsText.length > 300 || destinationText.length > 160) throw bad('That place name is too long.');
  const origins = resolveAirports(originsText), destinations = resolveAirports(destinationText);
  const tripType = input.tripType === 'one-way' ? 'one-way' : 'round-trip';
  const travelers = parseFiniteNumber(input.travelers ?? 1, { min: 1, max: 9, integer: true, name: 'travelers' });
  const cabin = normalizeCabin(input.cabin) || 'economy';
  let earliest = assertCalendarDate(input.earliest, 'earliest date');
  const latest = assertCalendarDate(input.latest, 'latest date');
  if (latest < today) throw bad('That travel window is in the past.');
  if (earliest < today) earliest = today;
  if (latest < earliest) throw bad('The latest date is before the earliest date.');
  if (daysBetween(earliest, latest) > FINDER_LIMITS.maxSpanDays) throw bad('Choose a travel window of two months or less.');
  const nights = tripType === 'one-way' ? 0 : parseFiniteNumber(input.nights ?? 7, { min: 1, max: 30, integer: true, name: 'trip length' });
  const nightsFlex = tripType === 'one-way' ? 0 : parseFiniteNumber(input.nightsFlex ?? 2, { min: 0, max: 7, integer: true, name: 'trip length flexibility' });
  const minNights = Math.max(1, nights - nightsFlex), maxNights = nights + nightsFlex;
  if (tripType === 'round-trip' && daysBetween(earliest, latest) < minNights) throw bad('The travel window is shorter than the trip length.');
  const maxCashUsd = input.maxCashUsd == null || input.maxCashUsd === '' ? null : parseFiniteNumber(input.maxCashUsd, { min: 1, max: 1e6, name: 'cash target' });
  const programs = normalizePrograms(input.programs);
  const airlines = normalizeAirlines(input.airlines);
  return { originsText, destinationText, origins, destinations, tripType, travelers, cabin, earliest, latest, nights, nightsFlex, minNights, maxNights, nonstopOnly: Boolean(input.nonstopOnly), maxCashUsd, programs, airlines, includeUnfunded: Boolean(input.includeUnfunded), bypassCache: Boolean(input.bypassCache) };
}

// ---------- awards ----------
function matchesAirlines(option, airlines) {
  if (!airlines?.length) return true;
  const tokens = new Set();
  for (const seg of option.flight?.segments || []) {
    if (seg.carrier) tokens.add(String(seg.carrier).toUpperCase());
    if (seg.airline) tokens.add(String(seg.airline).toUpperCase());
  }
  for (const part of String(option.airlines || '').split(/[,/|]+/)) {
    const t = part.trim().toUpperCase();
    if (t) tokens.add(t);
  }
  if (!tokens.size) return false;
  return airlines.some(want => [...tokens].some(t => t === want || (want.length >= 3 && t.includes(want))));
}

/**
 * Deduplicate and trim award options without letting one program or one cheap date evict
 * fundable programs, nonstop flights, low-fee variants, or later dates in the window.
 */
export function trimOptions(options, { reachable = null, perDate = FINDER_LIMITS.perDate, perDirection = FINDER_LIMITS.perDirection } = {}) {
  // 1. Deduplicate per (date, program, directness): keep cheapest mileage + one much-lower-fee option.
  const buckets = new Map();
  const sorted = options.slice().sort((a, b) =>
    a.mileageCost - b.mileageCost ||
    Number(b.direct === true) - Number(a.direct === true) ||
    (a.totalTaxes ?? Infinity) - (b.totalTaxes ?? Infinity) ||
    (a.flight?.totalDurationMin ?? Infinity) - (b.flight?.totalDurationMin ?? Infinity)
  );
  for (const o of sorted) {
    const dirKey = o.direct === true ? 'direct' : o.direct === false ? 'conn' : 'unk';
    const key = `${o.date}|${o.program}|${dirKey}`;
    const list = buckets.get(key);
    if (!list) { buckets.set(key, [o]); continue; }
    if (list.length < 2 && o.totalTaxes != null && list[0].totalTaxes != null && o.totalTaxes <= list[0].totalTaxes - 100) {
      list.push(o);
    }
  }
  const deduped = [...buckets.values()].flat();

  // 2. Per date: prioritize reachable programs (round-robin across programs first), then fill with others.
  const hasReach = Boolean(reachable && reachable.size > 0);
  const byDate = new Map();
  for (const o of deduped) {
    if (!byDate.has(o.date)) byDate.set(o.date, []);
    byDate.get(o.date).push(o);
  }
  const selectDateSlots = list => {
    const byProgram = new Map();
    for (const o of list) {
      if (!byProgram.has(o.program)) byProgram.set(o.program, []);
      byProgram.get(o.program).push(o);
    }
    const groups = [...byProgram.values()].sort((a, b) => a[0].mileageCost - b[0].mileageCost);
    const out = [];
    while (out.length < list.length) {
      for (const g of groups) if (g.length) out.push(g.shift());
    }
    return out;
  };
  const reachByDate = new Map();
  const otherByDate = new Map();
  for (const [date, list] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const inReach = hasReach ? selectDateSlots(list.filter(o => reachable.has(o.program))) : selectDateSlots(list);
    const outReach = hasReach ? selectDateSlots(list.filter(o => !reachable.has(o.program))) : [];
    const rPick = inReach.slice(0, perDate);
    const oPick = outReach.slice(0, Math.max(0, perDate - rPick.length));
    if (rPick.length) reachByDate.set(date, rPick);
    if (oPick.length) otherByDate.set(date, oPick);
  }

  // 3. Round-robin across dates so every date in a wide window stays represented; reachable first.
  const takeRoundRobin = (dateMap, limit, acc) => {
    const queues = [...dateMap.values()].map(q => q.slice());
    let progressed = true;
    while (acc.length < limit && progressed) {
      progressed = false;
      for (const q of queues) {
        if (q.length && acc.length < limit) { acc.push(q.shift()); progressed = true; }
      }
    }
  };
  const out = [];
  takeRoundRobin(reachByDate, perDirection, out);
  takeRoundRobin(otherByDate, perDirection, out);
  return out;
}

export function makeFunder(ctx) {
  const cache = new Map();
  return legs => {
    const key = legs.map(l => `${l.program}:${l.mileageCost}:${l.totalTaxes ?? ''}:${l.direct}`).join('|');
    if (!cache.has(key)) cache.set(key, evaluateTrip(legs, ctx));
    const t = cache.get(key);
    return t && { ...t, legs: legs.map((l, i) => ({ ...l, program: t.legs[i].program, programName: t.legs[i].programName, pointsPerTraveler: t.legs[i].pointsPerTraveler })) };
  };
}

// ---------- cash ----------
async function cachedCashFares(q, settings, status) {
  const out = { roundTrips: [], outbound: [], inbound: [] };
  if (!settings.travelpayoutsToken) { status.travelpayouts = 'not-configured'; return out; }
  if (q.cabin !== 'economy') { status.travelpayouts = 'economy-only'; return out; }
  const pairs = [...new Map(q.origins.flatMap(o => q.destinations.map(d => [metroCode(o), metroCode(d)])).map(p => [p.join('-'), p])).values()].slice(0, FINDER_LIMITS.routeCombos);
  const months = monthsBetween(q.earliest, q.latest);
  const jobs = [];
  for (const [o, d] of pairs) {
    for (const [i, m] of months.entries()) {
      if (q.tripType === 'round-trip') {
        for (const rm of months.slice(i)) jobs.push({ kind: 'roundTrips', origin: o, destination: d, departAt: m, returnAt: rm });
        jobs.push({ kind: 'inbound', origin: d, destination: o, departAt: m, returnAt: null });
      }
      jobs.push({ kind: 'outbound', origin: o, destination: d, departAt: m, returnAt: null });
    }
  }
  status.travelpayouts = 'fetched';
  await mapLimit(jobs, 6, async ({ kind, ...job }) => {
    try { out[kind].push(...(await routeFares({ token: settings.travelpayoutsToken, ...job, direct: q.nonstopOnly })).fares); }
    catch (e) { if (status.travelpayouts !== 'error') status.warnings.push(e.message); status.travelpayouts = 'error'; }
  });
  recordFares([...out.roundTrips, ...out.outbound, ...out.inbound]).catch(() => {});
  const lastOut = q.tripType === 'round-trip' ? shift(q.latest, -q.minNights) : q.latest;
  const nonstop = f => !q.nonstopOnly || (f.stops === 0 && (!f.returnDate || f.returnStops === 0));
  out.roundTrips = out.roundTrips.filter(f => f.returnDate && f.departDate >= q.earliest && f.departDate <= lastOut && f.returnDate <= q.latest && nonstop(f) &&
    daysBetween(f.departDate, f.returnDate) >= q.minNights && daysBetween(f.departDate, f.returnDate) <= q.maxNights);
  out.outbound = out.outbound.filter(f => !f.returnDate && f.departDate >= q.earliest && f.departDate <= lastOut && nonstop(f));
  out.inbound = out.inbound.filter(f => !f.returnDate && f.departDate >= shift(q.earliest, q.minNights) && f.departDate <= q.latest && nonstop(f));
  for (const k of Object.keys(out)) out[k].sort((a, b) => a.price - b.price);
  return out;
}

async function liveFare({ settings, status, budget, origins, destinations, departDate, returnDate, cabin, nonstopOnly }) {
  if (!budget.left) return null;
  budget.left -= 1;
  try {
    const g = await googleFlights({ apiKey: settings.serpApiKey, origins: origins.slice(0, FINDER_LIMITS.googleAirports), destinations: destinations.slice(0, FINDER_LIMITS.googleAirports), departDate, returnDate, cabin, nonstop: nonstopOnly, adults: 1 });
    status.google = g.calls === 0 && status.google !== 'fetched' ? 'recent-cache' : 'fetched';
    status.googleCalls += g.calls || 0;
    if (cabin === 'economy') recordFares(g.fares).catch(() => {});
    return g.fares[0] ? { ...g.fares[0], insights: g.insights, link: g.url } : null;
  } catch (e) { status.google = 'error'; status.warnings.push(e.message); return null; }
}

// ---------- options ----------
const placeLabel = code => describe(code).label;
export function awardLeg(l, dir) {
  const deep = (l.bookingLinks || []).find(x => x.primary) || (l.bookingLinks || [])[0];
  const f = l.flight || null;
  return { dir, pay: 'points', origin: l.origin, destination: l.destination, date: f?.depart?.date || l.date, program: l.program, programName: l.programName || programName(l.program),
    pointsPerTraveler: Math.round(l.mileageCost), taxesPerTraveler: l.totalTaxes ?? null, taxesEstimated: Boolean(l.taxesMissing), taxesCurrency: l.taxesCurrency || null, taxesConvertedFrom: l.taxesConvertedFrom || null, direct: l.direct ?? null, airlines: l.airlines || null,
    seats: l.remainingSeats ?? null, flightNumbers: f?.flightNumbers || [],
    departTime: f?.depart?.time || null, arriveTime: f?.arrive?.time || null, arriveDayOffset: f?.arriveDayOffset || 0,
    durationMin: f?.totalDurationMin ?? null, stops: f ? f.stops : (l.direct === true ? 0 : null), layovers: f?.layovers || [],
    aircraft: f?.product?.aircraft || null, seatProduct: f?.product?.type || null, seatScore: l.seatScore ?? f?.product?.score ?? null, mixedCabinPct: f?.mixedCabinPct ?? null,
    bookUrl: deep?.url || BOOKING_URLS[l.program] || null, source: l.dataSource || null };
}

function describeShortfall(legs, travelers, balances, transfers, today = todayISO()) {
  const held = {};
  for (const b of balances || []) {
    const id = programId(b.code) || programId(b.program);
    if (id) held[id] = (held[id] || 0) + Math.max(0, Number(b.balance) || 0);
  }
  const needs = {};
  for (const l of legs) needs[l.program] = (needs[l.program] || 0) + Math.round(l.mileageCost) * travelers;
  const programs = [];
  let totalShortfall = 0;
  let allReachable = true;
  for (const [prog, needed] of Object.entries(needs)) {
    const direct = held[prog] || 0;
    const edges = transfers.programs?.[prog]?.transfers || {};
    const partners = Object.keys(edges);
    let transferable = 0;
    const heldPartners = [];
    for (const [bank, edge] of Object.entries(edges)) {
      const bal = held[bank] || 0;
      if (!(bal > 0) || !Array.isArray(edge.ratio)) continue;
      heldPartners.push(bank);
      const plan = planTransfer(transfers, bank, prog, edge, Number.MAX_SAFE_INTEGER, bal, today);
      if (plan?.target) transferable += plan.target;
    }
    const shortfall = Math.max(0, needed - (direct + transferable));
    const reachable = direct > 0 || heldPartners.length > 0;
    if (!reachable) allReachable = false;
    totalShortfall += shortfall;
    programs.push({ program: prog, programName: programName(prog), needed, held: direct, transferable, shortfall, reachable, transferPartners: partners.map(id => transfers.banks?.[id]?.name || programName(id)) });
  }
  return { programs, shortfallPoints: totalShortfall, reachable: allReachable };
}

function unfundedOption(legs, q, balances, transfers, cashTotal) {
  const [o, b] = legs;
  const points = legs.reduce((s, l) => s + Math.round(l.mileageCost), 0) * q.travelers;
  const taxesUsd = round2(legs.reduce((s, l) => s + (Number(l.totalTaxes) || 0), 0) * q.travelers);
  const gap = describeShortfall(legs, q.travelers, balances, transfers);
  const cpp = cashTotal != null && points > 0 ? round2(((cashTotal - taxesUsd) / points) * 100) : null;
  return {
    id: `unfunded:${legs.map(l => l.id).join('|')}`, type: 'unfunded', affordable: false,
    depart: o.date, return: b?.date || null,
    legs: [awardLeg(o, 'Outbound'), ...(b ? [awardLeg(b, 'Return')] : [])],
    points, taxesUsd, cashUsd: 0, outOfPocketUsd: taxesUsd, cpp,
    taxesEstimated: legs.some(l => l.taxesMissing),
    shortfallPoints: gap.shortfallPoints, reachable: gap.reachable, programs: gap.programs
  };
}
function cashLeg(f, dir, cabin) {
  return { dir, pay: 'cash', origin: f.origin, destination: f.destination, date: f.departDate, returnDate: f.returnDate || null, pricePerTraveler: f.price, airlines: f.airlines || f.airline || null, direct: f.stops == null ? null : f.stops === 0,
    live: f.source === 'google', source: f.source, bookUrl: f.source === 'google' ? (f.link || null) : googleFlightsUrl({ origins: [f.origin], destinations: [f.destination], departDate: f.departDate, returnDate: f.returnDate, cabin }) };
}
export function planSteps(trip, transfers) {
  const name = id => transfers.banks?.[id]?.name || programName(id);
  return trip.sources.map(s => ({ from: s.from, fromName: name(s.from), fromPoints: s.fromPoints, to: s.targetProgram, toName: programName(s.targetProgram), toPoints: s.targetPoints, direct: Boolean(s.direct), days: s.days || 0, bonusPct: s.bonusPct ? Math.round(s.bonusPct * 100) : 0 }));
}
function pointsOption(trip, q, transfers, cashTotal) {
  const [o, b] = trip.legs;
  const cpp = cashTotal != null && trip.totalSourcePoints > 0 ? round2(((cashTotal - trip.taxesUsd) / trip.totalSourcePoints) * 100) : null;
  return { id: `points:${trip.legs.map(l => l.id).join('|')}`, type: 'points', depart: o.date, return: b?.date || null,
    legs: [awardLeg(o, 'Outbound'), ...(b ? [awardLeg(b, 'Return')] : [])],
    points: trip.totalSourcePoints, plan: planSteps(trip, transfers), taxesUsd: round2(trip.taxesUsd), cashUsd: 0, outOfPocketUsd: round2(trip.taxesUsd),
    pointsValueUsd: round2(trip.pointsCostUsd), effectiveCostUsd: round2(trip.effectiveCostUsd), cpp, taxesEstimated: trip.legs.some(l => l.taxesMissing), warnings: (trip.warnings || []).filter(w => !/search limits/.test(w)) };
}
function mixedOption(trip, fare, pointsDir, q, transfers) {
  const award = trip.legs[0];
  const cashUsd = fare.price * q.travelers;
  const legs = pointsDir === 'Outbound' ? [awardLeg(award, 'Outbound'), cashLeg(fare, 'Return', q.cabin)] : [cashLeg(fare, 'Outbound', q.cabin), awardLeg(award, 'Return')];
  return { id: `mixed:${pointsDir}:${award.id}:${fare.departDate}:${fare.price}`, type: 'mixed', depart: legs[0].date, return: legs[1].date, legs,
    points: trip.totalSourcePoints, plan: planSteps(trip, transfers), taxesUsd: round2(trip.taxesUsd), cashUsd: round2(cashUsd), outOfPocketUsd: round2(trip.taxesUsd + cashUsd),
    pointsValueUsd: round2(trip.pointsCostUsd), effectiveCostUsd: round2(trip.effectiveCostUsd + cashUsd), cpp: null, taxesEstimated: Boolean(award.taxesMissing), warnings: (trip.warnings || []).filter(w => !/search limits/.test(w)) };
}
function cashOption(fare, q) {
  const total = fare.price * q.travelers;
  return { id: `cash:${fare.source}:${fare.origin}-${fare.destination}:${fare.departDate}:${fare.returnDate || ''}:${fare.price}`, type: 'cash', depart: fare.departDate, return: fare.returnDate || null,
    legs: [cashLeg(fare, q.tripType === 'one-way' ? 'Outbound' : 'Round trip', q.cabin)], points: 0, plan: [], taxesUsd: 0, cashUsd: round2(total), outOfPocketUsd: round2(total),
    pointsValueUsd: 0, effectiveCostUsd: round2(total), cpp: null, insights: fare.insights || null, estimated: q.travelers > 1,
    warnings: [...(fare.source === 'travelpayouts' ? ['Fare seen by other travelers in the last two days; confirm the live price before booking.'] : []), ...(q.travelers > 1 ? [`One-adult price × ${q.travelers}; group availability not checked.`] : [])] };
}

const fmtInt = n => Math.round(n).toLocaleString('en-US');
const usd = n => `$${fmtInt(n)}`;

function summarize(options, q, { hasAwardSpace, unfundedPair }) {
  const best = options[0] || null;
  const cash = options.find(o => o.type === 'cash') || null;
  const pointsBased = options.find(o => ['points', 'mixed', 'positioned'].includes(o.type)) || null;
  if (!best) return { headline: 'Nothing bookable was found in this window yet.', detail: hasAwardSpace ? 'Award seats exist, but your points and their transfer partners cannot cover them, and no cash fare was found.' : 'No award seats and no cash fares came back. A watch will keep checking every day.' };
  if (best.type === 'points') {
    const saved = cash ? cash.effectiveCostUsd - best.effectiveCostUsd : null;
    return { headline: `Use points: ${fmtInt(best.points)} points + ${usd(best.outOfPocketUsd)} in fees.`,
      detail: saved != null && saved > 0 ? `That beats the ${usd(cash.effectiveCostUsd)} cash fare by about ${usd(saved)} at your point values${best.cpp ? ` (${best.cpp.toFixed(1)}¢ per point)` : ''}.` : 'This is the lowest-cost way to take this trip with what you hold.' };
  }
  if (best.type === 'buy') return { headline: `Buy miles and book the award: ${usd(best.outOfPocketUsd)} all-in.`, detail: `Your points cannot cover this award, but buying ${fmtInt(best.pointsBought)} miles at your saved offer${cash ? ` beats the ${usd(cash.effectiveCostUsd)} cash fare` : ' makes it bookable'}.` };
  if (best.type === 'positioned') return { headline: `Start from ${best.gatewayLabel}: ${fmtInt(best.points)} points + ${usd(best.outOfPocketUsd)}.`, detail: `Award space from your home airport is ${pointsBased && pointsBased.type !== 'positioned' ? 'more expensive' : 'not available'}. A cheap cash flight to ${best.gateway} opens a better award; the total includes that flight.` };
  if (best.type === 'mixed') {
    const p = best.legs.find(l => l.pay === 'points');
    return { headline: `Mix points and cash: ${fmtInt(best.points)} points + ${usd(best.outOfPocketUsd)}.`, detail: `Award space is only worth taking on the ${p.dir.toLowerCase()} leg; paying cash for the other direction costs less overall than the alternatives.` };
  }
  return { headline: `Pay cash: ${usd(best.effectiveCostUsd)}${q.travelers > 1 ? ' total' : ''}.`,
    detail: pointsBased ? `The best points option (${fmtInt(pointsBased.points)} points + ${usd(pointsBased.outOfPocketUsd)}) works out to about ${usd(pointsBased.effectiveCostUsd)} at your point values, more than this fare. Save the points for a better redemption.`
      : hasAwardSpace ? `Award seats exist but your points cannot cover them${unfundedPair ? ` (cheapest needs ${fmtInt(unfundedPair.points)} ${unfundedPair.programs})` : ''}.`
        : 'No award seats are open in this window right now.' };
}

function insightsFor({ options, bonuses, seenPrograms, q, hasAwardSpace }) {
  const out = [];
  const pts = options.find(o => !o.variant && ['points', 'mixed', 'positioned'].includes(o.type));
  for (const b of bonuses.filter(x => seenPrograms.has(x.to)).slice(0, 2)) out.push({ kind: 'bonus', text: `${b.bonusPct}% transfer bonus from ${b.fromName} to ${b.toName}${b.ends ? ` through ${b.ends}` : ''}. Totals here already include it.` });
  const lf = options.find(o => o.variant === 'lowfee');
  if (lf) out.push({ kind: 'fees', text: `Booking through ${[...new Set(lf.legs.map(l => l.programName))].join(' + ')} cuts fees by about ${usd(lf.feesSavedUsd)} for ${fmtInt(lf.points)} points.` });
  if (pts) {
    const worst = pts.legs.filter(l => l.pay === 'points').reduce((m, l) => Math.max(m, l.taxesPerTraveler || 0), 0);
    if (worst >= 300) out.push({ kind: 'fees', text: `This award carries about ${usd(worst)} per person in carrier surcharges on one leg. A different program or departure city can cut that.` });
    const seats = pts.legs.map(l => l.seats).filter(n => n != null);
    if (seats.length && Math.min(...seats) <= 2) out.push({ kind: 'seats', text: `Only ${Math.min(...seats)} award seat${Math.min(...seats) === 1 ? '' : 's'} left at this price. Confirm on the program's site before you transfer.` });
    const slow = pts.plan.find(s => !s.direct && s.days >= 2);
    if (slow) out.push({ kind: 'transfer', text: `${slow.fromName} to ${slow.toName} takes about ${slow.days} days. Ask the program to hold the award, or pick an instant transfer.` });
    if (pts.cpp != null) out.push({ kind: 'value', text: pts.cpp >= 2 ? `Strong value: ${pts.cpp.toFixed(1)}¢ per point against the cash fare.` : pts.cpp < 1 ? `Weak value: ${pts.cpp.toFixed(1)}¢ per point. Cash is usually the better choice below 1¢.` : `Fair value: ${pts.cpp.toFixed(1)}¢ per point against the cash fare.` });
  } else if (!hasAwardSpace && ['business', 'first'].includes(q.cabin)) {
    out.push({ kind: 'timing', text: 'Premium award seats often appear in the last two weeks before departure and when schedules open about 11 months out. A watch catches both.' });
  }
  const cash = options.find(o => o.type === 'cash');
  if (cash?.insights?.level) out.push({ kind: 'price', text: `Google rates this cash fare as ${cash.insights.level} for the route${cash.insights.typicalRange ? ` (typical ${usd(cash.insights.typicalRange[0])} to ${usd(cash.insights.typicalRange[1])})` : ''}.` });
  return out;
}

/**
 * Find the best way to pay for a trip inside a date window.
 * input: { origins?, destination, earliest, latest, tripType, nights, nightsFlex, cabin, travelers, nonstopOnly, maxCashUsd? }
 * allowGoogle: permit live Google Flights lookups (at most two per call, and none near the monthly quota).
 */
// Gateways with far more long-haul award seats than most home airports.
export const GATEWAYS = Object.freeze(['JFK', 'EWR', 'BOS', 'IAD', 'ORD', 'ATL', 'MIA', 'DFW', 'IAH', 'LAX', 'SFO', 'SEA', 'YYZ', 'YUL', 'YVR']);
const ASSUMED_POSITIONING_USD = 300;

/**
 * Positioning: fly to a bigger gateway on a cheap cash ticket and start the award there.
 * Two award queries cover every gateway; the best one is priced with a recently seen cash fare.
 */
async function positionedOption(q, settings, status, reach) {
  const homeCities = new Set(q.origins.map(cityCodeOf)), destCities = new Set(q.destinations.map(cityCodeOf));
  if (!q.origins.some(o => ['US', 'CA'].includes(describe(o).countryCode))) return null;
  if (q.destinations.every(d => ['US', 'CA'].includes(describe(d).countryCode))) return null; // short trips do not need a gateway
  const gateways = GATEWAYS.filter(g => !homeCities.has(cityCodeOf(g)) && !destCities.has(cityCodeOf(g)));
  const rt = q.tripType === 'round-trip';
  const side = { api: 'skipped', warnings: [] };
  const sources = q.programs?.length ? q.programs : (reach?.size ? [...reach.keys()] : []);
  const carriers = (q.airlines || []).filter(a => /^[A-Z0-9]{2}$/.test(a));
  await Promise.all([
    refreshFromApi({ origins: gateways, destinations: q.destinations, start: q.earliest, end: rt ? shift(q.latest, -q.minNights) : q.latest, cabin: q.cabin, directOnly: q.nonstopOnly, sources, carriers }, settings, side, { bypassCache: q.bypassCache }),
    rt ? refreshFromApi({ origins: q.destinations, destinations: gateways, start: shift(q.earliest, q.minNights), end: q.latest, cabin: q.cabin, directOnly: q.nonstopOnly, sources, carriers }, settings, side, { bypassCache: q.bypassCache }) : null
  ]);
  status.calls = (status.calls || 0) + (side.calls || 0);
  const base = { destination: q.destinations.join(','), earliest: q.earliest, latest: q.latest, tripType: q.tripType, ...(rt ? { nights: q.nights, nightsFlex: q.nightsFlex } : {}), cabin: q.cabin, travelers: q.travelers, nonstopOnly: q.nonstopOnly, ...(q.programs?.length ? { programs: q.programs } : {}), ...(q.airlines?.length ? { airlines: q.airlines } : {}) };
  const found = (await mapLimit(gateways, 6, async g => {
    try { const r = await findTrip({ ...base, origins: g }, { allowApi: false, allowGoogle: false, cash: false, positioning: false }); const o = r.options.find(x => x.type === 'points' && !x.variant); return o && { gateway: g, option: o }; }
    catch { return null; }
  })).filter(Boolean).sort((a, b) => a.option.effectiveCostUsd - b.option.effectiveCostUsd).slice(0, 3);
  if (!found.length) return null;
  // Price the hop to each leading gateway from cached fares (free); assume a typical fare when none is cached.
  const home = q.origins[0];
  await mapLimit(found, 3, async x => {
    x.fare = null;
    if (!settings.travelpayoutsToken) return;
    try {
      const month = x.option.depart.slice(0, 7);
      const r = await routeFares({ token: settings.travelpayoutsToken, origin: metroCode(home), destination: metroCode(x.gateway), departAt: month, returnAt: rt ? x.option.return.slice(0, 7) : null });
      x.fare = r.fares.sort((a, b) => a.price - b.price)[0]?.price ?? null;
    } catch { /* fall back to the assumed fare */ }
  });
  const total = x => x.option.effectiveCostUsd + (x.fare ?? ASSUMED_POSITIONING_USD) * q.travelers;
  const best = found.sort((a, b) => total(a) - total(b))[0];
  const o = best.option, per = best.fare ?? ASSUMED_POSITIONING_USD, cashUsd = round2(per * q.travelers);
  const out = shift(o.depart, -1), back = o.return ? shift(o.return, 1) : null;
  return { ...o, id: `positioned:${best.gateway}:${o.id}`, type: 'positioned', gateway: best.gateway, gatewayLabel: placeLabel(best.gateway),
    legs: [{ dir: 'Positioning', pay: 'cash', origin: home, destination: best.gateway, date: out, returnDate: back, pricePerTraveler: per, estimate: true, assumed: best.fare == null, airlines: null, direct: null, live: false, source: best.fare == null ? 'assumed' : 'travelpayouts',
      bookUrl: googleFlightsUrl({ origins: [home], destinations: [best.gateway], departDate: out, returnDate: back, cabin: 'economy' }) }, ...o.legs],
    cashUsd, outOfPocketUsd: round2(o.outOfPocketUsd + cashUsd), effectiveCostUsd: round2(o.effectiveCostUsd + cashUsd), cpp: null,
    warnings: [...o.warnings, `Separate tickets: if the flight to ${best.gateway} is late, the airline will not protect your award. Arrive the day before or leave a long buffer.`,
      ...(best.fare == null ? [`No recent fare found to ${best.gateway}; ${usd(ASSUMED_POSITIONING_USD)} per person round trip is assumed. Check the real price.`] : ['Positioning fare is the cheapest recently seen that month, not for exact dates.'])] };
}

export async function findTrip(input, { allowApi = true, allowGoogle = true, cash = true, positioning = true } = {}) {
  const started = Date.now();
  const [settings, user, usage] = await Promise.all([getSettings(), loadUser(), apiUsage()]);
  const q = normalizeFinderQuery(input, { homeAirports: settings.homeAirports });
  const rt = q.tripType === 'round-trip';
  const transfers = transferData();
  const status = { api: 'skipped', warnings: [], travelpayouts: 'skipped', google: 'skipped', googleCalls: 0 };
  const apiCarriers = q.airlines.filter(a => /^[A-Z0-9]{2}$/.test(a));
  const outQ = { origins: q.origins, destinations: q.destinations, start: q.earliest, end: rt ? shift(q.latest, -q.minNights) : q.latest, cabin: q.cabin, directOnly: q.nonstopOnly, sources: q.programs, carriers: apiCarriers };
  const backQ = rt ? { origins: q.destinations, destinations: q.origins, start: shift(q.earliest, q.minNights), end: q.latest, cabin: q.cabin, directOnly: q.nonstopOnly, sources: q.programs, carriers: apiCarriers } : null;

  const [cached, history] = await Promise.all([
    cash ? cachedCashFares(q, settings, status) : { roundTrips: [], outbound: [], inbound: [] },
    loadHistory(),
    allowApi ? refreshFromApi(outQ, settings, status, { bypassCache: q.bypassCache }) : null,
    allowApi && backQ ? refreshFromApi(backQ, settings, status, { bypassCache: q.bypassCache }) : null
  ]);
  if (!settings.seatsAeroApiKey) status.api = 'not-configured';

  const usable = r => (!q.nonstopOnly || r.direct === true || r.flights?.length) &&
    (r.remainingSeats == null || r.remainingSeats >= q.travelers) &&
    (!q.programs.length || q.programs.includes(r.program));
  const [outRaw, backRaw] = await Promise.all([queryFlights(outQ), backQ ? queryFlights(backQ) : []]);
  const reach = reachablePrograms(user.balances, transfers);
  const expand = (rows, leg) => flightOptions(bestPerFlight(rows.filter(usable)), leg, { travelers: q.travelers, directOnly: q.nonstopOnly, history })
    .filter(o => matchesAirlines(o, q.airlines));
  const outExpanded = expand(outRaw, 'Outbound'), backExpanded = rt ? expand(backRaw, 'Return') : [];
  const outOpts = trimOptions(outExpanded, { reachable: reach });
  const backOpts = rt ? trimOptions(backExpanded, { reachable: reach }) : [];
  const outAll = trimOptions(outExpanded), backAll = rt ? trimOptions(backExpanded) : [];
  const seenPrograms = new Set([...outAll, ...backAll].map(o => o.program));

  const prefs = { ...DEFAULT_PREFS, ...(user.preferences || {}) };
  const ctx = { travelers: q.travelers, origins: q.origins, destinations: q.destinations, balances: user.balances, transfers, prefs };
  const fund = makeFunder(ctx);
  const value = id => (transfers.valuations?.cents?.[id] ?? prefs.defaultCpp) / 100;
  const rough = l => l.mileageCost * value(l.program) + (l.totalTaxes || 0);
  const byCost = (a, b) => a.effectiveCostUsd - b.effectiveCostUsd;

  const fundedOut = outOpts.map(o => fund([o])).filter(Boolean).sort(byCost);
  const fundedBack = backOpts.map(o => fund([o])).filter(Boolean).sort(byCost);

  // All-points trips (pair individually fundable legs first so unreachable legs never evict valid trips).
  let pointsTrips = [], unfundedPair = null, unfundedLegs = null, unfundedCandidates = [];
  if (rt) {
    const fundableOutLegs = fundedOut.map(t => t.legs[0]);
    const fundableBackLegs = fundedBack.map(t => t.legs[0]);
    const pairs = [];
    for (const o of fundableOutLegs) for (const b of fundableBackLegs) {
      const n = daysBetween(o.date, b.date);
      if (n < q.minNights || n > q.maxNights || !validateFlightPair([o, b], ctx).valid) continue;
      pairs.push({ legs: [o, b], rough: rough(o) + rough(b) });
    }
    pairs.sort((a, b) => a.rough - b.rough);
    pointsTrips = pairs.slice(0, FINDER_LIMITS.maxPairs).map(p => fund(p.legs)).filter(Boolean).sort(byCost);

    const fundedKeys = new Set(pointsTrips.map(t => t.legs.map(l => l.id).join('|')));
    const allPairs = [];
    for (const o of outAll) for (const b of backAll) {
      const n = daysBetween(o.date, b.date);
      if (n < q.minNights || n > q.maxNights || !validateFlightPair([o, b], ctx).valid) continue;
      const key = `${o.id}|${b.id}`;
      if (fundedKeys.has(key)) continue;
      allPairs.push({ legs: [o, b], rough: rough(o) + rough(b) });
    }
    allPairs.sort((a, b) => a.rough - b.rough);
    for (const p of allPairs) {
      if (unfundedCandidates.length >= 10) break;
      if (!fund(p.legs)) unfundedCandidates.push(p.legs);
    }
    if (!pointsTrips.length && unfundedCandidates[0]) {
      unfundedLegs = unfundedCandidates[0];
      unfundedPair = { points: (unfundedLegs[0].mileageCost + unfundedLegs[1].mileageCost) * q.travelers, programs: [...new Set(unfundedLegs.map(l => l.programName))].join(' + ') };
    }
  } else {
    pointsTrips = fundedOut;
    const fundedIds = new Set(fundedOut.map(t => t.legs[0].id));
    unfundedCandidates = outAll.filter(o => !fundedIds.has(o.id)).sort((a, b) => rough(a) - rough(b)).slice(0, 10).map(o => [o]);
    if (!fundedOut.length && unfundedCandidates[0]) {
      unfundedLegs = unfundedCandidates[0];
      unfundedPair = { points: unfundedLegs[0].mileageCost * q.travelers, programs: unfundedLegs[0].programName };
    }
  }

  // Cash: cached fares first; one live Google price when nothing is cached or the cabin is premium.
  const budget = { left: cash && allowGoogle && settings.serpApiKey && usage.serpCalls < FINDER_LIMITS.serpMonthlyReserve ? 2 : 0 };
  if (cash && allowGoogle && settings.serpApiKey && !budget.left) status.warnings.push('Live Google Flights checks are paused to protect this month\'s SerpApi quota.');
  let cashFare = (rt ? cached.roundTrips : cached.outbound)[0] || null;
  if (!cashFare) {
    const anchor = pointsTrips[0]?.legs[0].date || fundedOut[0]?.legs[0].date || shift(q.earliest, Math.max(0, Math.floor((daysBetween(q.earliest, q.latest) - q.nights) / 2)));
    const back = rt ? (pointsTrips[0]?.legs[1]?.date || (shift(anchor, q.nights) <= q.latest ? shift(anchor, q.nights) : q.latest)) : null;
    cashFare = await liveFare({ settings, status, budget, origins: q.origins, destinations: q.destinations, departDate: anchor, returnDate: back, cabin: q.cabin, nonstopOnly: q.nonstopOnly });
  }

  // Points one way + cash the other.
  const mixed = [];
  if (rt) {
    const inWindow = (out, back) => { const n = daysBetween(out, back); return n >= q.minNights && n <= q.maxNights; };
    const combine = (funded, fares, pointsDir) => {
      let bestMix = null;
      for (const t of funded.slice(0, 30)) for (const f of fares.slice(0, 40)) {
        const ok = pointsDir === 'Outbound' ? inWindow(t.legs[0].date, f.departDate) : inWindow(f.departDate, t.legs[0].date);
        if (!ok) continue;
        const m = mixedOption(t, f, pointsDir, q, transfers);
        if (!bestMix || m.effectiveCostUsd < bestMix.effectiveCostUsd) bestMix = m;
      }
      return bestMix;
    };
    let viaOut = combine(fundedOut, cached.inbound, 'Outbound'), viaBack = combine(fundedBack, cached.outbound, 'Return');
    // Award space in one direction only and no cached one-way fare: price the missing direction live.
    if (!pointsTrips.length && !viaOut && !viaBack && (fundedOut.length || fundedBack.length)) {
      const t = fundedOut[0] || fundedBack[0];
      const outDir = Boolean(fundedOut.length);
      const date = outDir ? (shift(t.legs[0].date, q.nights) <= q.latest ? shift(t.legs[0].date, q.nights) : q.latest) : (shift(t.legs[0].date, -q.nights) >= q.earliest ? shift(t.legs[0].date, -q.nights) : q.earliest);
      const f = await liveFare({ settings, status, budget, origins: outDir ? q.destinations : q.origins, destinations: outDir ? q.origins : q.destinations, departDate: date, returnDate: null, cabin: q.cabin, nonstopOnly: q.nonstopOnly });
      if (f) { if (outDir) viaOut = mixedOption(t, f, 'Outbound', q, transfers); else viaBack = mixedOption(t, f, 'Return', q, transfers); }
    }
    for (const m of [viaOut, viaBack]) if (m) mixed.push(m);
  }

  const cashTotal = cashFare ? cashFare.price * q.travelers : null;
  const pointsOptions = pointsTrips.slice(0, 40).map(t => enrichOption(pointsOption(t, q, transfers, cashTotal), cashTotal, transfers));
  const unfundedAwards = unfundedCandidates.map(legs => enrichOption(unfundedOption(legs, q, user.balances, transfers, cashTotal), cashTotal, transfers));
  // Award seats exist but the wallet falls short: price buying the missing miles at a saved offer.
  let buy = null;
  if (unfundedLegs && settings.buyPointsOffers?.length) {
    try {
      const quote = quotePointPurchases({ legs: unfundedLegs.map(l => ({ program: l.program, mileageCost: l.mileageCost, totalTaxes: l.totalTaxes ?? 0 })), travelers: q.travelers }, { balances: user.balances, offers: settings.buyPointsOffers });
      if (quote.purchaseCostUsd != null && quote.totalPointsToBuy > 0) {
        const total = round2(quote.purchaseCostUsd + quote.taxesUsd);
        buy = enrichOption({ id: `buy:${unfundedLegs.map(l => l.id).join('|')}`, type: 'buy', depart: unfundedLegs[0].date, return: unfundedLegs[1]?.date || null,
          legs: unfundedLegs.map((l, i) => awardLeg(l, i ? 'Return' : 'Outbound')), points: 0, pointsBought: quote.totalPointsToBuy,
          plan: quote.byProgram.filter(p => p.pointsToBuy).map(p => ({ buy: true, toName: p.programName, toPoints: p.pointsToBuy, priceCents: p.pricePerPointCents, costUsd: p.purchaseCostUsd, url: p.offerUrl })),
          taxesUsd: quote.taxesUsd, cashUsd: total, outOfPocketUsd: total, pointsValueUsd: 0, effectiveCostUsd: total, cpp: null,
          warnings: ['Uses the buy-points offer you saved under My Points. Confirm the offer and the award seat before buying; purchases are not refundable.'] }, cashTotal, transfers);
      }
    } catch { /* an offer that cannot price this award is simply not shown */ }
  }
  // Surcharge dodge: the same trip through a program that charges far less in fees.
  let lowFee = null;
  if (pointsTrips.length > 1) {
    const top = pointsTrips[0];
    const t = pointsTrips.find(x => x.taxesUsd <= top.taxesUsd - 100 * q.travelers && x.effectiveCostUsd <= top.effectiveCostUsd * 1.25);
    if (t) lowFee = enrichOption({ ...pointsOption(t, q, transfers, cashTotal), variant: 'lowfee', feesSavedUsd: round2(top.taxesUsd - t.taxesUsd) }, cashTotal, transfers);
  }
  // Positioning: only worth showing when it clearly beats starting from home.
  // It costs two more award queries, so it runs only when home has no award or the cabin is premium.
  const tryGateways = positioning && allowApi && settings.seatsAeroApiKey && (!pointsTrips.length || ['business', 'first'].includes(q.cabin));
  let positioned = tryGateways ? await positionedOption(q, settings, status, reach).catch(() => null) : null;
  if (positioned && pointsOptions[0] && positioned.effectiveCostUsd > pointsOptions[0].effectiveCostUsd - 50 * q.travelers) positioned = null;
  if (positioned) positioned = enrichOption(positioned, cashTotal, transfers);
  const mixedEnriched = mixed.sort(byCost).slice(0, 1).map(m => enrichOption(m, cashTotal, transfers));
  const cashOpt = cashFare ? enrichOption(cashOption(cashFare, q), cashTotal, transfers) : null;
  const options = [pointsOptions[0], lowFee, positioned, ...mixedEnriched, buy, cashOpt].filter(Boolean).sort(byCost);
  // Ranked scannable award deals (deduped up to 30 funded options, preserving lowFee/positioned/mixed/buy tags).
  const dealMap = new Map();
  for (const o of pointsOptions.slice(0, 30)) dealMap.set(o.id, o);
  for (const extra of [lowFee, positioned, ...mixedEnriched, buy]) if (extra) dealMap.set(extra.id, extra);
  const deals = [...dealMap.values()].sort(byCost).slice(0, 30);
  // Other dates or programs worth a look: the next-best all-points trips on a different day.
  const alternatives = [];
  for (const o of pointsOptions.slice(1)) {
    if (alternatives.length >= 4) break;
    if (o.depart === pointsOptions[0].depart && o.return === pointsOptions[0].return) continue;
    if (alternatives.some(a => a.depart === o.depart && a.return === o.return)) continue;
    alternatives.push(o);
  }

  const hasAwardSpace = outAll.length > 0 || backAll.length > 0;
  const cashPerPerson = cashFare?.price ?? null;
  const cashBenchmark = cashOpt ? {
    totalUsd: cashOpt.effectiveCostUsd,
    perPersonUsd: round2(cashPerPerson),
    depart: cashOpt.depart,
    return: cashOpt.return,
    source: cashFare.source,
    insights: cashOpt.insights || null,
    bookUrl: cashOpt.legs[0]?.bookUrl || null
  } : null;
  // A points option is "good" when it is not clearly worse than simply paying cash.
  const cashEff = cashOpt?.effectiveCostUsd ?? null;
  const markGood = o => {
    o.good = o.type === 'buy' ? cashEff == null || o.effectiveCostUsd <= cashEff * 0.85 : o.type === 'cash' ? (q.maxCashUsd != null ? cashPerPerson <= q.maxCashUsd : cashFare?.insights?.level === 'low') : cashEff == null || o.effectiveCostUsd <= cashEff * 1.1;
  };
  for (const o of options) markGood(o);
  for (const d of deals) markGood(d);
  const hasPointsWay = options.some(o => o.type !== 'cash' && o.good);
  // Cheapest fundable one-way award per day, for the date strip; plus all-awards calendar regardless of wallet.
  const perDay = list => { const m = new Map(); for (const t of list) { const l = t.legs[0]; const cur = m.get(l.date); if (!cur || t.totalSourcePoints < cur.points) m.set(l.date, { date: l.date, points: t.totalSourcePoints, feesUsd: round2(t.taxesUsd), program: l.programName }); } return [...m.values()].sort((a, b) => a.date.localeCompare(b.date)); };
  const perDayRaw = list => { const m = new Map(); for (const l of list) { const pts = Math.round(l.mileageCost) * q.travelers; const cur = m.get(l.date); if (!cur || pts < cur.points) m.set(l.date, { date: l.date, points: pts, feesUsd: l.totalTaxes != null ? round2(l.totalTaxes * q.travelers) : null, program: l.programName, reachable: reach.has(l.program) }); } return [...m.values()].sort((a, b) => a.date.localeCompare(b.date)); };
  const outMatrix = buildMatrix(outAll, fundedOut, reach, q.travelers, transfers);
  const matrix = { ...outMatrix, return: rt ? buildMatrix(backAll, fundedBack, reach, q.travelers, transfers) : null };
  const goalMet = hasPointsWay || (q.maxCashUsd != null ? cashPerPerson != null && cashPerPerson <= q.maxCashUsd : cashFare?.insights?.level === 'low');
  const advice = adviceFor({ origins: q.origins, destinations: q.destinations, cabin: q.cabin, balances: user.balances, transfers, seenPrograms: [...seenPrograms] });
  const allAwards = q.includeUnfunded
    ? [...pointsOptions.map(o => ({ ...o, affordable: true, shortfallPoints: 0 })), ...unfundedAwards]
    : undefined;
  return {
    query: { origins: q.origins, destinations: q.destinations, originsText: q.originsText, destinationText: q.destinationText, destinationLabel: q.destinations.length === 1 ? placeLabel(q.destinations[0]) : q.destinationText,
      tripType: q.tripType, travelers: q.travelers, cabin: q.cabin, earliest: q.earliest, latest: q.latest, nights: q.nights, nightsFlex: q.nightsFlex, nonstopOnly: q.nonstopOnly, maxCashUsd: q.maxCashUsd, programs: q.programs, airlines: q.airlines, includeUnfunded: q.includeUnfunded },
    summary: summarize(options, q, { hasAwardSpace, unfundedPair }),
    best: options[0] || null,
    cashBenchmark,
    options,
    deals,
    alternatives,
    unfundedAwards,
    ...(allAwards ? { allAwards } : {}),
    calendar: { outbound: perDay(fundedOut), return: perDay(fundedBack), allOutbound: perDayRaw(outAll), allReturn: perDayRaw(backAll) },
    matrix,
    insights: insightsFor({ options, bonuses: activeBonuses(user.balances, transfers), seenPrograms, q, hasAwardSpace }),
    advice,
    goalMet,
    watch: { suggested: !goalMet, targetCashUsd: q.maxCashUsd ?? (cashPerPerson != null ? Math.floor(cashPerPerson * 0.85) : null) },
    counts: { outbound: outAll.length, return: backAll.length, fundableOutbound: fundedOut.length, fundableReturn: fundedBack.length, cashFares: cached.roundTrips.length + cached.outbound.length + cached.inbound.length },
    walletEmpty: !(user.balances || []).some(b => Number(b.balance) > 0),
    dataStatus: status,
    tookMs: Date.now() - started
  };
}
