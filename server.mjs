import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PUBLIC_DIR, dataDir, dataFile } from './lib/paths.mjs';
import { listProviders } from './lib/providers.mjs';
import { assertCalendarDate, parseFiniteNumber } from './lib/validate.mjs';
import { programId, programKind, listPrograms } from './lib/programs.mjs';
import { loadHistory, recordAwards, routeHistoryStats, getSources } from './lib/history.mjs';
import { saveAwards, normalizeFlightAward, normalizeHotelAward } from './lib/awards.mjs';
import { searchTrip, searchHotels, evaluateSelection, expandAwards } from './lib/search.mjs';
import { searchDestinations } from './lib/destinations.mjs';
import { findTrip } from './lib/finder.mjs';
import { findHotels } from './lib/hotelfinder.mjs';
import { exploreDestinations } from './lib/explore.mjs';
import { findStopoverTrips } from './lib/stopover.mjs';
import { buildBookingGuide } from './lib/booking-guide.mjs';
import { currentOpportunities } from './lib/opportunities.mjs';
import { quotePointPurchases } from './lib/buy-points.mjs';
import { listAlerts, createAlert, deleteAlert, setAlertActive, runMonitor, runOpportunityCheck, setNotifier, withMonitorPaused } from './lib/monitor.mjs';
import { loadUser, saveUser, exampleUser, publicSettings, updateSettings, getSettings, apiUsage } from './lib/settings.mjs';
import { transferData, loadCachedReference, refreshReference, referenceStatus } from './lib/reference.mjs';
import { PlaceError, suggestPlaces } from './lib/places.mjs';
import { ApiError } from './lib/errors.mjs';
import { searchCash, dealsFromAirports, cashForItinerary } from './lib/cash.mjs';
import { getTripsCached } from './lib/flights.mjs';
import { getPlan, addStay, removeStay, clearPlan } from './lib/stayplan.mjs';
import { resolveSeatMaps } from './lib/seatmaps.mjs';
import { enrichHotels } from './lib/hotelinfo.mjs';
import { getTripPlan, updateTripSettings, setFlights, clearTrip, searchPositioning, removeFlight, setPositioning } from './lib/tripplan.mjs';
import { loadCachedCabins, refreshCabins, productCatalog } from './lib/cabins.mjs';
import { recoverTransactions } from './lib/store-transaction.mjs';
import { createRoutes as createBackupRoutes } from './lib/backup-routes.mjs';
import { createRoutes as createItineraryRoutes } from './lib/itinerary-routes.mjs';
import { createRoutes as createReadinessRoutes } from './lib/readiness-routes.mjs';
import { createRoutes as createDiagnosticsRoutes } from './lib/diagnostics-routes.mjs';
import { claimAccessUrl, fetchAccounts } from './lib/simplefin-protocol.mjs';
import { clearSimpleFinWalletState, getSimpleFinWalletState, publicSimpleFinWalletState, saveSimpleFinMappings, saveSimpleFinSnapshot, syncSimpleFinBalances } from './lib/simplefin-wallet.mjs';

try { if (!process.versions.electron) process.loadEnvFile?.(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const VERSION = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version;
const MAX_BODY = 25 * 1024 * 1024;
const FEATURE_MAX_BODY = 1024 * 1024;
const BACKUP_PREVIEW_MAX_BODY = 19 * 1024 * 1024; // an 18 MiB envelope plus the JSON wrapper
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
};

function send(res, code, payload, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(type === 'application/json' ? JSON.stringify(payload) : payload);
}

async function readBody(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw Object.assign(new Error('Request too large'), { status: 413, code: 'BODY_TOO_LARGE' });
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413, code: 'BODY_TOO_LARGE' });
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON body'), { status: 400 }); }
}

// A request body can only be read once. Feature routes are offered the request before the legacy routes,
// so the parsed body is remembered and handed to whichever handler asks for it next.
const parsedBodies = new WeakMap();
function body(req, limit = MAX_BODY) {
  if (!parsedBodies.has(req)) parsedBodies.set(req, readBody(req, limit));
  return parsedBodies.get(req);
}

