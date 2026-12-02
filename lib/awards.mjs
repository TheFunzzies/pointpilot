// Local award inventory: rows fetched from seats.aero plus awards the user entered manually.
// Award space disappears quickly, so every row carries capturedAt and is aged out.
import { dataFile } from './paths.mjs';
import { readJsonShared, updateJson } from './store.mjs';
import { programId, normalizeCabin } from './programs.mjs';
import { todayISO } from './transfers.mjs';

const FILE = () => dataFile('award-cache.json');
const HOUR = 3600 * 1000;
export const AGE_LIMITS = { apiHours: 24, manualHours: 24 * 14 };

const num = (v, d = null) => (v === null || v === undefined || v === '' ? d : Number.isFinite(Number(v)) ? Number(v) : d);

export function normalizeFlightAward(r) {
  const program = programId(r.program) || programId(r.source) || String(r.program || r.source || '').toLowerCase();
  const row = {
    product: 'flight',
    dataSource: r.dataSource || 'manual',
    program,
    origin: String(r.origin || '').trim().toUpperCase(),
    destination: String(r.destination || '').trim().toUpperCase(),
    date: String(r.date || '').slice(0, 10),
    cabin: normalizeCabin(r.cabin) || 'business',
    mileageCost: Math.round(num(r.mileageCost, 0)),   // per traveler
    totalTaxes: num(r.totalTaxes),                    // USD per traveler
    cashValue: num(r.cashValue) || null,              // USD per traveler
    remainingSeats: num(r.remainingSeats) || null,    // null = unknown
    direct: typeof r.direct === 'boolean' ? r.direct : null,
    airlines: r.airlines || null,
    flightNumbers: r.flightNumbers || null,
    capturedAt: r.capturedAt || new Date().toISOString(),
    sourceUpdatedAt: r.sourceUpdatedAt || null,
    sourceUrl: r.sourceUrl || null,
    availabilityId: r.availabilityId || null,         // seats.aero ID, used to fetch flight details
    observedAt: r.observedAt || null,
    evidenceMethod: r.evidenceMethod || null,
    taxesCurrency: r.taxesCurrency || null,
    taxesConvertedFrom: r.taxesConvertedFrom || null,
    taxesMissing: r.taxesMissing ?? r.totalTaxes == null,
    taxesEstimate: r.taxesEstimate || null,
    flights: Array.isArray(r.flights) ? r.flights : [] // individual flights (seats.aero include_trips)
  };
  row.id = r.id || `${row.dataSource}:${row.program}:${row.origin}-${row.destination}:${row.date}:${row.cabin}` +
    (row.availabilityId ? `:${row.availabilityId}` : `:${row.mileageCost}:${row.direct}:${row.flightNumbers || ''}`);
  return row;
}

export function normalizeHotelAward(r) {
  const row = {
    product: 'hotel',
    dataSource: r.dataSource || 'manual',
    program: programId(r.program) || programId(r.provider) || String(r.program || '').toLowerCase(),
    hotelId: r.hotelId || null,
    name: String(r.name || '').trim(),
    brand: r.brand || null,
    category: r.category || null,
    location: String(r.location || '').trim(),
    hotelCity: r.city ? String(r.city).trim() : null,
    latitude: Number.isFinite(Number(r.latitude)) && r.latitude !== null ? Number(r.latitude) : null,
    longitude: Number.isFinite(Number(r.longitude)) && r.longitude !== null ? Number(r.longitude) : null,
    searchLocation: r.searchLocation ? String(r.searchLocation).toLowerCase().trim() : null,
    checkIn: String(r.checkIn || '').slice(0, 10),
    roomType: String(r.roomType || 'standard').toLowerCase(),
    nightlyPoints: Math.round(num(r.nightlyPoints, 0)), // per night
    cashValue: num(r.cashValue) || null,                // USD per night
    apiNights: num(r.apiNights) || null,                // stay length the API priced (rooms.aero)
    estimated: Boolean(r.estimated),
    pricedNights: num(r.pricedNights),
    pricedTotalPoints: num(r.pricedTotalPoints),
    pricedTotalCash: num(r.pricedTotalCash),
    bookingUrl: r.bookingUrl || null,
    capturedAt: r.capturedAt || new Date().toISOString(),
    sourceUpdatedAt: r.sourceUpdatedAt || null,
    availabilityId: r.availabilityId || null, roomId: r.roomId || null,
    roomIdentity: r.roomIdentity || null, observedAt: r.observedAt || null,
    evidenceMethod: r.evidenceMethod || null, totalTaxes: num(r.totalTaxes),
    taxesMissing: r.taxesMissing ?? r.totalTaxes == null, taxesEstimate: r.taxesEstimate ?? null,
    taxesCurrency: r.taxesCurrency || null
  };
  row.id = r.id || (row.dataSource === 'rooms.aero'
    ? `rooms.aero:${row.hotelId || row.name}:${row.checkIn}:${row.roomType}:${row.apiNights}`
    : `${row.dataSource}:hotel:${row.program}:${row.name}:${row.checkIn}:${row.roomType}`).toLowerCase();
  return row;
}

