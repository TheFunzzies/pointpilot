'use strict';
/* global api, esc, fmt, money, toast, busy, state, showView, renderAlerts, renderKPIs, safeUrl, runSearch, t12, dur, plusDays, seatChip, productOf */
// Unified Search (Flights / Hotels / Stopover / Exact handoff), Deals & Explore hub, and Quick Setup.
// Loaded after app.js and uses its helpers.
(function () {
  const el = id => document.getElementById(id);
  const guard = window.PPHelpers.createGuard();
  const exploreGuard = window.PPHelpers.createGuard();
  let mode = 'flights';
  let last = null;      // last flight result
  let lastHotels = null;
  let lastStopover = null;
  let selectedDay = null;
  let onboardingDismissed = false;
  try { onboardingDismissed = sessionStorage.getItem('pp.onboarding.dismissed') === '1'; } catch { /* ignore */ }

  const TITLES = { points: 'All points', positioned: 'Points from a bigger airport', mixed: 'Points + cash', buy: 'Buy miles + award', cash: 'Cash', unfunded: 'Award space (short on points)' };
  const MODES = {
    flights: { title: 'Search awards & cash', intro: 'Compare points, points + cash, and cash fares across flexible windows or exact flights.', button: 'Find awards', dest: 'To', placeholder: 'Tokyo, Italy, LIS…' },
    hotels: { title: 'Search hotel awards & cash', intro: 'Compare award rooms by chain, room type, or property against cash rates and your point values.', button: 'Find stays', dest: 'City', placeholder: 'Tokyo, Paris, Maui…' },
    stopover: { title: 'Two places for the price of one', intro: 'Add a few nights in a second city on the way out. PointPilot builds the three awards and compares against going direct.', button: 'Build stopover trips', dest: 'To (main destination)', placeholder: 'Rome, Tokyo, Cape Town…' }
  };
  const iso = d => d.toISOString().slice(0, 10);
  const dayFmt = x => (x ? new Date(`${x}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : '');
  const shortDay = x => new Date(`${x}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const link = (url, text, cls = '') => (safeUrl(url) ? `<a class="btn small ${cls}" href="${esc(url)}" target="_blank" rel="noreferrer">${esc(text)} ↗</a>` : '');

  // ---------- quick setup onboarding ----------
  function syncOnboarding() {
    const box = el('fdOnboarding');
    if (!box) return;
    const hasWallet = (state.user?.balances || []).some(b => Number(b.balance) > 0);
    const hasApi = Boolean(state.liveApiConfigured);
    const done = hasWallet && hasApi;
    box.hidden = onboardingDismissed || done;
    const sw = el('obStepWallet'), sa = el('obStepApi');
    if (sw) { sw.classList.toggle('done', hasWallet); el('obDotWallet').textContent = hasWallet ? '✓' : '1'; }
    if (sa) { sa.classList.toggle('done', hasApi); el('obDotApi').textContent = hasApi ? '✓' : '2'; }
  }
  if (el('dismissOnboarding')) {
    el('dismissOnboarding').onclick = () => {
      onboardingDismissed = true;
      try { sessionStorage.setItem('pp.onboarding.dismissed', '1'); } catch { /* ignore */ }
      syncOnboarding();
    };
  }
  document.querySelectorAll('[data-ob]').forEach(b => { b.onclick = () => showView(b.dataset.ob); });

  // ---------- mode switching & exact handoff ----------
  function handoffToExact({ depart = null, ret = null, program = null, runNow = false } = {}) {
    const targetProduct = mode === 'hotels' ? 'hotels' : 'flights';
    document.querySelector(`button[data-product="${targetProduct}"]`)?.click();
    if (targetProduct === 'hotels') {
      const ci = el('fdCheckIn').value;
      const nights = Number(el('fdNights').value) || 3;
      const out = ci ? new Date(`${ci}T00:00:00Z`) : null;
      if (out) out.setUTCDate(out.getUTCDate() + nights);
      el('destination').value = el('fdDestination').value.trim();
      el('dateFrom').value = ci;
      el('dateTo').value = out ? iso(out) : '';
      el('flex').value = el('fdHotelFlex').value;
      el('cabin').value = el('fdHotelRoomType').value;
      if (el('advProgram')) el('advProgram').value = el('fdHotelProgram').value;
      if (el('advHotelName')) el('advHotelName').value = el('fdHotelName').value.trim();
    } else {
      const win = windowFromForm();
      const [nights] = el('fdLength').value.split(':').map(Number);
      const isOneWay = !nights && !ret;
      const radio = document.querySelector(`input[name="tripType"][value="${isOneWay ? 'one-way' : 'round-trip'}"]`);
      if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
      el('destination').value = el('fdDestination').value.trim();
      el('origins').value = el('fdOrigins').value.trim();
      el('cabin').value = el('fdCabin').value;
      el('travelers').value = el('fdTravelers').value;
      el('directOnly').checked = el('fdNonstop').checked;
      el('dateFrom').value = depart || win.earliest;
      el('dateTo').value = isOneWay ? '' : (ret || (depart && nights ? iso(new Date(Date.parse(`${depart}T00:00:00Z`) + nights * 86400000)) : win.latest));
      el('flex').value = depart ? '0' : '7';
      if (el('advProgram')) el('advProgram').value = program != null ? program : (el('fdProgram')?.value || '');
      if (el('advCarrier')) el('advCarrier').value = el('fdAirline')?.value.trim() || '';
      if (el('productHunt')) el('productHunt').value = el('fdSeatProduct')?.value || '';
    }
    showView('search');
    if (runNow && el('destination').value.trim() && (targetProduct === 'hotels' || el('origins').value.trim())) runSearch();
  }

  function setMode(next) {
    if (next === 'exact') return handoffToExact({ runNow: false });
    if (!MODES[next]) next = 'flights';
    mode = next;
    selectedDay = null;
    document.querySelectorAll('[data-fdmode]').forEach(b => { b.classList.toggle('active', b.dataset.fdmode === mode); b.setAttribute('aria-pressed', String(b.dataset.fdmode === mode)); });
    document.querySelectorAll('#view-finder [data-fdfor]').forEach(x => { x.hidden = !x.dataset.fdfor.split(' ').includes(mode); });
    el('fdCustom').hidden = mode === 'hotels' || el('fdWhen').value !== 'custom';
    const m = MODES[mode];
    el('fdTitle').textContent = m.title; el('fdIntro').textContent = m.intro; el('fdSearchLabel').textContent = m.button;
    el('fdDestinationLabel').textContent = m.dest; el('fdDestination').placeholder = m.placeholder;
    el('fdOneWayOption').disabled = mode === 'stopover';
    if (mode === 'stopover' && el('fdLength').value === '0:0') el('fdLength').value = '7:2';
    el('fdMessage').textContent = '';
  }

  function fillMonthOptions(selectEl) {
    if (!selectEl) return;
    const now = new Date();
    const opts = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
      opts.push(`<option value="${iso(d).slice(0, 7)}"${i === 2 ? ' selected' : ''}>${d.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })}</option>`);
    }
    selectEl.innerHTML = selectEl.id === 'fdWhen' ? `${opts.join('')}<option value="custom">Specific dates…</option>` : opts.join('');
  }

  function windowFromValue(when, earliestEl, latestEl) {
    if (when === 'custom' && earliestEl && latestEl) return { earliest: earliestEl.value, latest: latestEl.value };
    const [y, m] = when.split('-').map(Number);
    return { earliest: `${when}-01`, latest: iso(new Date(Date.UTC(y, m, 0))) };
  }
  const windowFromForm = () => windowFromValue(el('fdWhen').value, el('fdEarliest'), el('fdLatest'));

  function tripBody(bypassCache = false) {
    const [nights, nightsFlex] = el('fdLength').value.split(':').map(Number);
    const prog = el('fdProgram')?.value || '';
    const air = el('fdAirline')?.value.trim() || '';
    return {
      origins: el('fdOrigins').value.trim(), ...windowFromForm(),
      tripType: nights ? 'round-trip' : 'one-way', ...(nights ? { nights, nightsFlex } : {}),
      cabin: el('fdCabin').value, travelers: Number(el('fdTravelers').value), nonstopOnly: el('fdNonstop').checked,
      ...(prog ? { programs: [prog] } : {}),
      ...(air ? { airlines: air } : {}),
      ...(el('fdShowUnfunded')?.checked ? { includeUnfunded: true } : {}),
      ...(bypassCache ? { bypassCache: true } : {})
    };
  }

  // ---------- flights ----------
  function feeLabel(l) {
    if (l.taxesPerTraveler == null) return 'fees unknown';
    const fx = l.taxesConvertedFrom ? ` · ${esc(l.taxesConvertedFrom.currency)} ${fmt(l.taxesConvertedFrom.amount)}` : '';
    return `${l.taxesEstimated || l.taxesConvertedFrom ? '≈' : ''}${money(l.taxesPerTraveler)} fees${fx}`;
  }

  function legRow(l, travelers) {
    const route = `${esc(l.origin)} → ${esc(l.destination)}`;
    if (l.pay === 'points') {
      const stopTxt = l.stops === 0 || l.direct === true
        ? 'Nonstop'
        : l.stops > 0
          ? `${l.stops} stop${l.stops > 1 ? 's' : ''}${l.layovers?.length ? ` · via ${l.layovers.map(x => `${esc(x.airport)}${x.durationMin ? ` ${dur(x.durationMin)}` : ''}`).join(', ')}` : ''}`
          : l.direct === false ? 'Connecting' : '';
      const timeLine = l.departTime && l.arriveTime
        ? `<div class="fd-leg-times">${t12(l.departTime)} → ${t12(l.arriveTime)}${plusDays(l.arriveDayOffset)}${l.durationMin ? ` <span class="muted" style="font-weight:500">· ${dur(l.durationMin)}</span>` : ''}${stopTxt ? ` <span class="muted" style="font-weight:500">· ${stopTxt}</span>` : ''}</div>`
        : '';
      const chips = [
        l.seatProduct ? seatChip({ type: l.seatProduct, score: l.seatScore }) : '',
        l.aircraft ? `<span class="tag muted">${esc(l.aircraft)}</span>` : '',
        l.mixedCabinPct && l.mixedCabinPct < 100 ? `<span class="flag">MIXED CABIN ${esc(l.mixedCabinPct)}%</span>` : '',
        l.seats != null && l.seats <= 3 ? `<span class="tag warn">${esc(l.seats)} seat${l.seats === 1 ? '' : 's'} left</span>` : ''
      ].filter(Boolean).join('');
      return `<div class="fd-leg"><span class="tag brand">POINTS</span><div><b>${esc(l.dir)} · ${route}</b> · ${esc(dayFmt(l.date))}${!timeLine && stopTxt ? ` · ${stopTxt}` : ''}${timeLine}<div class="muted">${esc(l.programName)} · ${fmt(l.pointsPerTraveler)} pts + ${feeLabel(l)}${travelers > 1 ? ' per person' : ''}${l.flightNumbers?.length ? ` · ${esc(l.flightNumbers.join(' / '))}` : l.airlines ? ` · ${esc(l.airlines)}` : ''}</div>${chips ? `<div class="fd-leg-chips">${chips}</div>` : ''}</div></div>`;
    }
    const stops = l.direct === true ? ' · nonstop' : l.direct === false ? ' · connecting' : '';
    return `<div class="fd-leg"><span class="tag muted">CASH</span><div><b>${esc(l.dir)} · ${route}</b> · ${esc(dayFmt(l.date))}${l.returnDate ? ` – ${esc(dayFmt(l.returnDate))}` : ''}${stops}<div class="muted">${money(l.pricePerTraveler)}${travelers > 1 ? ' per person' : ''}${l.airlines ? ` · ${esc(l.airlines)}` : ''} · ${l.live ? 'live Google Flights price' : l.assumed ? 'assumed, no recent fare found' : l.estimate ? 'cheapest recently seen that month' : 'recently seen fare'}</div></div></div>`;
  }

  function planHtml(plan) {
    if (!plan.length) return '';
    const step = s => (s.buy ? `Buy ${fmt(s.toPoints)} ${esc(s.toName)} miles at ${esc(s.priceCents)}¢ each (${money(s.costUsd)})`
      : s.direct ? `Use ${fmt(s.fromPoints)} ${esc(s.toName)} points you already hold`
        : `Transfer ${fmt(s.fromPoints)} ${esc(s.fromName)} → ${fmt(s.toPoints)} ${esc(s.toName)}${s.bonusPct ? ` <span class="tag">+${esc(s.bonusPct)}% BONUS</span>` : ''}${s.days ? ` <span class="muted">(~${esc(s.days)} day${s.days === 1 ? '' : 's'})</span>` : s.days === 0 ? ' <span class="muted">(usually instant)</span>' : ''}`);
    return `<div class="fd-plan"><b>How to pay</b><ol>${plan.map(s => `<li>${step(s)}</li>`).join('')}</ol></div>`;
  }

  function optionCard(o, i, q, optIndex = i) {
    const big = o.type === 'cash' || o.type === 'buy' ? money(o.cashUsd) : `${fmt(o.points)} pts <small>+ ${money(o.outOfPocketUsd)}</small>`;
    const hasPoints = o.legs.some(l => l.pay === 'points');
    const guideBtn = hasPoints ? `<button type="button" class="btn small${i === 0 ? ' primary' : ''}" data-fd="book-guide" data-opt="${optIndex}">How to Book</button>` : '';
    const seen = new Set();
    const links = o.legs.map(l => { if (!l.bookUrl || seen.has(l.bookUrl)) return ''; seen.add(l.bookUrl); return link(l.bookUrl, l.pay === 'points' ? `Open ${l.programName}` : 'See on Google Flights', !hasPoints && i === 0 ? 'primary' : ''); }).join('');
    const sub = o.type === 'cash' ? (q.travelers > 1 ? `for ${q.travelers} travelers (estimate)` : 'total') : o.type === 'buy' ? `buying ${fmt(o.pointsBought)} miles, fees included` : `worth about ${money(o.effectiveCostUsd)} all-in at your point values${o.cpp != null ? ` · ${o.cpp.toFixed(1)}¢/pt` : ''}`;
    const firstPts = o.legs.find(l => l.pay === 'points');
    const pickBtn = firstPts ? `<button type="button" class="btn small" data-fd="pick-opt" data-depart="${esc(o.depart || '')}" data-ret="${esc(o.return || '')}" data-prog="${esc(firstPts.program || '')}">Pick exact flights</button>` : '';
    return `<article class="card fd-opt${i === 0 ? ' best' : ''}"><div class="fd-opt-head"><h3>${esc(o.variant === 'lowfee' ? 'All points, lowest fees' : TITLES[o.type])}</h3>${i === 0 ? '<span class="tag">BEST VALUE</span>' : ''}</div>
      <div class="fd-big">${big}</div><div class="muted fd-sub">${esc(sub)}</div>
      ${o.legs.map(l => legRow(l, q.travelers)).join('')}${planHtml(o.plan)}
      ${o.warnings.length ? `<div class="fd-warn">${o.warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
      <div class="btnrow">${guideBtn}${links}${pickBtn}${hasPoints && o.type !== 'buy' ? `<button type="button" class="btn small ghost" data-fd="booked" data-opt="${optIndex}" title="After you book, PointPilot checks daily and tells you if the points price drops">I booked this — track drops</button>` : ''}</div></article>`;
  }

  function unfundedCard(u, q) {
    const gapText = u.programs.map(p => {
      if (p.shortfall <= 0) return `${esc(p.programName)} covered`;
      if (p.reachable) return `Short ${fmt(p.shortfall)} ${esc(p.programName)} pts`;
      const via = p.transferPartners?.length ? ` (transfers from ${esc(p.transferPartners.slice(0, 3).join(', '))})` : '';
      return `Needs ${fmt(p.needed)} ${esc(p.programName)}${via}`;
    }).join(' · ');
    const badge = u.reachable ? `<span class="tag warn">SHORT ${fmt(u.shortfallPoints)} PTS</span>` : '<span class="tag muted">NO TRANSFER PARTNER</span>';
    const first = u.legs[0];
    return `<article class="card fd-opt unfunded"><div class="fd-opt-head"><h3>${esc(u.legs.map(l => l.programName).filter((v, k, a) => a.indexOf(v) === k).join(' + '))}</h3>${badge}</div>
      <div class="fd-big">${fmt(u.points)} pts <small>+ ${money(u.outOfPocketUsd)}</small></div>
      <div class="muted fd-sub">${gapText}${u.cpp != null ? ` · ${u.cpp.toFixed(1)}¢/pt` : ''}</div>
      ${u.legs.map(l => legRow(l, q.travelers)).join('')}
      <div class="btnrow">${first?.bookUrl ? link(first.bookUrl, `Check ${first.programName}`) : ''}<button type="button" class="btn small" data-fd="pick-opt" data-depart="${esc(u.depart || '')}" data-ret="${esc(u.return || '')}" data-prog="${esc(first?.program || '')}">Inspect in Exact Search</button></div></article>`;
  }

  const watchExists = q => state.alerts.find(a => a.kind === 'plan' && a.query?.destination === q.destinationText && a.query?.earliest === q.earliest && a.query?.latest === q.latest && a.query?.cabin === q.cabin);

  function watchBlock(r) {
    const existing = watchExists(r.query);
    const explore = '<button type="button" class="btn small" data-fd="explore">Explore other destinations</button>';
    if (existing) return `<div class="fd-watch on"><div><b>🔔 Watching this trip.</b> Checked daily for a points option${existing.targetCashUsd ? ` or cash under ${money(existing.targetCashUsd)}/person` : ''}.</div><div class="fd-watch-form"><button type="button" class="btn small ghost" data-fd="alerts">Manage alerts</button>${explore}</div></div>`;
    return `<div class="fd-watch"><div><b>${r.watch.suggested ? 'No great option yet.' : 'Want something better?'}</b> Check daily and get notified when better space or a cheaper fare opens.</div>
      <div class="fd-watch-form"><label for="fdTarget">Alert cash under</label><input id="fdTarget" type="number" min="1" step="25" value="${esc(r.watch.targetCashUsd ?? '')}" placeholder="any"> <span class="muted">/person</span><button type="button" class="btn primary small" data-fd="watch">🔔 Watch trip</button>${explore}</div></div>`;
  }

  function strip(title, days, allowUnfundedStyle) {
    if (days.length < 2) return '';
    const low = Math.min(...days.map(d => d.points));
    return `<div><div class="muted" style="font-size:12px;font-weight:600">${esc(title)}</div><div class="fd-strip">${days.map(d => {
      const sel = selectedDay === d.date;
      const un = allowUnfundedStyle && d.reachable === false;
      const cls = `fd-day${d.points === low ? ' low' : ''}${un ? ' unfunded' : ''}${sel ? ' selected' : ''}`;
      return `<button type="button" class="${cls}" data-fd-day="${esc(d.date)}" aria-pressed="${sel}" title="${esc(d.program)} · ${d.feesUsd != null ? `${money(d.feesUsd)} fees` : 'fees unknown'}${un ? ' · not in wallet' : ''}">${esc(shortDay(d.date))}<b>${d.points >= 1000 ? `${Math.round(d.points / 100) / 10}k` : fmt(d.points)}</b></button>`;
    }).join('')}</div></div>`;
  }

  function renderFlights(r) {
    const q = r.query;
    const showUnfunded = Boolean(q.includeUnfunded) || (!r.options.some(o => ['points', 'mixed', 'positioned'].includes(o.type)) && (r.unfundedAwards?.length > 0));
    const useAllCal = Boolean(q.includeUnfunded) || (!r.calendar.outbound.length && (r.calendar.allOutbound?.length > 0));
    const outCal = useAllCal ? (r.calendar.allOutbound || []) : (r.calendar.outbound || []);
    const retCal = useAllCal ? (r.calendar.allReturn || []) : (r.calendar.return || []);
    const cal = strip(q.tripType === 'one-way' ? 'Cheapest points by departure day (click a day)' : 'Cheapest points outbound, by day (click a day)', outCal, useAllCal)
      + strip('Cheapest points return, by day', retCal, useAllCal);

    const visibleOptions = selectedDay ? r.options.filter(o => o.depart === selectedDay || o.return === selectedDay) : r.options;
    const visibleAlts = selectedDay ? r.alternatives.filter(a => a.depart === selectedDay || a.return === selectedDay) : r.alternatives;
    const visibleUnfunded = selectedDay ? (r.unfundedAwards || []).filter(u => u.depart === selectedDay || u.return === selectedDay) : (r.unfundedAwards || []);

    const dayBar = selectedDay
      ? `<div class="fd-daybar"><span>Filtering results to <strong>${esc(dayFmt(selectedDay))}</strong></span><div class="btnrow" style="margin:0"><button type="button" class="btn small primary" data-fd="pick-opt" data-depart="${esc(selectedDay)}" data-ret="" data-prog="${esc(q.programs?.[0] || '')}">Pick exact flights on ${esc(shortDay(selectedDay))}</button><button type="button" class="btn small ghost" data-fd="clear-day">Show all dates</button></div></div>`
      : '';

    const tips = r.advice.tips.map(t => `<li><b>${esc(t.title)}.</b> ${esc(t.text)}${t.payWith ? ` <span class="muted">${esc(t.payWith)}.</span>` : ''}</li>`).join('');
    const insights = r.insights.map(i => `<li>${esc(i.text)}</li>`).join('');
    const alts = visibleAlts.length ? `<div class="card fd-know"><h3>Other dates on points</h3><ul class="fd-alts">${visibleAlts.map(a => `<li><b>${esc(dayFmt(a.depart))}${a.return ? ` – ${esc(dayFmt(a.return))}` : ''}</b> · ${fmt(a.points)} pts + ${money(a.outOfPocketUsd)} · ${esc([...new Set(a.legs.map(l => l.programName))].join(' + '))} <button type="button" class="btn small ghost" data-fd="pick-opt" data-depart="${esc(a.depart)}" data-ret="${esc(a.return || '')}" data-prog="${esc(a.legs[0]?.program || '')}">Exact flights</button></li>`).join('')}</ul></div>` : '';
    const unfundedBlock = showUnfunded && visibleUnfunded.length
      ? `<div class="fd-unfunded"><div class="resultsbar"><div><h2>Available awards beyond your current wallet</h2><p>Exact award space found in this window with the points gap for each option.</p></div></div><div class="fd-unfunded-grid">${visibleUnfunded.slice(0, 6).map(u => unfundedCard(u, q)).join('')}</div></div>`
      : '';
    const filterTags = [
      ...(q.programs?.length ? [`Program: ${q.programs.join(', ')}`] : []),
      ...(q.airlines?.length ? [`Airline: ${q.airlines.join(', ')}`] : []),
      ...(q.nonstopOnly ? ['Nonstop only'] : [])
    ].join(' · ');
    const notes = [
      ...(r.walletEmpty ? ['Add your point balances under <em>Wallet</em> so PointPilot can work out what you can afford.'] : []),
      ...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search live award space.'] : []),
      ...r.dataStatus.warnings.map(esc)
    ];

    el('fdResults').innerHTML = `
      <div class="card fd-verdict"><div class="muted">${esc(q.originsText)} → ${esc(q.destinationLabel)} · ${esc(dayFmt(q.earliest))} – ${esc(dayFmt(q.latest))} · ${q.tripType === 'one-way' ? 'one way' : `about ${esc(q.nights)} nights`} · ${esc(q.cabin)} · ${esc(q.travelers)} traveler${q.travelers > 1 ? 's' : ''}${filterTags ? ` · ${esc(filterTags)}` : ''}</div>
        <h2>${esc(r.summary.headline)}</h2><p>${esc(r.summary.detail)}</p>${watchBlock(r)}</div>
      ${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      ${cal ? `<div class="card fd-know"><h3>Points prices across your dates</h3>${cal}<p class="muted">Click any day to filter results or open every flight on that date. Green is cheapest; dashed days need additional points or a different partner.</p></div>` : ''}
      ${dayBar}
      <div class="fd-options">${visibleOptions.length ? visibleOptions.map((o, i) => optionCard(o, i, q, r.options.indexOf(o))).join('') : (selectedDay ? `<div class="card empty"><strong>No top summary option departs on ${esc(dayFmt(selectedDay))}</strong>Open exact flights on this day to see every available departure and program.</div>` : '')}</div>
      ${unfundedBlock}
      ${alts}
      ${insights || tips ? `<div class="card fd-know"><h3>What to know for this trip</h3>${insights ? `<ul>${insights}</ul>` : ''}${tips ? `<ul>${tips}</ul>` : ''}<p class="muted">Strategy distilled from ${esc(r.advice.sources.join(', '))}. Confirm live space before transferring points.</p></div>` : ''}
      <p class="muted fd-meta">Checked ${fmt(r.counts.outbound + r.counts.return)} award options and ${fmt(r.counts.cashFares)} cached fares in ${(r.tookMs / 1000).toFixed(1)}s${r.dataStatus.googleCalls ? ` · ${r.dataStatus.googleCalls} live Google Flights check${r.dataStatus.googleCalls > 1 ? 's' : ''}` : ''}. <button type="button" class="btn small ghost" data-fd="advanced">Open full Exact &amp; Multi-City view</button></p>`;
  }

  async function createWatch(r, target, quiet) {
    if (watchExists(r.query)) return;
    const q = r.query;
    const alert = await api('/api/alerts', { method: 'POST', body: { kind: 'plan', origins: q.originsText, destination: q.destinationText, earliest: q.earliest, latest: q.latest, tripType: q.tripType, nights: q.nights || undefined, nightsFlex: q.nights ? q.nightsFlex : undefined, cabin: q.cabin, travelers: q.travelers, nonstopOnly: q.nonstopOnly, targetCashUsd: target || undefined,
      title: `${q.destinationLabel} · ${new Date(`${q.earliest}T00:00:00`).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })} · ${q.cabin}` } });
    state.alerts.unshift(alert);
    renderAlerts(); renderKPIs();
    toast(quiet ? 'Nothing great yet — PointPilot will check daily and notify you.' : 'Watching this trip. You will be notified when a good option appears.');
  }

  async function runFlights(token, bypassCache = false) {
    if (el('fdSeatProduct')?.value) {
      handoffToExact({ runNow: true });
      return;
    }
    const body = { ...tripBody(bypassCache), destination: el('fdDestination').value.trim() };
    if (!body.destination) { el('fdMessage').textContent = 'Enter where you want to go.'; el('fdDestination').focus(); return; }
    el('fdMessage').textContent = bypassCache ? 'Refreshing live award space and fares…' : 'Checking award space, transfer options and cash fares…';
    const r = await api('/api/finder/search', { method: 'POST', body, signal: token.signal });
    if (!guard.isCurrent(token)) return;
    last = r; selectedDay = null;
    try { localStorage.setItem('pp.finder', JSON.stringify(body)); } catch { /* storage unavailable */ }
    if (r.watch.suggested && el('fdAutoWatch').checked) await createWatch(r, r.watch.targetCashUsd, true).catch(e => toast(e.message));
    renderFlights(r);
  }

  // ---------- stopover ----------
  function renderStopover(r) {
    const q = r.query;
    const d = r.direct;
    const diff = x => (x.extraPoints == null ? '' : x.extraPoints <= 0 ? '<span class="tag">NO EXTRA POINTS</span>' : `<span class="tag muted">+${fmt(x.extraPoints)} pts vs. direct</span>`);
    const head = `<div class="card fd-verdict"><div class="muted">${esc(q.originsText)} → stopover → ${esc(q.destinationLabel)} · ${esc(dayFmt(q.earliest))} – ${esc(dayFmt(q.latest))} · ${esc(q.cabin)} · ${esc(q.travelers)} traveler${q.travelers > 1 ? 's' : ''}</div>
      <h2>${r.results.length ? `${r.results.length} stopover trip${r.results.length > 1 ? 's' : ''} your points can cover.` : 'No stopover trip is bookable with your points in this window.'}</h2>
      <p>${d ? `Going straight there and back costs ${fmt(d.points)} points + ${money(d.feesUsd)}. ` : 'No direct round trip on points was found to compare against. '}${r.results.length ? 'Each card adds a second city on the way out.' : 'Try another month, a named stopover city, or a different cabin.'}</p></div>`;
    const notes = [...(r.walletEmpty ? ['Add your point balances under <em>Wallet</em> first.'] : []), ...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search live award space.'] : []), ...r.dataStatus.warnings.map(esc)];
    el('fdResults').innerHTML = `${head}${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      <div class="fd-options">${r.results.map((x, i) => `<article class="card fd-opt${i === 0 ? ' best' : ''}"><div class="fd-opt-head"><h3>${esc(x.stopNights)} nights in ${esc(x.city)}, then ${esc(x.stayNights)} in ${esc(q.destinationLabel.split(',')[0])}</h3>${diff(x)}</div>
        <div class="fd-big">${fmt(x.points)} pts <small>+ ${money(x.feesUsd)}</small></div><div class="muted fd-sub">worth about ${money(x.effectiveCostUsd)} all-in at your point values${x.extraCostUsd != null ? ` · ${x.extraCostUsd <= 0 ? `${money(-x.extraCostUsd)} less` : `${money(x.extraCostUsd)} more`} than direct` : ''}</div>
        ${x.legs.map(l => legRow(l, q.travelers)).join('')}${planHtml(x.plan)}
        ${x.singleAward ? `<div class="note">${esc(x.singleAward)}</div>` : ''}
        ${x.warnings.length ? `<div class="fd-warn">${x.warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
        <div class="btnrow"><button type="button" class="btn small${i === 0 ? ' primary' : ''}" data-fd="book-stopover" data-stop="${i}">How to Book</button>${[...new Map(x.legs.filter(l => l.bookUrl).map(l => [l.bookUrl, l])).values()].map(l => link(l.bookUrl, `Open ${l.programName}`)).join('')}</div></article>`).join('')}</div>
      <p class="muted fd-meta">Checked ${fmt(r.searched)} stopover cit${r.searched === 1 ? 'y' : 'ies'} in ${(r.tookMs / 1000).toFixed(1)}s${r.unfunded ? ` · ${r.unfunded} more have seats your points cannot cover` : ''}. Each flight is a separate award: book the hardest-to-find seat first.</p>`;
  }

  async function runStopover(token, bypassCache = false) {
    const body = { ...tripBody(bypassCache), destination: el('fdDestination').value.trim(), stopover: el('fdStopCity').value.trim() || undefined, stopNights: Number(el('fdStopNights').value) };
    delete body.tripType;
    if (!body.destination) { el('fdMessage').textContent = 'Enter your main destination.'; el('fdDestination').focus(); return; }
    el('fdMessage').textContent = bypassCache ? 'Refreshing live stopover awards…' : 'Building stopover trips…';
    const r = await api('/api/finder/stopover', { method: 'POST', body, signal: token.signal });
    if (guard.isCurrent(token)) { lastStopover = r; renderStopover(r); }
  }

  // ---------- hotels ----------
  function hotelRow(h, idx) {
    const stars = [h.stars ? `${h.stars}★` : '', h.rating ? `${h.rating.toFixed(1)} rating` : '', h.michelinKeys ? `${h.michelinKeys} MICHELIN Key${h.michelinKeys > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
    const tag = { points: '<span class="tag">USE POINTS</span>', mix: '<span class="tag brand">POINTS + CASH</span>', cash: '<span class="tag muted">PAY CASH</span>', short: '<span class="tag warn">NOT ENOUGH POINTS</span>' }[h.verdict];
    const extraTags = [
      h.roomType === 'suite' ? '<span class="tag brand">SUITE</span>' : '',
      h.valueRatio != null && h.valueRatio >= 1.5 ? `<span class="tag">${h.valueRatio.toFixed(1)}× VALUE</span>` : '',
      h.cashDateEstimated ? '<span class="tag muted" title="Matched to Google Hotels cash rate for your anchor date">NEARBY-DATE CASH</span>' : '',
      h.shortfallPoints > 0 ? `<span class="tag warn">SHORT ${fmt(h.shortfallPoints)} PTS</span>` : ''
    ].filter(Boolean).join(' ');
    const why = h.verdict === 'points' ? (h.savingsUsd != null ? `Saves about ${money(h.savingsUsd)} against cash${h.cpp != null ? ` (${h.cpp.toFixed(1)}¢/pt)` : ''}` : 'No cash rate known to compare')
      : h.verdict === 'mix' ? `Points cover ${h.mix.pointsNights} of ${h.nights} nights (${fmt(h.mix.points)} pts)${h.mix.cashUsd != null ? `; the rest is about ${money(h.mix.cashUsd)}` : ''}`
        : h.verdict === 'cash' ? (h.affordable ? `Cash is cheaper than your points are worth here${h.cpp != null ? ` (${h.cpp.toFixed(1)}¢/pt)` : ''}` : 'Your points cannot cover this stay') : 'Your points cannot cover this stay';
    const pay = h.verdict === 'points' && h.plan.length ? `<div class="muted">${h.plan.map(s => (s.direct ? `Use ${fmt(s.fromPoints)} ${esc(s.toName)} points you hold` : `Transfer ${fmt(s.fromPoints)} ${esc(s.fromName)} → ${esc(s.toName)}`)).join(' · ')}</div>` : '';
    return `<div class="fd-hotel"><div><h4>${esc(h.name)} ${tag} ${extraTags}</h4><div class="muted">${esc(h.programName)}${h.category ? ` · category ${esc(h.category)}` : ''}${stars ? ` · ${esc(stars)}` : ''} · ${esc(dayFmt(h.checkIn))} – ${esc(dayFmt(h.checkOut))}</div><div>${esc(why)}</div>${pay}</div>
      <div class="fd-price"><b>${fmt(h.points)} pts</b>${h.estimated ? 'estimated · ' : ''}${fmt(h.pointsPerNight)}/night${h.cashUsd != null ? `<br>or ${h.cashDateEstimated ? '≈' : ''}${money(h.cashUsd)} cash` : ''}</div>
      <div class="btnrow"><button type="button" class="btn small${h.verdict === 'points' ? ' primary' : ''}" data-fd="book-hotel" data-hotel="${idx}">How to Book</button>${link(h.bookUrl, `Open ${h.programName}`)}${link(h.cashUrl, 'See cash rates')}</div></div>`;
  }

  function renderHotels(r) {
    const q = r.query;
    const watching = state.alerts.some(a => a.kind === 'hotel' && a.query?.destination === q.destination && a.query?.checkIn === q.checkIn);
    const notes = [...(r.walletEmpty ? ['Add your point balances under <em>Wallet</em> so PointPilot can work out what you can afford.'] : []),
      ...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search live award rooms.'] : []),
      ...(r.dataStatus.google === 'not-configured' ? ['Add a SerpApi key under <em>Settings</em> to compare cash rates.'] : []), ...r.dataStatus.warnings.map(esc)];
    const know = [...r.insights.map(esc), ...r.tips.map(t => `<b>${esc(t.title)}.</b> ${esc(t.text)}`)];
    const filterInfo = [q.roomType !== 'standard' ? `${q.roomType} rooms` : '', q.programs?.length ? q.programs.join(', ') : '', q.hotelName ? `“${q.hotelName}”` : ''].filter(Boolean).join(' · ');
    el('fdResults').innerHTML = `
      <div class="card fd-verdict"><div class="muted">${esc(q.destination)} · ${esc(dayFmt(q.checkIn))} – ${esc(dayFmt(q.checkOut))} · ${esc(q.nights)} night${q.nights > 1 ? 's' : ''}${q.flexDays ? ` · ± ${esc(q.flexDays)} days` : ''} · one room${filterInfo ? ` · ${esc(filterInfo)}` : ''}</div>
        <h2>${esc(r.summary.headline)}</h2><p>${esc(r.summary.detail)}</p>
        <div class="fd-watch${watching ? ' on' : ''}">${watching ? '<div><b>🔔 Watching this stay.</b> You will be notified when an award room you can fund appears.</div><button type="button" class="btn small ghost" data-fd="alerts">Manage alerts</button>' : `<div><b>${r.watch.suggested ? 'No award room you can fund yet.' : 'Want a better rate?'}</b> PointPilot can keep checking and notify you when new award rooms appear.</div><button type="button" class="btn primary small" data-fd="watch-hotel">🔔 Watch this stay</button>`}</div></div>
      ${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      ${r.hotels.length ? `<div class="card fd-list"><h3>Award rooms (${esc(q.rank || 'balanced')} rank)</h3>${r.hotels.map((h, idx) => hotelRow(h, idx)).join('')}</div>` : ''}
      ${r.cashDeals.length ? `<div class="card fd-list"><h3>Cheapest well-rated cash stays</h3>${r.cashDeals.map(c => `<div class="fd-hotel"><div><h4>${esc(c.name)}</h4><div class="muted">${[c.stars ? `${c.stars}★` : '', c.rating ? `${c.rating.toFixed(1)} rating${c.reviews ? ` (${fmt(c.reviews)} reviews)` : ''}` : ''].filter(Boolean).map(esc).join(' · ')}</div></div><div class="fd-price"><b>${money(c.totalUsd)}</b>${money(c.perNightUsd)}/night</div><div class="btnrow">${link(c.url, 'See on Google Hotels')}</div></div>`).join('')}</div>` : ''}
      ${know.length ? `<div class="card fd-know"><h3>What to know for this stay</h3><ul>${know.map(k => `<li>${k}</li>`).join('')}</ul></div>` : ''}
      <p class="muted fd-meta">Checked ${fmt(r.counts.awardRooms)} award rooms and ${fmt(r.counts.cashOffers)} cash rates in ${(r.tookMs / 1000).toFixed(1)}s. <button type="button" class="btn small ghost" data-fd="advanced">Multi-room &amp; stay plan in Exact Search</button></p>`;
  }

  async function runHotels(token, bypassCache = false) {
    const prog = el('fdHotelProgram')?.value || '';
    const hotelName = el('fdHotelName')?.value.trim() || '';
    const body = {
      destination: el('fdDestination').value.trim(), checkIn: el('fdCheckIn').value,
      nights: Number(el('fdNights').value), flexDays: Number(el('fdHotelFlex').value),
      roomType: el('fdHotelRoomType')?.value || 'standard',
      rank: el('fdHotelRank')?.value || 'balanced',
      ...(prog ? { programs: [prog] } : {}),
      ...(hotelName ? { hotelName } : {}),
      ...(bypassCache ? { bypassCache: true } : {})
    };
    if (!body.destination) { el('fdMessage').textContent = 'Enter a city.'; el('fdDestination').focus(); return; }
    el('fdMessage').textContent = bypassCache ? 'Refreshing live hotel awards and cash rates…' : 'Checking award rooms and cash rates…';
    const r = await api('/api/finder/hotels', { method: 'POST', body, signal: token.signal });
    if (!guard.isCurrent(token)) return;
    lastHotels = r;
    renderHotels(r);
  }

  // ---------- Deals & Explore hub: opportunities + explore anywhere ----------
  function renderHubOpportunities(items) {
    const bonuses = items.filter(o => o.kind === 'bonus');
    const buys = items.filter(o => o.kind === 'buy' && o.rating !== 'poor');
    const expiries = items.filter(o => o.kind === 'expiry');
    const activeCount = bonuses.length + buys.length;
    if (el('navBonusBadge')) { el('navBonusBadge').textContent = String(activeCount); el('navBonusBadge').hidden = !activeCount; }

    // Compact 1-line strip on Search home screen
    if (el('fdOpps')) {
      if (activeCount > 0) {
        const preview = bonuses.slice(0, 2).map(b => b.title).join(' · ') || buys[0].title;
        el('fdOpps').innerHTML = `<div class="card fd-opps-bar"><div><span class="tag">LIVE DEALS</span> <strong>${activeCount} active opportunit${activeCount === 1 ? 'y' : 'ies'} for your points:</strong> <span class="muted">${esc(preview)}</span></div><button type="button" class="btn small" data-open-hub="opps">View in Deals &amp; Explore</button></div>`;
      } else {
        el('fdOpps').innerHTML = '';
      }
    }

    const feed = el('hubOppsFeed');
    if (!feed) return;
    if (!bonuses.length && !buys.length && !expiries.length) {
      feed.innerHTML = `<div class="card empty"><strong>No active transfer bonuses or alerts for your current wallet</strong>Add your bank, airline, and hotel balances under <em>Wallet</em> to surface transfer bonuses you can use, or save buy-points promos under <em>Wallet → Buy Offers</em>.<div class="btnrow"><button type="button" class="btn primary small" data-hub-goto="wallet">Open Wallet</button><button type="button" class="btn small" data-hub-goto="explore">Explore Anywhere</button></div></div>`;
      return;
    }
    const bonusTarget = id => {
      const m = String(id || '').match(/^bonus:[^:]+:([^:]+):/);
      return m ? m[1] : '';
    };
    const section = (title, list, render) => list.length ? `<div class="hub-section"><h3>${title} <span class="tag muted">${list.length}</span></h3><div class="hub-opps-grid">${list.map(render).join('')}</div></div>` : '';
    feed.innerHTML =
      section('Active transfer bonuses for your bank points', bonuses, b => {
        const to = bonusTarget(b.id);
        return `<article class="card hub-opp-card"><div class="hub-opp-head"><span class="tag">TRANSFER BONUS</span>${b.ends ? `<span class="muted" style="font-size:12px">Ends ${esc(dayFmt(b.ends))}</span>` : ''}</div><h4>${esc(b.title)}</h4><p>${esc(b.text)}</p>${to ? `<div class="btnrow"><button type="button" class="btn small primary" data-bonus-search="${esc(to)}">Search awards with this bonus →</button></div>` : ''}</article>`;
      })
      + section('Good buy-points promotions', buys, o => `<article class="card hub-opp-card"><div class="hub-opp-head"><span class="tag brand">${o.rating === 'great' ? 'GREAT BUY' : 'GOOD BUY'}</span>${o.ends ? `<span class="muted" style="font-size:12px">Ends ${esc(dayFmt(o.ends))}</span>` : ''}</div><h4>${esc(o.title)}</h4><p>${esc(o.text)}</p><div class="btnrow">${o.url ? link(o.url, 'Official offer page', 'primary') : ''}<button type="button" class="btn small ghost" data-hub-goto="wallet-buy">Manage buy offers</button></div></article>`)
      + section('Points expiring within 90 days', expiries, e => `<article class="card hub-opp-card"><div class="hub-opp-head"><span class="tag warn">EXPIRING</span>${e.ends ? `<span class="muted" style="font-size:12px">${esc(dayFmt(e.ends))}</span>` : ''}</div><h4>${esc(e.title)}</h4><p>${esc(e.text)}</p><div class="btnrow"><button type="button" class="btn small" data-hub-goto="wallet-exp">View in Wallet</button></div></article>`);
  }

  async function loadOpportunities() {
    try {
      const { opportunities } = await api('/api/opportunities');
      renderHubOpportunities(opportunities || []);
    } catch { /* optional panel */ }
  }

  function renderExplore(r) {
    const q = r.query;
    const head = `<div class="card fd-verdict"><div class="muted">From ${esc(q.originsText)} · ${esc(dayFmt(q.earliest))} – ${esc(dayFmt(q.latest))} · ${q.tripType === 'one-way' ? 'one way' : `about ${esc(q.nights)} nights`} · ${esc(q.cabin)} · ${esc(q.travelers)} traveler${q.travelers > 1 ? 's' : ''}</div>
      <h2>${r.results.length ? `Your points reach ${r.results.length} of ${r.searched} destinations checked.` : 'No destination is bookable with your points in this window.'}</h2>
      <p>${r.results.length ? 'Cheapest first, counting your points at your own values plus fees. Pick one to inspect every way to pay.' : 'Try another month, a different region or cabin, or add balances under Wallet.'}</p></div>`;
    const notes = [...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search live award space.'] : []), ...r.dataStatus.warnings.map(esc)];
    el('exResults').innerHTML = `${head}${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      <div class="fd-grid">${r.results.map((x, i) => `<button type="button" class="card fd-dest" data-dest="${esc(x.destination)}" data-i="${i}"><span class="muted">${esc(x.regionLabel)}</span><b>${esc(x.label)}</b>
        <span class="fd-big">${fmt(x.points)} pts <small>+ ${money(x.feesUsd)}</small></span>
        <span class="muted">${esc(shortDay(x.depart))}${x.return ? ` – ${esc(shortDay(x.return))}` : ''} · ${esc(x.programs.join(' + '))}${x.nonstop ? ' · nonstop' : ''}</span>
        ${x.cpp != null ? `<span><span class="tag${x.cpp >= 1.5 ? '' : ' muted'}">${x.cpp.toFixed(1)}¢/pt</span> <span class="muted">vs ${money(x.cashUsd)} cash</span></span>` : ''}</button>`).join('')}</div>
      <p class="muted fd-meta">Checked ${fmt(r.searched)} destinations in ${(r.tookMs / 1000).toFixed(1)}s${r.unfunded ? ` · ${r.unfunded} more have award seats your points cannot cover` : ''}.</p>`;
  }

  async function runExplore() {
    const token = exploreGuard.next();
    const [nights, nightsFlex] = el('exLength').value.split(':').map(Number);
    const prog = el('exProgram')?.value || '';
    const body = {
      origins: el('exOrigins').value.trim(), ...windowFromValue(el('exWhen').value),
      tripType: nights ? 'round-trip' : 'one-way', ...(nights ? { nights, nightsFlex } : {}),
      cabin: el('exCabin').value, travelers: Number(el('exTravelers').value),
      nonstopOnly: el('exNonstop').checked, region: el('exRegion').value,
      ...(prog ? { programs: [prog] } : {})
    };
    busy(el('exSearch'), true, 'Exploring…');
    el('exMessage').textContent = 'Checking award space across destinations… this can take up to 20 seconds.';
    try {
      const r = await api('/api/finder/explore', { method: 'POST', body, signal: token.signal });
      if (exploreGuard.isCurrent(token)) { renderExplore(r); el('exMessage').textContent = ''; }
    } catch (e) {
      if (e?.name !== 'AbortError' && exploreGuard.isCurrent(token)) el('exMessage').textContent = e.message;
    } finally { if (exploreGuard.isCurrent(token)) busy(el('exSearch'), false); }
  }

  // ---------- events ----------
  async function run(bypassCache = false) {
    const token = guard.next();
    busy(el('fdSearch'), true, bypassCache ? 'Refreshing…' : 'Searching…');
    if (el('fdForceRefresh')) el('fdForceRefresh').disabled = true;
    try {
      await { flights: runFlights, hotels: runHotels, stopover: runStopover }[mode](token, bypassCache);
      if (guard.isCurrent(token) && !/^Enter/.test(el('fdMessage').textContent)) el('fdMessage').textContent = '';
    } catch (e) {
      if (e?.name === 'AbortError' || !guard.isCurrent(token)) return;
      el('fdMessage').textContent = e.message;
    } finally {
      if (guard.isCurrent(token)) {
        busy(el('fdSearch'), false);
        if (el('fdForceRefresh')) el('fdForceRefresh').disabled = false;
      }
    }
  }

  el('fdOpps').addEventListener('click', e => {
    const b = e.target.closest('[data-open-hub]');
    if (b) showView('hub-deals', { tab: b.dataset.openHub });
  });

  if (el('hubOppsFeed')) {
    el('hubOppsFeed').addEventListener('click', e => {
      const bonusBtn = e.target.closest('[data-bonus-search]');
      if (bonusBtn) {
        const target = bonusBtn.dataset.bonusSearch;
        const isHotel = state.programs?.find(p => p.id === target)?.kind === 'hotel';
        setMode(isHotel ? 'hotels' : 'flights');
        if (isHotel && el('fdHotelProgram')) el('fdHotelProgram').value = target;
        else if (!isHotel && el('fdProgram')) el('fdProgram').value = target;
        showView('finder');
        el('fdDestination')?.focus();
        toast(`${isHotel ? 'Hotel chain' : 'Program'} filter set to match your transfer bonus — enter a ${isHotel ? 'city' : 'destination'} to search.`);
        return;
      }
      const go = e.target.closest('[data-hub-goto]')?.dataset.hubGoto;
      if (go === 'wallet') showView('wallet', { tab: 'balances' });
      else if (go === 'wallet-buy') showView('wallet', { tab: 'buy' });
      else if (go === 'wallet-exp') showView('wallet', { tab: 'expirations' });
      else if (go === 'explore') showView('hub-deals', { tab: 'explore' });
    });
  }

  if (el('exResults')) {
    el('exResults').addEventListener('click', e => {
      const dest = e.target.closest('[data-dest]');
      if (!dest) return;
      el('fdOrigins').value = el('exOrigins').value.trim();
      el('fdDestination').value = dest.dataset.dest;
      el('fdWhen').value = el('exWhen').value;
      el('fdLength').value = el('exLength').value;
      el('fdCabin').value = el('exCabin').value;
      el('fdTravelers').value = el('exTravelers').value;
      el('fdNonstop').checked = el('exNonstop').checked;
      if (el('fdProgram') && el('exProgram')) el('fdProgram').value = el('exProgram').value;
      setMode('flights');
      showView('finder');
      window.scrollTo({ top: 0 });
      run(false);
    });
  }

  el('fdResults').addEventListener('click', async e => {
    const dayBtn = e.target.closest('[data-fd-day]');
    if (dayBtn && last) {
      selectedDay = selectedDay === dayBtn.dataset.fdDay ? null : dayBtn.dataset.fdDay;
      renderFlights(last);
      return;
    }
    const actionBtn = e.target.closest('[data-fd]');
    const action = actionBtn?.dataset.fd;
    if (!action) return;
    if (action === 'clear-day' && last) { selectedDay = null; renderFlights(last); return; }
    if (action === 'alerts') return showView('alerts');
    if (action === 'explore') {
      if (el('exOrigins') && el('fdOrigins').value.trim()) el('exOrigins').value = el('fdOrigins').value.trim();
      if (el('exCabin')) el('exCabin').value = el('fdCabin').value;
      if (el('exTravelers')) el('exTravelers').value = el('fdTravelers').value;
      showView('hub-deals', { tab: 'explore' });
      return runExplore();
    }
    if (action === 'pick-opt') {
      handoffToExact({ depart: actionBtn.dataset.depart || null, ret: actionBtn.dataset.ret || null, program: actionBtn.dataset.prog || null, runNow: true });
      return;
    }
    if (action === 'book-guide' && last) {
      const o = last.options[Number(actionBtn.dataset.opt)];
      if (o && window.PPBookingGuide) window.PPBookingGuide.open({ kind: 'flight', travelers: last.query.travelers, cabin: last.query.cabin, legs: o.legs, plan: o.plan }, actionBtn);
      return;
    }
    if (action === 'book-stopover' && lastStopover) {
      const x = lastStopover.results[Number(actionBtn.dataset.stop)];
      if (x && window.PPBookingGuide) window.PPBookingGuide.open({ kind: 'flight', travelers: lastStopover.query.travelers, cabin: lastStopover.query.cabin, legs: x.legs, plan: x.plan }, actionBtn);
      return;
    }
    if (action === 'book-hotel' && lastHotels) {
      const h = lastHotels.hotels[Number(actionBtn.dataset.hotel)];
      if (h && window.PPBookingGuide) window.PPBookingGuide.open({ kind: 'hotel', hotel: h, plan: h.plan || [] }, actionBtn);
      return;
    }
    try {
      if (action === 'advanced') {
        handoffToExact({ depart: last?.best?.depart || null, ret: last?.best?.return || null, runNow: false });
        return;
      }
      if (action === 'booked' && last) {
        const o = last.options[Number(actionBtn.dataset.opt)];
        const legs = o.legs.filter(l => l.pay === 'points');
        for (const l of legs) {
          if (state.alerts.some(a => a.kind === 'rebook' && a.query?.origins === l.origin && a.query?.destination === l.destination && a.query?.departDate === l.date && a.program === l.program)) continue;
          state.alerts.unshift(await api('/api/alerts', { method: 'POST', body: { kind: 'rebook', program: l.program, origin: l.origin, destination: l.destination, date: l.date, cabin: last.query.cabin, travelers: last.query.travelers, paidPoints: l.pointsPerTraveler, paidTaxes: l.taxesPerTraveler || 0, title: `Booked ${l.origin}→${l.destination} ${shortDay(l.date)} · ${l.programName}` } }));
        }
        renderAlerts(); renderKPIs();
        return toast(`Watching ${legs.length} booked flight${legs.length > 1 ? 's' : ''}. You will be notified if the points price drops.`);
      }
      if (action === 'watch' && last) { await createWatch(last, Number(el('fdTarget').value) || null, false); renderFlights(last); }
      if (action === 'watch-hotel' && lastHotels) {
        const q = lastHotels.query;
        const alert = await api('/api/alerts', { method: 'POST', body: { kind: 'hotel', destination: q.destination, checkIn: q.checkIn, checkOut: q.checkOut, flexDays: q.flexDays, roomType: q.roomType || 'standard', title: `${q.destination} stay · ${shortDay(q.checkIn)}` } });
        state.alerts.unshift(alert); renderAlerts(); renderKPIs(); renderHotels(lastHotels);
        toast('Watching this stay.');
      }
    } catch (err) { toast(err.message); }
  });

  el('fdSearch').onclick = () => run(false);
  if (el('fdForceRefresh')) el('fdForceRefresh').onclick = () => run(true);
  if (el('exSearch')) el('exSearch').onclick = () => runExplore();
  if (el('fdSeatProduct')) {
    el('fdSeatProduct').addEventListener('change', () => {
      const p = productOf?.(el('fdSeatProduct').value);
      if (p) el('fdCabin').value = p.cabin;
    });
  }
  document.querySelectorAll('[data-fdmode]').forEach(b => { b.onclick = () => { if (b.dataset.fdmode !== 'exact') el('fdResults').innerHTML = ''; setMode(b.dataset.fdmode); }; });
  el('view-finder').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('#fdOrigins, #fdDestination, #fdAirline, #fdHotelName') && !document.querySelector('#placeSuggestList:not([hidden])')) run(false); });
  el('fdWhen').onchange = () => { el('fdCustom').hidden = el('fdWhen').value !== 'custom'; };

  // ---------- boot ----------
  fillMonthOptions(el('fdWhen'));
  fillMonthOptions(el('exWhen'));
  const start = new Date(); start.setDate(start.getDate() + 60);
  const end = new Date(start); end.setDate(end.getDate() + 30);
  el('fdEarliest').value = iso(start); el('fdLatest').value = iso(end); el('fdCheckIn').value = iso(start);
  try {
    const saved = JSON.parse(localStorage.getItem('pp.finder') || 'null');
    if (saved) { el('fdOrigins').value = saved.origins || ''; el('fdCabin').value = saved.cabin || 'economy'; el('fdTravelers').value = String(saved.travelers || 1); }
  } catch { /* ignore */ }
  setMode('flights');
  api('/api/settings').then(s => {
    if (!el('fdOrigins').value && s.homeAirports) el('fdOrigins').value = s.homeAirports;
    if (el('exOrigins') && !el('exOrigins').value && s.homeAirports) el('exOrigins').value = s.homeAirports;
  }).catch(() => {});
  loadOpportunities();
  syncOnboarding();

  window.PPFinder = { setMode, syncOnboarding, loadOpportunities };
})();