/** Feature packages (backup, itinerary, readiness, diagnostics) register route factories here. */
function createFeatureHandlers() {
  const deps = { ApiError, now: () => Date.now(), version: VERSION, withMonitorPaused };
  return [createBackupRoutes(deps), createItineraryRoutes(), createReadinessRoutes(), createDiagnosticsRoutes(deps)];
}
const FEATURE_PREFIX = /^[/]api[/](backup|diagnostics|booking-readiness)([/]|$)|^[/]api[/]trip-plan[/](itinerary|segments[/])/;
const isFeaturePath = (method, p) => FEATURE_PREFIX.test(p) || (method === 'POST' && (p === '/api/search/trip' || p === '/api/trip/evaluate'));
const featureBodyLimit = (method, p) => (p === '/api/backup/preview' ? BACKUP_PREVIEW_MAX_BODY : p === '/api/search/trip' || p === '/api/trip/evaluate' ? MAX_BODY : FEATURE_MAX_BODY);

/**
 * The server only listens on 127.0.0.1, but any web page open in the user's browser can still
 * send requests to localhost. Reject anything that isn't from PointPilot's own origin:
 *  - Host must be our loopback host:port (blocks DNS-rebinding),
 *  - a cross-site Origin is refused,
 *  - state-changing requests must be application/json (forces a CORS preflight we never grant).
 */
function rejectForeign(req, port) {
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowed.includes(String(req.headers.host || '').toLowerCase())) return 'Bad host';
  const origin = req.headers.origin;
  if (origin && !allowed.some(h => origin === `http://${h}`)) return 'Cross-origin request refused';
  if (!['GET', 'HEAD'].includes(req.method) && !String(req.headers['content-type'] || '').startsWith('application/json')) return 'JSON required';
  return null;
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden' });
  let content;
  try { content = await readFile(file); }
  catch { file = path.join(PUBLIC_DIR, 'index.html'); content = await readFile(file); }
  send(res, 200, content, MIME[path.extname(file)] || 'application/octet-stream');
}

function validateManual(input, kind, dateField, pointsField) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('Manual entry must be an object.'), { status: 400 });
  const code = programId(input.program);
  if (!code || programKind(code) !== kind) throw Object.assign(new Error('Choose a known ' + kind + ' loyalty program.'), { status: 400 });
  assertCalendarDate(input[dateField], dateField);
  parseFiniteNumber(input[pointsField], { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true, name: pointsField });
  for (const field of ['totalTaxes', 'cashValue', 'remainingSeats']) if (input[field] != null && input[field] !== '') parseFiniteNumber(input[field], { min: 0, max: Number.MAX_SAFE_INTEGER, name: field, integer: field === 'remainingSeats' });
}

/**
 * Data stays locked until an interrupted restore has been rolled back. A failed recovery is retried on every
 * request (and by the monitor timer) and nothing reads or writes user data until it succeeds.
 */
function createRecoveryGate() {
  let ok = false, run = null;
  const waiting = [];
  const attempt = async () => {
    try {
      const r = await recoverTransactions();
      if (r.recovered) console.warn('[backup] an interrupted restore was rolled back:', r.rolledBack.join(', '));
      ok = true;
      for (const callback of waiting.splice(0)) callback();
    } catch (e) { console.error('[backup] restore recovery failed; data is locked until it succeeds:', e.code || e.message); }
    finally { run = null; }
    return ok;
  };
  return { get ok() { return ok; }, ensure: () => (ok ? Promise.resolve(true) : (run ||= attempt())), whenRecovered: callback => (ok ? callback() : waiting.push(callback)) };
}
const RECOVERY_LOCKED = 'PointPilot could not finish undoing an interrupted restore, so your data is locked to protect it. Close anything that is using the PointPilot data folder, then try again or restart PointPilot.';
let activeGate = null;
let simpleFinCredentialStore = null;