/** Replace rooms.aero rows for a searched area/window/stay length (removes vanished space). */
export function replaceApiHotels({ searchLocation, start, end, apiNights, sources = null, truncated = false }, rows) {
  const loc = String(searchLocation).toLowerCase().trim();
  const sourceSet = sources?.length ? new Set(sources) : null;
  return updateJson(FILE(), [], existing => {
    const kept = existing.filter(r => !expired(r) && (truncated || !(r.product === 'hotel' && r.dataSource === 'rooms.aero' &&
      r.searchLocation === loc && r.apiNights === apiNights && r.checkIn >= start && r.checkIn <= end &&
      (!sourceSet || sourceSet.has(r.program)))));
    return [...new Map([...kept, ...rows].map(r => [r.id, r])).values()];
  });
}

function expired(row, now = Date.now(), today = todayISO()) {
  const date = row.product === 'hotel' ? row.checkIn : row.date;
  if (!date || date < today) return true;
  const ageH = (now - Date.parse(row.capturedAt || 0)) / HOUR;
  return ageH > (row.dataSource === 'manual' ? AGE_LIMITS.manualHours : AGE_LIMITS.apiHours) * 7;
}

/** Upsert rows; also drops past-dated and long-stale rows. */
export function saveAwards(rows) {
  return updateJson(FILE(), [], existing => {
    const map = new Map(existing.filter(r => !expired(r)).map(r => [r.id, r]));
    for (const r of rows) map.set(r.id, r);
    return [...map.values()];
  });
}

/** Replace all API rows for a searched route/window so space that vanished is removed too. */
export function replaceApiAwards({ dataSource, origins, destinations, start, end, cabin, directOnly = false, sources = null, carriers = null, truncated = false }, rows) {
  const o = new Set(origins), d = new Set(destinations);
  const sourceSet = sources?.length ? new Set(sources) : null;
  const partial = Boolean(truncated || carriers?.length);
  return updateJson(FILE(), [], existing => {
    const kept = existing.filter(r => !expired(r) && (partial || !(r.dataSource === dataSource && r.product === 'flight' &&
      o.has(r.origin) && d.has(r.destination) && r.cabin === cabin && r.date >= start && r.date <= end &&
      (!directOnly || r.direct === true) && (!sourceSet || sourceSet.has(r.program)))));
    return [...new Map([...kept, ...rows].map(r => [r.id, r])).values()];
  });
}

/** Aggregate mapper observation times without exposing route, dates, identities or raw rows. */
export function observedTimestampSummary(rows, { source, completeness = 'unknown', cacheTtlMinutes = null, at = new Date().toISOString() } = {}) {
  const times = rows.map(r => r.observedAt || r.sourceUpdatedAt).filter(t => typeof t === 'string' && Number.isFinite(Date.parse(t))).map(t => Date.parse(t));
  return { source, lastAttemptAt: at, lastSuccessAt: at, providerObservedMinAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
    providerObservedMaxAt: times.length ? new Date(Math.max(...times)).toISOString() : null, sampleCount: rows.length,
    scope: 'recent-observed-records', cacheTtlMinutes, completeness };
}

export async function queryFlights({ origins, destinations, start, end, cabin }, now = Date.now()) {
  const o = new Set(origins), d = new Set(destinations);
  const today = todayISO();
  const rows = await readJsonShared(FILE(), []); // read-only: results below are fresh objects
  return rows
    .filter(r => r.product !== 'hotel')
    .map(r => (r.program && r.cabin && r.capturedAt ? r : normalizeFlightAward(r)))
    .filter(r => o.has(r.origin) && d.has(r.destination) && r.cabin === cabin && r.date >= start && r.date <= end && r.date >= today && r.mileageCost > 0)
    .map(r => {
      const ageHours = (now - Date.parse(r.capturedAt)) / HOUR;
      const limit = r.dataSource === 'manual' ? AGE_LIMITS.manualHours : AGE_LIMITS.apiHours;
      return { ...r, ageHours: Math.round(ageHours * 10) / 10, stale: ageHours > limit };
    })
    .filter(r => !r.stale);
}

export async function queryHotels({ destination, start, end, apiNights = null }, now = Date.now()) {
  const q = String(destination || '').toLowerCase().trim();
  const today = todayISO();
  const rows = await readJsonShared(FILE(), []); // read-only: results below are fresh objects
  return rows
    .filter(r => r.product === 'hotel')
    .map(r => (r.capturedAt && r.program ? r : normalizeHotelAward(r)))
    .filter(r => r.checkIn >= today && r.checkIn >= start && r.checkIn <= end &&
      (!q || r.searchLocation === q || r.location.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) &&
      // API prices depend on stay length; only use rows priced for the length we asked about.
      (r.dataSource !== 'rooms.aero' || apiNights == null || r.apiNights === apiNights))
    .map(r => {
      const ageHours = (now - Date.parse(r.capturedAt)) / HOUR;
      const limit = r.dataSource === 'manual' ? AGE_LIMITS.manualHours : AGE_LIMITS.apiHours;
      return { ...r, ageHours: Math.round(ageHours * 10) / 10, stale: ageHours > limit };
    })
    .filter(r => !r.stale);
}