export function setSimpleFinCredentialStore(store) {
  if (!store || typeof store.isAvailable !== 'function' || typeof store.read !== 'function' || typeof store.save !== 'function' || typeof store.remove !== 'function') {
    throw new TypeError('SimpleFIN credential storage must provide availability, read, save and remove operations.');
  }
  simpleFinCredentialStore = store;
}

async function simpleFinStorageAvailable() {
  return Boolean(simpleFinCredentialStore && await simpleFinCredentialStore.isAvailable());
}

function simpleFinResponse(state, { connected = false, supported = false } = {}) {
  return { supported, ...publicSimpleFinWalletState(state, connected) };
}

async function refreshSimpleFinAccountSet(accessUrl) {
  // PointPilot only needs the opaque custom-currency marker for user mapping. Avoid making
  // secondary requests to currency URLs supplied by an institution's account response.
  const accountSet = await fetchAccounts(accessUrl, { balancesOnly: true, version: 2, resolveCustomCurrencies: false });
  await saveSimpleFinSnapshot(accountSet.accounts, new Date().toISOString(), accountSet.errors);
  return accountSet;
}

async function storedSimpleFinAccessUrl() {
  if (!await simpleFinStorageAvailable()) throw Object.assign(new Error('Encrypted SimpleFIN credential storage is unavailable. Use the PointPilot desktop app with OS credential encryption enabled.'), { status: 503, code: 'SIMPLEFIN_STORAGE_UNAVAILABLE' });
  const accessUrl = await simpleFinCredentialStore.read();
  if (!accessUrl) throw Object.assign(new Error('Connect a SimpleFIN token first.'), { status: 409, code: 'SIMPLEFIN_NOT_CONNECTED' });
  return accessUrl;
}

function makeHandler(getPort, gate = createRecoveryGate()) {
  const featureHandlers = createFeatureHandlers();
  return async function handle(req, res) {
    const port = getPort();
    const refusal = rejectForeign(req, port);
    if (refusal) return send(res, 403, { error: refusal });
    try {
      decodeURIComponent(req.url); // Reject malformed escapes in paths and queries.
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      const p = decodeURIComponent(u.pathname);
      const m = req.method;
      const q = Object.fromEntries(u.searchParams);
      if (!p.startsWith('/api/')) return m === 'GET' ? await serveStatic(res, p) : send(res, 404, { error: 'Not found' });
      if (!(await gate.ensure())) return send(res, 503, { error: RECOVERY_LOCKED, code: 'RECOVERY_FAILED' }); // nothing touches data until recovery has succeeded

      if (isFeaturePath(m, p)) {
        const ctx = Object.freeze({ method: m, path: p, query: q, params: Object.freeze({}), body: m === 'GET' || m === 'HEAD' ? {} : await body(req, featureBodyLimit(m, p)) });
        for (const handler of featureHandlers) {
          const result = await handler(ctx);
          if (result) return send(res, result.status, result.payload);
        }
      }

      if (m === 'GET' && p === '/api/health') {
        const [h, s, usage] = await Promise.all([loadHistory(), getSettings(), apiUsage()]);
        return send(res, 200, { ok: true, version: VERSION, awardObservations: h.length, dataDir: dataDir(), liveData: s.seatsAeroApiKey ? 'seats.aero' : 'manual-only', cashData: { travelpayouts: Boolean(s.travelpayoutsToken), google: Boolean(s.serpApiKey) }, apiCallsToday: usage.calls, roomsCallsToday: usage.roomsCalls, tpCallsToday: usage.tpCalls, serpCallsThisMonth: usage.serpCalls, reference: referenceStatus() });
      }
      if (m === 'GET' && p === '/api/simplefin') {
        const supported = await simpleFinStorageAvailable();
        const connected = supported && Boolean(await simpleFinCredentialStore.read());
        return send(res, 200, simpleFinResponse(await getSimpleFinWalletState(), { connected, supported }));
      }
      if (m === 'POST' && p === '/api/simplefin/connect') {
        const supported = await simpleFinStorageAvailable();
        if (!supported) throw Object.assign(new Error('Encrypted SimpleFIN credential storage is unavailable. Use the PointPilot desktop app with OS credential encryption enabled.'), { status: 503, code: 'SIMPLEFIN_STORAGE_UNAVAILABLE' });
        const input = await readBody(req, 16 * 1024);
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'token') || typeof input.token !== 'string' || input.token.length > 8192) throw Object.assign(new Error('Paste a valid SimpleFIN token.'), { status: 400, code: 'INVALID_SIMPLEFIN_INPUT' });
        // A claim token is single use. Save the claimed access URL before fetching balances so a
        // transient /accounts error does not force the user to claim a second token.
        const access = await claimAccessUrl(input.token);
        try { await simpleFinCredentialStore.save(access.accessUrl); }
        catch { throw Object.assign(new Error('SimpleFIN claimed the token, but PointPilot could not store the encrypted access URL. Generate a new token and try again.'), { status: 500, code: 'SIMPLEFIN_CREDENTIAL_SAVE_FAILED' }); }
        try { await refreshSimpleFinAccountSet(access.accessUrl); }
        catch (error) { throw Object.assign(new Error(`The SimpleFIN token was claimed and saved, but PointPilot could not fetch balances: ${error.message}`), { status: error.status || 502, code: 'SIMPLEFIN_ACCOUNTS_FAILED' }); }
        return send(res, 200, simpleFinResponse(await getSimpleFinWalletState(), { connected: true, supported: true }));
      }
      if (m === 'POST' && p === '/api/simplefin/refresh') {
        const accessUrl = await storedSimpleFinAccessUrl();
        await refreshSimpleFinAccountSet(accessUrl);
        return send(res, 200, simpleFinResponse(await getSimpleFinWalletState(), { connected: true, supported: true }));
      }
      if (m === 'PUT' && p === '/api/simplefin/mappings') {
        const input = await readBody(req, FEATURE_MAX_BODY);
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'mappings')) throw Object.assign(new Error('Choose valid SimpleFIN account mappings.'), { status: 400, code: 'INVALID_SIMPLEFIN_INPUT' });
        await saveSimpleFinMappings(input.mappings);
        const supported = await simpleFinStorageAvailable();
        const connected = supported && Boolean(await simpleFinCredentialStore.read());
        return send(res, 200, simpleFinResponse(await getSimpleFinWalletState(), { supported, connected }));
      }
      if (m === 'POST' && p === '/api/simplefin/sync') {
        const accessUrl = await storedSimpleFinAccessUrl();
        await refreshSimpleFinAccountSet(accessUrl);
        const synced = await syncSimpleFinBalances();
        const simpleFin = simpleFinResponse(await getSimpleFinWalletState(), { connected: true, supported: true });
        return send(res, 200, { user: synced.user, sync: synced.sync, simpleFin });
      }
      if (m === 'DELETE' && p === '/api/simplefin') {
        const supported = await simpleFinStorageAvailable();
        if (!supported) throw Object.assign(new Error('Encrypted SimpleFIN credential storage is unavailable.'), { status: 503, code: 'SIMPLEFIN_STORAGE_UNAVAILABLE' });
        await simpleFinCredentialStore.remove();
        await clearSimpleFinWalletState();
        return send(res, 200, simpleFinResponse(await getSimpleFinWalletState(), { connected: false, supported: true }));
      }
      if (m === 'GET' && p === '/api/user') return send(res, 200, await loadUser());
      if (m === 'GET' && p === '/api/user/example') return send(res, 200, exampleUser());
      if (m === 'PUT' && p === '/api/user') return send(res, 200, await saveUser(await body(req)));
      if (m === 'GET' && p === '/api/settings') return send(res, 200, await publicSettings());
      if (m === 'PUT' && p === '/api/settings') return send(res, 200, await updateSettings(await body(req)));
      if (m === 'GET' && p === '/api/places/suggest') return send(res, 200, { suggestions: suggestPlaces(String(q.q || '').slice(0, 200)) });
      if (m === 'GET' && p === '/api/programs') return send(res, 200, { programs: listPrograms() });
      if (m === 'GET' && p === '/api/providers') return send(res, 200, { providers: listProviders() });
      if (m === 'GET' && p === '/api/transfer-partners') return send(res, 200, { ...transferData(), status: referenceStatus() });
      if (m === 'POST' && p === '/api/transfer-partners/refresh') { const r = await refreshReference(); return send(res, 200, { ...r, status: referenceStatus() }); }

      if (m === 'POST' && p === '/api/search/trip') return send(res, 200, await searchTrip(await body(req)));
      if (m === 'POST' && p === '/api/finder/hotels') return send(res, 200, await findHotels(await body(req, FEATURE_MAX_BODY)));
      if (m === 'POST' && p === '/api/finder/explore') return send(res, 200, await exploreDestinations(await body(req, FEATURE_MAX_BODY)));
      if (m === 'POST' && p === '/api/finder/stopover') return send(res, 200, await findStopoverTrips(await body(req, FEATURE_MAX_BODY)));
      if (m === 'POST' && p === '/api/booking-guide') return send(res, 200, buildBookingGuide(await body(req, FEATURE_MAX_BODY)));
      if (m === 'GET' && p === '/api/opportunities') return send(res, 200, await currentOpportunities());
      if (m === 'POST' && p === '/api/finder/search') return send(res, 200, await findTrip(await body(req, FEATURE_MAX_BODY)));
      if (m === 'POST' && p === '/api/search/destinations') return send(res, 200, await searchDestinations(await body(req)));
      if (m === 'POST' && p === '/api/search/hotels') return send(res, 200, await searchHotels(await body(req)));
      if (m === 'GET' && p === '/api/stay-plan') return send(res, 200, await getPlan());
      if (m === 'POST' && p === '/api/stay-plan/stays') return send(res, 201, await addStay(await body(req)));
      if (m === 'DELETE' && p === '/api/stay-plan') return send(res, 200, await clearPlan());
      const stayMatch = p.match(/^\/api\/stay-plan\/stays\/([a-z0-9]+)$/i);
      if (stayMatch && m === 'DELETE') return send(res, 200, await removeStay(stayMatch[1]));
      if (m === 'GET' && p === '/api/trip-plan') return send(res, 200, await getTripPlan());
      if (m === 'PUT' && p === '/api/trip-plan/settings') return send(res, 200, await updateTripSettings(await body(req)));
      if (m === 'PUT' && p === '/api/trip-plan/flights') return send(res, 200, await setFlights(await body(req)));
      if (m === 'DELETE' && p === '/api/trip-plan') return send(res, 200, await clearTrip());
      if (m === 'POST' && p === '/api/trip-plan/positioning/search') return send(res, 200, await searchPositioning(await body(req)));
      const tripDir = p.match(/^\/api\/trip-plan\/(flights|positioning)\/(outbound|return)$/);
      if (tripDir && m === 'DELETE') return send(res, 200, tripDir[1] === 'flights' ? await removeFlight(tripDir[2]) : await setPositioning(tripDir[2], null));
      if (tripDir && m === 'PUT' && tripDir[1] === 'positioning') return send(res, 200, await setPositioning(tripDir[2], (await body(req)).option));
      if (m === 'GET' && p === '/api/cabin-products') return send(res, 200, { products: productCatalog() });
      if (m === 'POST' && p === '/api/hotels/enrich') return send(res, 200, await enrichHotels(await body(req)));
      if (m === 'POST' && p === '/api/award/expand') return send(res, 200, await expandAwards(await body(req)));
      if (m === 'POST' && p === '/api/trip/evaluate') return send(res, 200, await evaluateSelection(await body(req)));
      if (m === 'POST' && p === '/api/points/purchase-quote') {
        const [user, settings] = await Promise.all([loadUser(), getSettings()]);
        return send(res, 200, quotePointPurchases(await body(req), { balances: user.balances, offers: settings.buyPointsOffers }));
      }
      if (m === 'GET' && p === '/api/seatmaps') return send(res, 200, await resolveSeatMaps({ carrier: q.carrier, aircraftName: q.aircraft, aircraftCode: q.code }));
      if (m === 'GET' && p === '/api/award/trips') {
        if (!q.id) return send(res, 400, { error: 'Missing availability id' });
        const s = await getSettings();
        return send(res, 200, await getTripsCached({ apiKey: s.seatsAeroApiKey, availabilityId: q.id, cabin: q.cabin }));
      }
      if (m === 'POST' && p === '/api/cash/search') return send(res, 200, await searchCash(await body(req)));
      if (m === 'POST' && p === '/api/cash/deals') return send(res, 200, await dealsFromAirports(await body(req)));
      if (m === 'POST' && p === '/api/cash/itinerary') return send(res, 200, await cashForItinerary(await body(req)));

      if (m === 'POST' && p === '/api/manual-award') {
        const input = await body(req);
        validateManual(input, 'airline', 'date', 'mileageCost');
        const row = normalizeFlightAward({ ...input, dataSource: 'manual' });
        if (!/^[A-Z]{3}$/.test(row.origin) || !/^[A-Z]{3}$/.test(row.destination)) return send(res, 400, { error: 'Origin and destination must be 3-letter airport codes.' });
        if (!row.date || !(row.mileageCost > 0) || !row.program) return send(res, 400, { error: 'Program, date and points are required.' });
        await saveAwards([row]);
        await recordAwards([row], { sourceType: 'manual_entry', sourceId: 'manual-entry' });
        return send(res, 201, { ok: true, row });
      }
      if (m === 'POST' && p === '/api/manual-hotel') {
        const input = await body(req);
        validateManual(input, 'hotel', 'checkIn', 'nightlyPoints');
        const row = normalizeHotelAward({ ...input, dataSource: 'manual' });
        if (!row.name || !row.checkIn || !(row.nightlyPoints > 0) || !row.program) return send(res, 400, { error: 'Program, hotel, check-in and points/night are required.' });
        await saveAwards([row]);
        await recordAwards([row], { sourceType: 'manual_entry', sourceId: 'manual-entry' });
        return send(res, 201, { ok: true, row });
      }
      if (m === 'POST' && p === '/api/browser-capture-html') {
        const b = await body(req);
        const html = String(b.html || '');
        if (!html) return send(res, 400, { error: 'No HTML supplied' });
        const dir = dataFile('captures'); await mkdir(dir, { recursive: true });
        const file = path.join(dir, `${String(b.providerId || 'manual').replace(/[^a-z0-9_-]/gi, '_')}-${Date.now()}.html`);
        await writeFile(file, html, 'utf8');
        return send(res, 201, { ok: true, file });
      }

      if (m === 'GET' && p === '/api/history') {
        const history = await loadHistory();
        const rows = history.filter(x => (!q.program || x.program === q.program) && (!q.origin || x.origin === q.origin.toUpperCase()) &&
          (!q.destination || x.destination === q.destination.toUpperCase()) && (!q.cabin || x.cabin === q.cabin));
        return send(res, 200, { rows: rows.slice(0, 500), count: rows.length });
      }
      if (m === 'GET' && p === '/api/history/stats') return send(res, 200, routeHistoryStats(await loadHistory(), q));
      if (m === 'GET' && p === '/api/history/sources') return send(res, 200, { sources: getSources() });

      if (m === 'GET' && p === '/api/alerts') return send(res, 200, await listAlerts());
      if (m === 'POST' && p === '/api/alerts') return send(res, 201, await createAlert(await body(req)));
      const alertMatch = p.match(/^\/api\/alerts\/([a-z0-9]+)$/i);
      if (alertMatch && m === 'DELETE') { await deleteAlert(alertMatch[1]); return send(res, 200, { ok: true }); }
      if (alertMatch && m === 'PATCH') { const b = await body(req); await setAlertActive(alertMatch[1], b.active); return send(res, 200, { ok: true }); }
      const alertRunMatch = p.match(/^\/api\/monitor\/run\/([a-z0-9]+)$/i);
      if (alertRunMatch && m === 'POST') return send(res, 200, await runMonitor({ force: true, alertId: alertRunMatch[1] }));
      if (m === 'POST' && p === '/api/monitor/run') return send(res, 200, await runMonitor({ force: true }));

      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      const status = e instanceof PlaceError || e instanceof URIError || e.code === 'ERR_INVALID_URL' ? 400 : e.status || 500;
      if (status >= 500) console.error(e);
      return send(res, status, { error: e.message, code: e.code || null });
    }
  };
}

let monitorTimer = null;
async function scheduleMonitor() {
  const { monitorIntervalMinutes } = await getSettings();
  monitorTimer = setTimeout(async () => {
    try {
      const r = await runMonitor();
      if (r.results.some(x => x.isNew)) console.log('[monitor] new matches', r.results.filter(x => x.isNew).map(x => x.title));
    } catch (e) { console.error('[monitor]', e); }
    await runOpportunityCheck().catch(e => console.error('[opportunities]', e.message));
    scheduleMonitor();
  }, monitorIntervalMinutes * 60000);
  monitorTimer.unref?.();
}

/** Same as the monitor's runMonitor, but refuses to touch data while a failed restore recovery is outstanding. */
function guardedRunMonitor(options) {
  if (activeGate && !activeGate.ok) return Promise.reject(Object.assign(new Error(RECOVERY_LOCKED), { status: 503, code: 'RECOVERY_FAILED' }));
  return runMonitor(options);
}
function guardedGetSettings() {
  if (activeGate && !activeGate.ok) return Promise.reject(Object.assign(new Error(RECOVERY_LOCKED), { status: 503, code: 'RECOVERY_FAILED' }));
  return getSettings();
}
export { guardedRunMonitor as runMonitor, setNotifier, guardedGetSettings as getSettings };

export function startServer({ port = Number(process.env.PORT || 3000), onReady, monitor = true } = {}) {
  let actualPort = port;
  const gate = createRecoveryGate();
  activeGate = gate;
  const recovered = gate.ensure();
  const handler = makeHandler(() => actualPort, gate);
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(e => {
      console.error('[request]', e);
      if (!res.headersSent) send(res, 500, { error: 'Request failed' });
      else res.destroy();
    });
  });
  server.listen(port, '127.0.0.1', async () => {
    actualPort = server.address().port;
    await recovered;
    await loadCachedReference().catch(e => console.warn('[reference]', e.message));
    await loadCachedCabins().catch(e => console.warn('[cabins]', e.message));
    console.log(`PointPilot ${VERSION} running at http://127.0.0.1:${actualPort} (data: ${dataDir()})`);
    onReady?.(actualPort);
    // Pull the latest transfer-partner and cabin-product data from GitHub now and twice a day.
    const refreshAll = () => { refreshReference().then(r => r.updated && console.log('[reference] transfer partners updated to', r.lastUpdated)); refreshCabins(); };
    refreshAll();
    setInterval(refreshAll, 12 * 3600 * 1000).unref();
    if (monitor) gate.whenRecovered(scheduleMonitor); // the monitor only starts once data is safe to use
  });
  server.on('close', () => clearTimeout(monitorTimer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--monitor-once')) {
    await recoverTransactions();
    await loadCachedReference();
    console.log(JSON.stringify(await runMonitor(), null, 2));
  } else startServer();
}
