'use strict';
/* global api, esc, fmt, money, toast, busy, state, showView, renderAlerts, renderKPIs, safeUrl, runSearch, t12, dur, plusDays, seatChip, productOf */
// Unified Search (Flights / Hotels / Stopover / Exact handoff), Scannable Rows, Instant Filter Chips,
// Seats.aero-style Dates × Programs Calendar Matrix, Deals & Explore hub, and Quick Setup.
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
  let flightView = 'list';      // 'list' | 'matrix'
  let matrixDir = 'outbound';   // 'outbound' | 'return'
  let flightFilter = { scope: 'funded', bank: '', program: '', nonstop: false, lowFees: false, fullCabin: false, sort: 'value' };
  let hotelFilter = { scope: 'all', bank: '', chain: '', suiteOnly: false, sort: 'balanced' };
  const expandedRows = new Set();
  const expandedHotels = new Set();
  let onboardingDismissed = false;
  try { onboardingDismissed = sessionStorage.getItem('pp.onboarding.dismissed') === '1'; } catch { /* ignore */ }

  const BANK_LABELS = {
    chase: 'Chase', amex: 'Amex', capitalone: 'CapOne', citi: 'Citi',
    bilt: 'Bilt', wellsfargo: 'Wells Fargo', brex: 'Brex', ramp: 'Ramp'
  };
  const CHAIN_LABELS = {
    hyatt: 'Hyatt', hilton: 'Hilton', marriott: 'Marriott', ihg: 'IHG',
    choice: 'Choice', wyndham: 'Wyndham', accor: 'Accor', iprefer: 'I Prefer'
  };
  const MODES = {
    flights: { title: 'Search awards & cash', intro: 'Compare points, points + cash, and cash fares across flexible windows or exact flights.', button: 'Search', dest: 'To', placeholder: 'Tokyo, Italy, LIS…' },
    hotels: { title: 'Search hotel awards & cash', intro: 'Compare award rooms by chain, room type, or property against cash rates and your point values.', button: 'Find stays', dest: 'City', placeholder: 'Tokyo, Paris, Maui…' },
    stopover: { title: 'Two places for the price of one', intro: 'Add a few nights in a second city on the way out. PointPilot builds the three awards and compares against going direct.', button: 'Build trips', dest: 'To (main destination)', placeholder: 'Rome, Tokyo, Cape Town…' }
  };
  const iso = d => d.toISOString().slice(0, 10);
  const dayFmt = x => (x ? new Date(`${x}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : '');
  const shortDay = x => new Date(`${x}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const shortPts = n => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : fmt(n));
  const link = (url, text, cls = '') => (safeUrl(url) ? `<a class="btn small ${cls}" href="${esc(url)}" target="_blank" rel="noreferrer">${esc(text)} ↗</a>` : '');
  const bankLabel = id => BANK_LABELS[id] || id;
  const shortProgram = name => String(name || '').replace(/^(Air Canada |United |American Airlines |Alaska Airlines |Delta |Air France\/KLM |British Airways |Qatar Airways |Avianca |Singapore Airlines |Virgin Atlantic |Cathay Pacific |Turkish Airlines |Japan Airlines |Qantas |EVA Air |Thai Airways |Southwest |Aeromexico |Virgin Australia |Copa |Ethiopian |Saudia |World of |Hilton |Marriott |IHG |Choice |Wyndham |Accor )/i, '').trim() || name;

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

  function syncFilterCount() {
    const badge = el('fdFilterCount');
    if (!badge) return;
    let count = 0;
    if (mode === 'hotels') {
      if (el('fdHotelProgram')?.value) count++;
      if (el('fdHotelRoomType')?.value && el('fdHotelRoomType').value !== 'standard') count++;
      if (el('fdHotelName')?.value.trim()) count++;
      if (el('fdHotelRank')?.value && el('fdHotelRank').value !== 'balanced') count++;
    } else {
      if (el('fdProgram')?.value) count++;
      if (el('fdAirline')?.value.trim()) count++;
      if (mode === 'flights' && el('fdSeatProduct')?.value) count++;
      if (el('fdNonstop')?.checked) count++;
      if (mode === 'flights' && el('fdShowUnfunded')?.checked) count++;
    }
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }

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
    el('fdTitle').textContent = m.title;
    if (el('fdIntro')) el('fdIntro').textContent = m.intro;
    el('fdSearchLabel').textContent = m.button;
    el('fdDestinationLabel').textContent = m.dest;
    el('fdDestination').placeholder = m.placeholder;
    el('fdOneWayOption').disabled = mode === 'stopover';
    if (mode === 'stopover' && el('fdLength').value === '0:0') el('fdLength').value = '7:2';
    el('fdMessage').textContent = '';
    syncFilterCount();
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

  // ---------- shared leg & plan renderers ----------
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
    if (!plan?.length) return '';
    const step = s => (s.buy ? `Buy ${fmt(s.toPoints)} ${esc(s.toName)} miles at ${esc(s.priceCents)}¢ each (${money(s.costUsd)})`
      : s.direct ? `Use ${fmt(s.fromPoints)} ${esc(s.toName)} points you already hold`
        : `Transfer ${fmt(s.fromPoints)} ${esc(s.fromName)} → ${fmt(s.toPoints)} ${esc(s.toName)}${s.bonusPct ? ` <span class="tag">+${esc(s.bonusPct)}% BONUS</span>` : ''}${s.days ? ` <span class="muted">(~${esc(s.days)} day${s.days === 1 ? '' : 's'})</span>` : s.days === 0 ? ' <span class="muted">(usually instant)</span>' : ''}`);
    return `<div class="fd-plan"><b>How to pay</b><ol>${plan.map(s => `<li>${step(s)}</li>`).join('')}</ol></div>`;
  }

  // ---------- Phase 4: flights — scannable rows, filter chips & calendar matrix ----------
  const watchExists = q => state.alerts.find(a => a.kind === 'plan' && a.query?.destination === q.destinationText && a.query?.earliest === q.earliest && a.query?.latest === q.latest && a.query?.cabin === q.cabin);

  function allFlightDeals(r) {
    const funded = r.deals?.length ? r.deals : (r.options || []).filter(o => o.type !== 'cash');
    const unfunded = r.unfundedAwards || [];
    return { funded, unfunded };
  }

  function dealById(r, id) {
    if (!r || !id) return null;
    const { funded, unfunded } = allFlightDeals(r);
    return funded.find(o => o.id === id) || unfunded.find(o => o.id === id) || (r.options || []).find(o => o.id === id) || null;
  }

  function dealDuration(o) {
    const mins = (o.legs || []).map(l => l.durationMin).filter(n => n != null);
    return mins.length ? mins.reduce((a, b) => a + b, 0) : Infinity;
  }

  function dealBestSeat(o) {
    const scores = (o.legs || []).map(l => l.seatScore).filter(n => n != null);
    return scores.length ? Math.max(...scores) : -1;
  }

  function isNonstopDeal(o) {
    const ptsLegs = (o.legs || []).filter(l => l.pay === 'points');
    return ptsLegs.length > 0 && ptsLegs.every(l => l.direct === true || l.stops === 0);
  }

  function isFullCabinDeal(o) {
    return (o.legs || []).every(l => l.mixedCabinPct == null || l.mixedCabinPct >= 100);
  }

  function filterAndSortFlights(r) {
    const { funded, unfunded } = allFlightDeals(r);
    const pool = flightFilter.scope === 'all' ? [...funded, ...unfunded] : funded.slice();
    const out = pool.filter(o => {
      if (selectedDay && o.depart !== selectedDay && o.return !== selectedDay) return false;
      if (flightFilter.program && !(o.legs || []).some(l => l.program === flightFilter.program)) return false;
      if (flightFilter.bank) {
        const banks = new Set([...(o.fundingBanks || []), ...(o.transferBanks || [])]);
        if (!banks.has(flightFilter.bank)) return false;
      }
      if (flightFilter.nonstop && !isNonstopDeal(o)) return false;
      if (flightFilter.lowFees && (o.taxesUsd ?? Infinity) >= 150 * (r.query?.travelers || 1)) return false;
      if (flightFilter.fullCabin && !isFullCabinDeal(o)) return false;
      return true;
    });
    const cmp = {
      value: (a, b) => Number(a.type === 'unfunded') - Number(b.type === 'unfunded') || (a.effectiveCostUsd ?? Infinity) - (b.effectiveCostUsd ?? Infinity) || (a.points || 0) - (b.points || 0),
      points: (a, b) => Number(a.type === 'unfunded') - Number(b.type === 'unfunded') || (a.points || Infinity) - (b.points || Infinity) || (a.taxesUsd ?? Infinity) - (b.taxesUsd ?? Infinity),
      fees: (a, b) => Number(a.type === 'unfunded') - Number(b.type === 'unfunded') || (a.outOfPocketUsd ?? Infinity) - (b.outOfPocketUsd ?? Infinity) || (a.points || 0) - (b.points || 0),
      seat: (a, b) => dealBestSeat(b) - dealBestSeat(a) || Number(a.type === 'unfunded') - Number(b.type === 'unfunded') || (a.effectiveCostUsd ?? Infinity) - (b.effectiveCostUsd ?? Infinity),
      duration: (a, b) => dealDuration(a) - dealDuration(b) || Number(a.type === 'unfunded') - Number(b.type === 'unfunded') || (a.effectiveCostUsd ?? Infinity) - (b.effectiveCostUsd ?? Infinity)
    };
    out.sort(cmp[flightFilter.sort] || cmp.value);
    return out;
  }

  function flightVerdictPill(o) {
    if (o.type === 'unfunded') {
      const gap = o.shortfallPoints > 0 ? `SHORT ${shortPts(o.shortfallPoints)}` : 'NEEDS PARTNER';
      return `<span class="vpill short">${esc(gap)}${o.cpp != null ? ` · ${o.cpp.toFixed(1)}¢/pt` : ''}</span>`;
    }
    const v = o.verdict || (o.cpp >= 2 ? 'great' : o.cpp >= 1.4 ? 'good' : 'points');
    const cppTxt = o.cpp != null ? `${o.cpp.toFixed(1)}¢/pt` : '';
    const saveTxt = o.savingsUsd != null && o.savingsUsd > 0 ? `Save ${money(o.savingsUsd)}` : '';
    if (v === 'great') return `<span class="vpill great">GREAT${cppTxt ? ` · ${cppTxt}` : ''}${saveTxt ? ` · ${saveTxt}` : ''}</span>`;
    if (v === 'good') return `<span class="vpill good">GOOD${cppTxt ? ` · ${cppTxt}` : ''}${saveTxt ? ` · ${saveTxt}` : ''}</span>`;
    if (v === 'cash') return `<span class="vpill cash">CASH BETTER${cppTxt ? ` · ${cppTxt}` : ''}</span>`;
    return `<span class="vpill points">${o.type === 'buy' ? 'BUY MILES' : 'POINTS'}${cppTxt ? ` · ${cppTxt}` : ''}</span>`;
  }

  function flightBankPills(o) {
    if (o.type === 'unfunded') {
      const pills = [];
      if (o.shortfallPoints > 0) pills.push(`<span class="bank-pill short">Short ${shortPts(o.shortfallPoints)} pts</span>`);
      for (const b of (o.transferBanks || []).slice(0, 3)) pills.push(`<span class="bank-pill">${esc(bankLabel(b))}</span>`);
      if (!pills.length) pills.push('<span class="bank-pill">Direct airline only</span>');
      return pills.join('');
    }
    const pills = [];
    const seen = new Set();
    for (const s of o.plan || []) {
      if (s.buy) {
        pills.push(`<span class="bank-pill short">Buy ${shortPts(s.toPoints)} mi</span>`);
      } else if (s.direct) {
        if (!seen.has(`direct:${s.to}`)) {
          seen.add(`direct:${s.to}`);
          pills.push('<span class="bank-pill direct">Held directly</span>');
        }
      } else {
        const key = `${s.from}:${s.bonusPct || 0}`;
        if (!seen.has(key)) {
          seen.add(key);
          const lbl = bankLabel(s.from) || s.fromName;
          pills.push(`<span class="bank-pill${s.bonusPct ? ' bonus' : ''}">${esc(lbl)}${s.bonusPct ? ` +${s.bonusPct}%` : ''}</span>`);
        }
      }
    }
    if (!pills.length && o.transferBanks?.length) {
      for (const b of o.transferBanks.slice(0, 3)) pills.push(`<span class="bank-pill">${esc(bankLabel(b))}</span>`);
    }
    return pills.join('');
  }

  function renderFlightRow(o, idx, q) {
    const isUnfunded = o.type === 'unfunded';
    const isOpen = expandedRows.has(o.id);
    const ptsLegs = (o.legs || []).filter(l => l.pay === 'points');
    const first = ptsLegs[0] || o.legs[0];
    const second = o.legs.length > 1 ? o.legs[o.legs.length - 1] : null;
    const route = first ? `${esc(first.origin)} ${second && second.origin === first.destination ? '⇄' : '→'} ${esc(first.destination)}` : '';
    const dateSpan = o.return ? `${shortDay(o.depart)} – ${shortDay(o.return)}` : dayFmt(o.depart);
    const legSummary = l => {
      if (!l) return '';
      const stopTxt = l.stops === 0 || l.direct === true ? 'Nonstop' : l.stops > 0 ? `${l.stops} stop${l.stops > 1 ? 's' : ''}` : l.direct === false ? '1+ stops' : '';
      const timeTxt = l.departTime && l.arriveTime ? `${t12(l.departTime)}–${t12(l.arriveTime)}${plusDays(l.arriveDayOffset)}` : '';
      const durTxt = l.durationMin ? dur(l.durationMin) : '';
      return [timeTxt, durTxt, stopTxt].filter(Boolean).join(' · ');
    };
    const outSummary = legSummary(first);
    const retSummary = second && second !== first && second.pay === 'points' ? legSummary(second) : '';
    const progNames = [...new Set(ptsLegs.map(l => shortProgram(l.programName)))].join(' + ') || 'Points';
    const specialTags = [
      idx === 0 && !isUnfunded ? '<span class="tag">BEST VALUE</span>' : '',
      o.variant === 'lowfee' ? `<span class="tag">LOW FEES (-${money(o.feesSavedUsd)})</span>` : '',
      o.type === 'positioned' ? `<span class="tag brand">VIA ${esc(o.gateway)}</span>` : '',
      o.type === 'mixed' ? '<span class="tag brand">POINTS + CASH</span>' : '',
      o.type === 'buy' ? '<span class="tag warn">BUY MILES</span>' : ''
    ].filter(Boolean).join('');
    const metaChips = [
      first?.airlines ? `<span>${esc(first.airlines)}</span>` : '',
      first?.seatProduct ? seatChip({ type: first.seatProduct, score: first.seatScore }) : '',
      first?.aircraft ? `<span class="tag muted">${esc(first.aircraft)}</span>` : '',
      ptsLegs.some(l => l.mixedCabinPct && l.mixedCabinPct < 100) ? `<span class="flag">MIXED CABIN</span>` : '',
      ptsLegs.some(l => l.seats != null && l.seats <= 2) ? `<span class="tag warn">${Math.min(...ptsLegs.map(l => l.seats).filter(n => n != null))} left</span>` : ''
    ].filter(Boolean).join('');

    const costLine = o.type === 'buy'
      ? `${money(o.cashUsd)}`
      : `${fmt(o.points)} <small>pts + ${money(o.outOfPocketUsd)}</small>`;
    const subCost = isUnfunded
      ? (o.reachable ? `Short ${fmt(o.shortfallPoints)} pts in wallet` : 'No matching bank in wallet')
      : o.type === 'buy'
        ? `Buy ${fmt(o.pointsBought)} mi · fees incl.`
        : `≈ ${money(o.effectiveCostUsd)} all-in value${o.taxesEstimated ? ' · est. fees' : ''}`;
    const ctaBtn = isUnfunded
      ? `<button type="button" class="btn small" data-fd="pick-opt" data-depart="${esc(o.depart || '')}" data-ret="${esc(o.return || '')}" data-prog="${esc(first?.program || '')}">Inspect</button>`
      : `<button type="button" class="btn small${idx === 0 ? ' primary' : ''}" data-fd="book-guide" data-deal-id="${esc(o.id)}">How to Book</button>`;

    const seenUrls = new Set();
    const extLinks = (o.legs || []).map(l => {
      if (!l.bookUrl || seenUrls.has(l.bookUrl)) return '';
      seenUrls.add(l.bookUrl);
      return link(l.bookUrl, l.pay === 'points' ? `Open ${shortProgram(l.programName)}` : 'Google Flights');
    }).join('');
    const shortfallNote = isUnfunded && o.programs?.length
      ? `<div class="muted" style="font-size:12.5px">${o.programs.map(p => p.shortfall <= 0 ? `${esc(p.programName)} covered` : p.reachable ? `Short ${fmt(p.shortfall)} ${esc(p.programName)} pts` : `Needs ${fmt(p.needed)} ${esc(p.programName)}${p.transferPartners?.length ? ` (transfers from ${esc(p.transferPartners.slice(0, 3).join(', '))})` : ''}`).join(' · ')}</div>`
      : '';

    return `<article class="award-row${idx === 0 && !isUnfunded ? ' top-pick' : ''}${isUnfunded ? ' unfunded' : ''}${isOpen ? ' open' : ''}" data-row-id="${esc(o.id)}">
      <div class="award-row-main" data-toggle-row="${esc(o.id)}">
        <div class="ar-route">
          <div class="ar-top"><span>${route}</span><span class="muted" style="font-weight:500;font-size:13px">${esc(dateSpan)}</span>${specialTags}</div>
          ${outSummary ? `<div class="ar-times"><span>${outSummary}</span>${retSummary ? `<span class="muted">· Ret: ${retSummary}</span>` : ''}</div>` : ''}
          ${metaChips ? `<div class="ar-meta">${metaChips}</div>` : ''}
        </div>
        <div class="ar-prog">
          <div class="ar-prog-name">${esc(progNames)}</div>
          <div class="ar-pills">${flightBankPills(o)}</div>
        </div>
        <div class="ar-right">
          <div class="ar-cost">
            <div class="ar-pts">${costLine}</div>
            ${flightVerdictPill(o)}
            <div class="ar-sub">${esc(subCost)}</div>
          </div>
          <div class="ar-cta">${ctaBtn}<span class="ar-chev" aria-hidden="true">▾</span></div>
        </div>
      </div>
      <div class="award-detail"${isOpen ? '' : ' hidden'}>
        ${shortfallNote}
        ${(o.legs || []).map(l => legRow(l, q.travelers)).join('')}
        ${planHtml(o.plan)}
        ${o.warnings?.length ? `<div class="fd-warn">${o.warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
        <div class="btnrow">
          ${!isUnfunded ? `<button type="button" class="btn small primary" data-fd="book-guide" data-deal-id="${esc(o.id)}">How to Book</button>` : ''}
          ${extLinks}
          ${first ? `<button type="button" class="btn small" data-fd="pick-opt" data-depart="${esc(o.depart || '')}" data-ret="${esc(o.return || '')}" data-prog="${esc(first.program || '')}">Pick exact flights</button>` : ''}
          ${!isUnfunded && o.type !== 'buy' ? `<button type="button" class="btn small ghost" data-fd="booked-deal" data-deal-id="${esc(o.id)}">I booked this — track drops</button>` : ''}
        </div>
      </div>
    </article>`;
  }

  function renderBenchmarkBar(r) {
    const q = r.query;
    const best = r.best;
    const cash = r.cashBenchmark;
    const existing = watchExists(q);
    const hasMatrix = (r.matrix?.rows?.length || 0) > 0;
    const cls = best?.verdict === 'great' ? ' great' : best?.type === 'cash' ? ' cash' : '';
    const filterTags = [
      ...(q.programs?.length ? [`Program: ${q.programs.join(', ')}`] : []),
      ...(q.airlines?.length ? [`Airline: ${q.airlines.join(', ')}`] : []),
      ...(q.nonstopOnly ? ['Nonstop'] : [])
    ].join(' · ');

    let headlineHtml = `<strong>${esc(r.summary.headline)}</strong>`;
    if (best && best.type !== 'cash') {
      const mainCost = best.type === 'buy' ? `${money(best.cashUsd)} (buy miles)` : `${fmt(best.points)} pts + ${money(best.outOfPocketUsd)}`;
      const cashCmp = cash ? `<span class="fd-bench-cash">vs ${money(cash.totalUsd)} cash${cash.bookUrl ? ` <a href="${esc(cash.bookUrl)}" target="_blank" rel="noreferrer">↗</a>` : ''}</span>` : '';
      headlineHtml = `<strong>${mainCost}</strong>${cashCmp}${flightVerdictPill(best)}`;
    } else if (best?.type === 'cash') {
      const cashLink = cash?.bookUrl ? ` <a href="${esc(cash.bookUrl)}" target="_blank" rel="noreferrer">Google Flights ↗</a>` : '';
      headlineHtml = `<strong>Pay cash: ${money(best.effectiveCostUsd)}</strong><span class="vpill cash">CASH WINS</span>${cashLink}`;
    }

    const viewToggle = hasMatrix
      ? `<div class="seg" role="group" aria-label="Result view"><button type="button" class="seg${flightView === 'list' ? ' active' : ''}" data-fdview="list" aria-pressed="${flightView === 'list'}">List</button><button type="button" class="seg${flightView === 'matrix' ? ' active' : ''}" data-fdview="matrix" aria-pressed="${flightView === 'matrix'}">Calendar Grid</button></div>`
      : '';
    const watchControl = existing
      ? `<button type="button" class="btn small ghost" data-fd="alerts">✓ Watching</button>`
      : `<div class="fd-watch-inline"><input id="fdTarget" type="number" min="1" step="25" value="${esc(r.watch.targetCashUsd ?? '')}" placeholder="Cash $" aria-label="Target cash price per person"><button type="button" class="btn small primary" data-fd="watch">🔔 Watch</button></div>`;

    return `<div class="card fd-bench${cls}">
      <div class="fd-bench-main">
        <div class="fd-bench-eyebrow"><span>${esc(q.originsText)} → ${esc(q.destinationLabel)} · ${esc(shortDay(q.earliest))} – ${esc(shortDay(q.latest))} · ${q.tripType === 'one-way' ? 'One way' : `~${esc(q.nights)}n`} · ${esc(q.cabin)} · ${esc(q.travelers)} pax${filterTags ? ` · ${esc(filterTags)}` : ''}</span></div>
        <div class="fd-bench-line">${headlineHtml}</div>
        <div class="fd-bench-sub">${esc(r.summary.detail)}</div>
      </div>
      <div class="fd-bench-actions">${viewToggle}${watchControl}</div>
    </div>`;
  }

  function renderFlightChipBar(r) {
    const { funded, unfunded } = allFlightDeals(r);
    const allItems = [...funded, ...unfunded];
    const bankSet = new Set();
    for (const o of allItems) {
      for (const b of [...(o.fundingBanks || []), ...(o.transferBanks || [])]) if (BANK_LABELS[b]) bankSet.add(b);
    }
    for (const p of r.matrix?.programs || []) {
      for (const b of p.transferBanks || []) if (BANK_LABELS[b]) bankSet.add(b);
    }
    const banks = Object.keys(BANK_LABELS).filter(b => bankSet.has(b));
    const chip = (label, attrs, active, extraCls = '') =>
      `<button type="button" class="fchip${active ? ' active' : ''}${extraCls ? ` ${extraCls}` : ''}" ${attrs} aria-pressed="${active}">${label}</button>`;

    const scopeChips = [
      chip(`Bookable Now (${funded.length})`, 'data-fchip="scope" data-val="funded"', flightFilter.scope === 'funded'),
      unfunded.length ? chip(`All Space (${funded.length + unfunded.length})`, 'data-fchip="scope" data-val="all"', flightFilter.scope === 'all') : ''
    ].filter(Boolean).join('');

    const bankChips = banks.length
      ? `<span class="chip-sep" aria-hidden="true"></span>${banks.map(b => chip(`<span class="dot-sm"></span>${esc(BANK_LABELS[b])}`, `data-fchip="bank" data-val="${esc(b)}"`, flightFilter.bank === b, `bank-${b}`)).join('')}`
      : '';

    const quickChips = `<span class="chip-sep" aria-hidden="true"></span>${chip('Nonstop', 'data-fchip="nonstop"', flightFilter.nonstop)}${chip(`Fees &lt; $${150 * (r.query?.travelers || 1)}`, 'data-fchip="lowFees"', flightFilter.lowFees)}${chip('100% Cabin', 'data-fchip="fullCabin"', flightFilter.fullCabin)}`;

    const clearChips = (selectedDay || flightFilter.program || flightFilter.bank || flightFilter.nonstop || flightFilter.lowFees || flightFilter.fullCabin)
      ? `<button type="button" class="fchip" data-fchip="reset">Reset filters ×</button>`
      : '';

    const sortHtml = flightView === 'list'
      ? `<label class="chip-sort">Sort <select id="fdListSort" data-fsort="flights"><option value="value"${flightFilter.sort === 'value' ? ' selected' : ''}>Best Value</option><option value="points"${flightFilter.sort === 'points' ? ' selected' : ''}>Fewest Points</option><option value="fees"${flightFilter.sort === 'fees' ? ' selected' : ''}>Lowest Fees</option><option value="seat"${flightFilter.sort === 'seat' ? ' selected' : ''}>Best Seat</option><option value="duration"${flightFilter.sort === 'duration' ? ' selected' : ''}>Shortest Time</option></select></label>`
      : '';

    return `<div class="chip-bar" id="fdChipBar"><div class="chip-group">${scopeChips}${bankChips}${quickChips}${clearChips}</div>${sortHtml}</div>`;
  }

  function renderMatrixView(r) {
    const isReturn = matrixDir === 'return' && r.matrix?.return?.rows?.length;
    const grid = isReturn ? r.matrix.return : r.matrix;
    if (!grid?.rows?.length || !grid?.programs?.length) {
      return '<div class="card empty" style="margin-top:10px"><strong>No calendar grid data in this window</strong>Try expanding dates, removing a program filter, or refreshing live availability.</div>';
    }
    const progs = grid.programs.filter(p => {
      if (flightFilter.bank && !(p.transferBanks || []).includes(flightFilter.bank)) return false;
      if (flightFilter.scope === 'funded' && !p.hasFunded) return false;
      return true;
    });
    const visibleProgs = progs.length ? progs : grid.programs;
    let lowest = Infinity;
    for (const row of grid.rows) {
      for (const p of visibleProgs) {
        const c = row.cells[p.id];
        if (!c) continue;
        if (flightFilter.nonstop && !c.direct) continue;
        if (flightFilter.scope === 'funded' && !c.fundable) continue;
        if (c.points < lowest) lowest = c.points;
      }
    }
    const dirToggle = r.matrix?.return?.rows?.length
      ? `<div class="seg" role="group" aria-label="Matrix direction"><button type="button" class="seg${!isReturn ? ' active' : ''}" data-mdir="outbound">Outbound</button><button type="button" class="seg${isReturn ? ' active' : ''}" data-mdir="return">Return</button></div>`
      : '';
    const thead = `<tr><th class="m-date">Date</th>${visibleProgs.map(p => {
      const bankHint = (p.transferBanks || []).slice(0, 2).map(bankLabel).join(', ');
      return `<th>${esc(shortProgram(p.name))}${bankHint ? `<small>${esc(bankHint)}</small>` : ''}</th>`;
    }).join('')}</tr>`;

    const tbody = grid.rows.map(row => {
      const cells = visibleProgs.map(p => {
        const c = row.cells[p.id];
        if (!c || (flightFilter.nonstop && !c.direct) || (flightFilter.scope === 'funded' && !c.fundable)) {
          return '<td><span class="matrix-empty">—</span></td>';
        }
        const isLow = c.points === lowest;
        const isSel = selectedDay === row.date && flightFilter.program === p.id;
        const cls = `matrix-cell${isLow ? ' low' : ''}${!c.fundable ? ' unfunded' : ''}${isSel ? ' selected' : ''}`;
        const sub = `${c.feesUsd != null ? money(c.feesUsd) : 'fees?'}${c.direct ? ' · NS' : ''}`;
        return `<td><button type="button" class="${cls}" data-mcell-date="${esc(row.date)}" data-mcell-prog="${esc(p.id)}" title="${esc(p.name)} on ${esc(dayFmt(row.date))}: ${fmt(c.points)} pts + ${c.feesUsd != null ? money(c.feesUsd) : 'unknown fees'}${c.direct ? ' · Nonstop' : ''}${c.fundable ? '' : ' · Exceeds wallet'}"><b>${shortPts(c.points)}</b><span>${esc(sub)}</span></button></td>`;
      }).join('');
      return `<tr><td class="m-date">${esc(dayFmt(row.date))}</td>${cells}</tr>`;
    }).join('');

    return `<div class="card matrix-card">
      <div class="matrix-head">
        <div><strong>Dates × Programs availability</strong> <span class="muted">· Click any cell to filter that date &amp; program. Green = lowest points; dashed = beyond wallet; NS = nonstop.</span></div>
        ${dirToggle}
      </div>
      <div class="matrix-wrap"><table class="matrix-table"><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>
    </div>`;
  }

  function strip(title, days, allowUnfundedStyle) {
    if (days.length < 2) return '';
    const low = Math.min(...days.map(d => d.points));
    return `<div><div class="muted" style="font-size:11.5px;font-weight:600">${esc(title)}</div><div class="fd-strip">${days.map(d => {
      const sel = selectedDay === d.date;
      const un = allowUnfundedStyle && d.reachable === false;
      const cls = `fd-day${d.points === low ? ' low' : ''}${un ? ' unfunded' : ''}${sel ? ' selected' : ''}`;
      return `<button type="button" class="${cls}" data-fd-day="${esc(d.date)}" aria-pressed="${sel}" title="${esc(d.program)} · ${d.feesUsd != null ? `${money(d.feesUsd)} fees` : 'fees unknown'}${un ? ' · not in wallet' : ''}">${esc(shortDay(d.date))}<b>${shortPts(d.points)}</b></button>`;
    }).join('')}</div></div>`;
  }

  function renderFlights(r) {
    const q = r.query;
    const useAllCal = flightFilter.scope === 'all' || Boolean(q.includeUnfunded) || (!r.calendar.outbound.length && (r.calendar.allOutbound?.length > 0));
    const outCal = useAllCal ? (r.calendar.allOutbound || []) : (r.calendar.outbound || []);
    const cal = flightView === 'list' && outCal.length >= 2
      ? `<div class="card" style="padding:10px 14px;margin-top:10px">${strip(q.tripType === 'one-way' ? 'Cheapest points by day (click to filter)' : 'Cheapest outbound points by day (click to filter)', outCal, useAllCal)}</div>`
      : '';

    const activeSlice = selectedDay || flightFilter.program
      ? `<div class="fd-daybar"><span>Filtered to${selectedDay ? ` <strong>${esc(dayFmt(selectedDay))}</strong>` : ''}${flightFilter.program ? ` · <strong>${esc(shortProgram(state.programs?.find(p => p.id === flightFilter.program)?.name || flightFilter.program))}</strong>` : ''}</span><div class="btnrow" style="margin:0"><button type="button" class="btn small primary" data-fd="pick-opt" data-depart="${esc(selectedDay || '')}" data-ret="" data-prog="${esc(flightFilter.program || q.programs?.[0] || '')}">Pick exact flights</button><button type="button" class="btn small ghost" data-fd="clear-day">Clear selection</button></div></div>`
      : '';

    const rows = filterAndSortFlights(r);
    const listHtml = rows.length
      ? `<div class="card award-list"><div class="award-list-head"><span>Showing ${rows.length} award option${rows.length === 1 ? '' : 's'} · click a row for flight times &amp; transfer steps</span><span>Points &amp; value vs. cash</span></div>${rows.map((o, i) => renderFlightRow(o, i, q)).join('')}</div>`
      : `<div class="card empty" style="margin-top:10px"><strong>No award rows match these filters</strong>${flightFilter.scope === 'funded' && (r.unfundedAwards?.length > 0) ? 'Try switching to <em>All Space</em> above to inspect awards beyond your current wallet, or reset your filter chips.' : 'Try resetting filter chips, switching to Calendar Grid, or opening Exact Search.'}<div class="btnrow">${flightFilter.scope === 'funded' && (r.unfundedAwards?.length > 0) ? '<button type="button" class="btn small primary" data-fchip="scope" data-val="all">Show All Space</button>' : ''}<button type="button" class="btn small" data-fchip="reset">Reset filters</button><button type="button" class="btn small ghost" data-fd="explore">Explore other destinations</button></div></div>`;

    const mainContent = flightView === 'matrix' ? renderMatrixView(r) : `${cal}${activeSlice}${listHtml}`;

    const tipCount = (r.insights?.length || 0) + (r.advice?.tips?.length || 0);
    const tipsDrawer = tipCount
      ? `<details class="fd-drawer"><summary><span>Route tips &amp; transfer notes <span class="tag muted">${tipCount}</span></span><span class="muted" style="font-size:12px">Expand ▾</span></summary><div class="fd-drawer-body">${r.insights.length ? `<ul>${r.insights.map(i => `<li>${esc(i.text)}</li>`).join('')}</ul>` : ''}${r.advice.tips.length ? `<ul>${r.advice.tips.map(t => `<li><b>${esc(t.title)}.</b> ${esc(t.text)}${t.payWith ? ` <span class="muted">${esc(t.payWith)}.</span>` : ''}</li>`).join('')}</ul>` : ''}<p class="muted">Strategy distilled from ${esc(r.advice.sources.join(', '))}. Confirm space before transferring points.</p></div></details>`
      : '';

    const notes = [
      ...(r.walletEmpty ? ['Add your point balances under <em>Wallet</em> so PointPilot can highlight what you can book today.'] : []),
      ...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search award space.'] : []),
      ...r.dataStatus.warnings.map(esc)
    ];

    el('fdResults').innerHTML = `
      ${renderBenchmarkBar(r)}
      ${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      ${renderFlightChipBar(r)}
      ${mainContent}
      ${tipsDrawer}
      <p class="muted fd-meta">Checked ${fmt(r.counts.outbound + r.counts.return)} awards and ${fmt(r.counts.cashFares)} cached fares in ${(r.tookMs / 1000).toFixed(1)}s${r.dataStatus.googleCalls ? ` · ${r.dataStatus.googleCalls} live Google Flights check${r.dataStatus.googleCalls > 1 ? 's' : ''}` : ''}. <button type="button" class="btn small ghost" data-fd="advanced">Open Exact &amp; Multi-City</button> <button type="button" class="btn small ghost" data-fd="explore">Explore other destinations</button></p>`;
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
    last = r;
    selectedDay = null;
    expandedRows.clear();
    const { funded, unfunded } = allFlightDeals(r);
    const defaultScope = (body.includeUnfunded || (!funded.length && unfunded.length > 0)) ? 'all' : 'funded';
    flightFilter = { scope: defaultScope, bank: '', program: '', nonstop: false, lowFees: false, fullCabin: false, sort: 'value' };
    matrixDir = 'outbound';
    try { localStorage.setItem('pp.finder', JSON.stringify(body)); } catch { /* storage unavailable */ }
    if (r.watch.suggested && el('fdAutoWatch').checked) await createWatch(r, r.watch.targetCashUsd, true).catch(e => toast(e.message));
    renderFlights(r);
  }

  // ---------- stopover ----------
  function renderStopover(r) {
    const q = r.query;
    const d = r.direct;
    const diff = x => (x.extraPoints == null ? '' : x.extraPoints <= 0 ? '<span class="tag">NO EXTRA POINTS</span>' : `<span class="tag muted">+${fmt(x.extraPoints)} pts vs. direct</span>`);
    const head = `<div class="card fd-bench"><div class="fd-bench-main"><div class="fd-bench-eyebrow">${esc(q.originsText)} → stopover → ${esc(q.destinationLabel)} · ${esc(shortDay(q.earliest))} – ${esc(shortDay(q.latest))} · ${esc(q.cabin)} · ${esc(q.travelers)} pax</div>
      <div class="fd-bench-line"><strong>${r.results.length ? `${r.results.length} stopover trip${r.results.length > 1 ? 's' : ''} your points cover` : 'No bookable stopover found'}</strong></div>
      <div class="fd-bench-sub">${d ? `Direct round trip: ${fmt(d.points)} pts + ${money(d.feesUsd)}. ` : ''}${r.results.length ? 'Each card adds a second city on the way out.' : 'Try another month, a named stopover city, or a different cabin.'}</div></div></div>`;
    const notes = [...(r.walletEmpty ? ['Add your point balances under <em>Wallet</em> first.'] : []), ...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search award space.'] : []), ...r.dataStatus.warnings.map(esc)];
    el('fdResults').innerHTML = `${head}${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      <div class="fd-options">${r.results.map((x, i) => `<article class="card fd-opt${i === 0 ? ' best' : ''}"><div class="fd-opt-head"><h3>${esc(x.stopNights)} nights in ${esc(x.city)}, then ${esc(x.stayNights)} in ${esc(q.destinationLabel.split(',')[0])}</h3>${diff(x)}</div>
        <div class="fd-big">${fmt(x.points)} pts <small>+ ${money(x.feesUsd)}</small></div><div class="muted fd-sub">worth about ${money(x.effectiveCostUsd)} all-in at your point values${x.extraCostUsd != null ? ` · ${x.extraCostUsd <= 0 ? `${money(-x.extraCostUsd)} less` : `${money(x.extraCostUsd)} more`} than direct` : ''}</div>
        ${x.legs.map(l => legRow(l, q.travelers)).join('')}${planHtml(x.plan)}
        ${x.singleAward ? `<div class="note">${esc(x.singleAward)}</div>` : ''}
        ${x.warnings.length ? `<div class="fd-warn">${x.warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
        <div class="btnrow"><button type="button" class="btn small${i === 0 ? ' primary' : ''}" data-fd="book-stopover" data-stop="${i}">How to Book</button>${[...new Map(x.legs.filter(l => l.bookUrl).map(l => [l.bookUrl, l])).values()].map(l => link(l.bookUrl, `Open ${shortProgram(l.programName)}`)).join('')}</div></article>`).join('')}</div>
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

  // ---------- Phase 4: hotels — scannable rows & instant filter chips ----------
  function hotelVerdictPill(h) {
    const cppTxt = h.cpp != null ? `${h.cpp.toFixed(1)}¢/pt` : '';
    const saveTxt = h.savingsUsd != null && h.savingsUsd > 0 ? `Save ${money(h.savingsUsd)}` : '';
    if (h.verdict === 'points') {
      const great = h.valueTier === 'great' || (h.valueRatio != null && h.valueRatio >= 1.5);
      return `<span class="vpill ${great ? 'great' : 'good'}">${great ? 'GREAT' : 'USE POINTS'}${cppTxt ? ` · ${cppTxt}` : ''}${saveTxt ? ` · ${saveTxt}` : ''}</span>`;
    }
    if (h.verdict === 'mix') return `<span class="vpill good">POINTS + CASH (${h.mix.pointsNights}/${h.nights}n)</span>`;
    if (h.verdict === 'cash') return `<span class="vpill cash">PAY CASH${cppTxt ? ` · ${cppTxt}` : ''}</span>`;
    return `<span class="vpill short">${h.shortfallPoints > 0 ? `SHORT ${shortPts(h.shortfallPoints)}` : 'SHORT'}</span>`;
  }

  function hotelBankPills(h) {
    const pills = [];
    if (h.affordable && h.plan?.length) {
      const seen = new Set();
      for (const s of h.plan) {
        if (s.direct) {
          if (!seen.has('direct')) { seen.add('direct'); pills.push('<span class="bank-pill direct">Held directly</span>'); }
        } else if (!seen.has(s.from)) {
          seen.add(s.from);
          pills.push(`<span class="bank-pill">${esc(bankLabel(s.from) || s.fromName)}</span>`);
        }
      }
    } else {
      if (h.shortfallPoints > 0) pills.push(`<span class="bank-pill short">Short ${shortPts(h.shortfallPoints)} pts</span>`);
      for (const b of (h.transferBanks || []).slice(0, 3)) pills.push(`<span class="bank-pill">${esc(bankLabel(b))}</span>`);
    }
    if (h.roomType === 'suite') pills.push('<span class="tag brand">SUITE</span>');
    return pills.join('');
  }

  function filterAndSortHotels(r) {
    const list = (r.hotels || []).filter(h => {
      if (hotelFilter.scope === 'points' && h.verdict !== 'points') return false;
      if (hotelFilter.scope === 'bookable' && !h.affordable && h.verdict !== 'mix') return false;
      if (hotelFilter.suiteOnly && h.roomType !== 'suite') return false;
      if (hotelFilter.chain && h.program !== hotelFilter.chain) return false;
      if (hotelFilter.bank) {
        const banks = new Set([...(h.fundingBanks || []), ...(h.transferBanks || [])]);
        if (!banks.has(hotelFilter.bank)) return false;
      }
      return true;
    });
    const tier = h => (h.verdict === 'points' ? 0 : h.verdict === 'mix' ? 1 : h.verdict === 'cash' ? 2 : 3);
    const cmp = {
      balanced: (a, b) => tier(a) - tier(b) || (b.valueRatio ?? -1) * Math.log1p(Math.max(0, b.savingsUsd || 0)) - (a.valueRatio ?? -1) * Math.log1p(Math.max(0, a.savingsUsd || 0)) || a.points - b.points,
      value: (a, b) => (b.valueRatio ?? -Infinity) - (a.valueRatio ?? -Infinity) || (b.cpp ?? -Infinity) - (a.cpp ?? -Infinity) || a.points - b.points,
      points: (a, b) => Number(b.affordable) - Number(a.affordable) || a.points - b.points,
      savings: (a, b) => (b.savingsUsd ?? -Infinity) - (a.savingsUsd ?? -Infinity) || a.points - b.points,
      cash: (a, b) => (a.cashUsd ?? Infinity) - (b.cashUsd ?? Infinity) || a.points - b.points
    };
    list.sort(cmp[hotelFilter.sort] || cmp.balanced);
    return list;
  }

  function renderHotelRow(h, idx, rawIdx) {
    const isOpen = expandedHotels.has(h.id);
    const stars = [h.stars ? `${h.stars}★` : '', h.rating ? `${h.rating.toFixed(1)}★ rated` : '', h.michelinKeys ? `${h.michelinKeys} MICHELIN` : ''].filter(Boolean).join(' · ');
    const why = h.verdict === 'points'
      ? (h.savingsUsd != null ? `Saves about ${money(h.savingsUsd)} vs ${h.cashDateEstimated ? '≈' : ''}${money(h.cashUsd)} cash (${h.cpp?.toFixed(1) || '—'}¢/pt vs your ${h.valueCents}¢ value)` : 'No cash rate available for comparison')
      : h.verdict === 'mix'
        ? `Points cover ${h.mix.pointsNights} of ${h.nights} nights (${fmt(h.mix.points)} pts)${h.mix.cashUsd != null ? `; cash for ${h.mix.cashNights}n ≈ ${money(h.mix.cashUsd)}` : ''}`
        : h.verdict === 'cash'
          ? (h.affordable ? `Cash (${money(h.cashUsd)}) beats your points value (${money(h.pointsValueUsd)})` : 'Short on points — cash rate shown for comparison')
          : `Short ${fmt(h.shortfallPoints)} ${h.programName} points`;

    return `<article class="award-row${idx === 0 && h.verdict === 'points' ? ' top-pick' : ''}${!h.affordable ? ' unfunded' : ''}${isOpen ? ' open' : ''}">
      <div class="award-row-main" data-toggle-hotel="${esc(h.id)}">
        <div class="ar-route">
          <div class="ar-top"><span>${esc(h.name)}</span>${idx === 0 && h.verdict === 'points' ? '<span class="tag">BEST VALUE</span>' : ''}</div>
          <div class="ar-times"><span>${esc(shortDay(h.checkIn))} – ${esc(shortDay(h.checkOut))} (${h.nights}n)</span>${stars ? `<span class="muted">· ${esc(stars)}</span>` : ''}</div>
          <div class="ar-meta">${h.category ? `<span class="tag muted">Cat ${esc(h.category)}</span>` : ''}${h.cashDateEstimated ? '<span class="tag muted">Nearby-date cash</span>' : ''}${h.estimated ? '<span class="tag muted">Est. total</span>' : ''}</div>
        </div>
        <div class="ar-prog">
          <div class="ar-prog-name">${esc(h.programName)}</div>
          <div class="ar-pills">${hotelBankPills(h)}</div>
        </div>
        <div class="ar-right">
          <div class="ar-cost">
            <div class="ar-pts">${fmt(h.pointsPerNight)} <small>pts/n</small></div>
            ${hotelVerdictPill(h)}
            <div class="ar-sub">${fmt(h.points)} total${h.cashUsd != null ? ` · vs ${h.cashDateEstimated ? '≈' : ''}${money(h.cashUsd)} cash` : ''}</div>
          </div>
          <div class="ar-cta"><button type="button" class="btn small${h.verdict === 'points' ? ' primary' : ''}" data-fd="book-hotel" data-hotel="${rawIdx}">How to Book</button><span class="ar-chev" aria-hidden="true">▾</span></div>
        </div>
      </div>
      <div class="award-detail"${isOpen ? '' : ' hidden'}>
        <div style="font-size:13px">${esc(why)}</div>
        ${planHtml(h.plan)}
        <div class="btnrow">
          <button type="button" class="btn small primary" data-fd="book-hotel" data-hotel="${rawIdx}">How to Book</button>
          ${link(h.bookUrl, `Open ${shortProgram(h.programName)}`)}
          ${link(h.cashUrl, 'See cash rates')}
        </div>
      </div>
    </article>`;
  }

  function renderHotels(r) {
    const q = r.query;
    const watching = state.alerts.some(a => a.kind === 'hotel' && a.query?.destination === q.destination && a.query?.checkIn === q.checkIn);
    const notes = [...(r.walletEmpty ? ['Add your point balances under <em>Wallet</em> so PointPilot can show what you can cover.'] : []),
      ...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search award rooms.'] : []),
      ...(r.dataStatus.google === 'not-configured' ? ['Add a SerpApi key under <em>Settings</em> to compare cash rates.'] : []), ...r.dataStatus.warnings.map(esc)];

    const bp = r.bestPoints;
    const bc = r.bestCash;
    const benchCls = bp ? ' great' : bc ? ' cash' : '';
    const headlineHtml = bp
      ? `<strong>${esc(bp.name)} · ${fmt(bp.points)} pts</strong>${bp.cashUsd != null ? `<span class="fd-bench-cash">vs ${money(bp.cashUsd)} cash</span>` : ''}${hotelVerdictPill(bp)}`
      : `<strong>${esc(r.summary.headline)}</strong>`;

    const bench = `<div class="card fd-bench${benchCls}">
      <div class="fd-bench-main">
        <div class="fd-bench-eyebrow">${esc(q.destination)} · ${esc(shortDay(q.checkIn))} – ${esc(shortDay(q.checkOut))} · ${esc(q.nights)}n${q.flexDays ? ` · ±${esc(q.flexDays)}d` : ''}${q.roomType !== 'standard' ? ` · ${esc(q.roomType)}` : ''}</div>
        <div class="fd-bench-line">${headlineHtml}</div>
        <div class="fd-bench-sub">${esc(r.summary.detail)}</div>
      </div>
      <div class="fd-bench-actions">
        ${watching ? '<button type="button" class="btn small ghost" data-fd="alerts">✓ Watching</button>' : '<button type="button" class="btn small primary" data-fd="watch-hotel">🔔 Watch stay</button>'}
      </div>
    </div>`;

    const allHotels = r.hotels || [];
    const ptsCount = allHotels.filter(h => h.verdict === 'points').length;
    const bookableCount = allHotels.filter(h => h.affordable || h.verdict === 'mix').length;
    const hasSuites = allHotels.some(h => h.roomType === 'suite');
    const chains = [...new Set(allHotels.map(h => h.program))].filter(Boolean);
    const bankSet = new Set();
    for (const h of allHotels) for (const b of [...(h.fundingBanks || []), ...(h.transferBanks || [])]) if (BANK_LABELS[b]) bankSet.add(b);
    const banks = Object.keys(BANK_LABELS).filter(b => bankSet.has(b));
    const chip = (label, attrs, active, extraCls = '') =>
      `<button type="button" class="fchip${active ? ' active' : ''}${extraCls ? ` ${extraCls}` : ''}" ${attrs} aria-pressed="${active}">${label}</button>`;

    const chipBar = allHotels.length
      ? `<div class="chip-bar" id="fdHotelChipBar"><div class="chip-group">
          ${chip(`All (${allHotels.length})`, 'data-hchip="scope" data-val="all"', hotelFilter.scope === 'all')}
          ${ptsCount ? chip(`Use Points (${ptsCount})`, 'data-hchip="scope" data-val="points"', hotelFilter.scope === 'points') : ''}
          ${bookableCount ? chip(`Bookable (${bookableCount})`, 'data-hchip="scope" data-val="bookable"', hotelFilter.scope === 'bookable') : ''}
          ${hasSuites ? `<span class="chip-sep" aria-hidden="true"></span>${chip('Suites', 'data-hchip="suiteOnly"', hotelFilter.suiteOnly)}` : ''}
          ${banks.length ? `<span class="chip-sep" aria-hidden="true"></span>${banks.map(b => chip(`<span class="dot-sm"></span>${esc(BANK_LABELS[b])}`, `data-hchip="bank" data-val="${esc(b)}"`, hotelFilter.bank === b, `bank-${b}`)).join('')}` : ''}
          ${chains.length > 1 ? `<span class="chip-sep" aria-hidden="true"></span>${chains.map(c => chip(esc(CHAIN_LABELS[c] || c), `data-hchip="chain" data-val="${esc(c)}"`, hotelFilter.chain === c)).join('')}` : ''}
          ${(hotelFilter.scope !== 'all' || hotelFilter.bank || hotelFilter.chain || hotelFilter.suiteOnly) ? '<button type="button" class="fchip" data-hchip="reset">Reset ×</button>' : ''}
        </div>
        <label class="chip-sort">Sort <select id="fdHotelSort" data-fsort="hotels"><option value="balanced"${hotelFilter.sort === 'balanced' ? ' selected' : ''}>Balanced</option><option value="value"${hotelFilter.sort === 'value' ? ' selected' : ''}>Best Value</option><option value="points"${hotelFilter.sort === 'points' ? ' selected' : ''}>Fewest Points</option><option value="savings"${hotelFilter.sort === 'savings' ? ' selected' : ''}>Biggest Savings</option><option value="cash"${hotelFilter.sort === 'cash' ? ' selected' : ''}>Lowest Cash</option></select></label></div>`
      : '';

    const visible = filterAndSortHotels(r);
    const listHtml = visible.length
      ? `<div class="card award-list"><div class="award-list-head"><span>Showing ${visible.length} award hotel${visible.length === 1 ? '' : 's'} · click a row for transfer steps &amp; details</span><span>Points/night vs. cash</span></div>${visible.map((h, i) => renderHotelRow(h, i, allHotels.indexOf(h))).join('')}</div>`
      : (allHotels.length ? '<div class="card empty" style="margin-top:10px"><strong>No hotels match these filter chips</strong><div class="btnrow"><button type="button" class="btn small" data-hchip="reset">Reset filters</button></div></div>' : '');

    const cashDrawer = r.cashDeals.length
      ? `<details class="fd-drawer"><summary><span>Cheapest well-rated cash stays <span class="tag muted">${r.cashDeals.length}</span></span><span class="muted" style="font-size:12px">From ${money(r.cashDeals[0].totalUsd)} ▾</span></summary><div class="fd-drawer-body" style="padding:0">${r.cashDeals.map(c => `<div class="fd-hotel"><div><h4>${esc(c.name)}</h4><div class="muted">${[c.stars ? `${c.stars}★` : '', c.rating ? `${c.rating.toFixed(1)} rating${c.reviews ? ` (${fmt(c.reviews)} reviews)` : ''}` : ''].filter(Boolean).map(esc).join(' · ')}</div></div><div class="fd-price"><b>${money(c.totalUsd)}</b>${money(c.perNightUsd)}/night</div><div class="btnrow">${link(c.url, 'Google Hotels')}</div></div>`).join('')}</div></details>`
      : '';
    const know = [...r.insights.map(esc), ...r.tips.map(t => `<b>${esc(t.title)}.</b> ${esc(t.text)}`)];
    const tipsDrawer = know.length
      ? `<details class="fd-drawer"><summary><span>Stay notes &amp; hotel tips <span class="tag muted">${know.length}</span></span><span class="muted" style="font-size:12px">Expand ▾</span></summary><div class="fd-drawer-body"><ul>${know.map(k => `<li>${k}</li>`).join('')}</ul></div></details>`
      : '';

    el('fdResults').innerHTML = `
      ${bench}
      ${notes.length ? `<div class="note">${notes.join('<br>')}</div>` : ''}
      ${chipBar}
      ${listHtml}
      ${cashDrawer}
      ${tipsDrawer}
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
    expandedHotels.clear();
    hotelFilter = { scope: 'all', bank: '', chain: '', suiteOnly: false, sort: body.rank === 'cost' ? 'cash' : (body.rank || 'balanced') };
    renderHotels(r);
  }

  // ---------- Deals & Explore hub: opportunities + explore anywhere ----------
  function renderHubOpportunities(items) {
    const bonuses = items.filter(o => o.kind === 'bonus');
    const buys = items.filter(o => o.kind === 'buy' && o.rating !== 'poor');
    const expiries = items.filter(o => o.kind === 'expiry');
    const activeCount = bonuses.length + buys.length;
    if (el('navBonusBadge')) { el('navBonusBadge').textContent = String(activeCount); el('navBonusBadge').hidden = !activeCount; }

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
    const head = `<div class="card fd-bench"><div class="fd-bench-main"><div class="fd-bench-eyebrow">From ${esc(q.originsText)} · ${esc(shortDay(q.earliest))} – ${esc(shortDay(q.latest))} · ${q.tripType === 'one-way' ? 'One way' : `~${esc(q.nights)}n`} · ${esc(q.cabin)} · ${esc(q.travelers)} pax</div>
      <div class="fd-bench-line"><strong>${r.results.length ? `Your points reach ${r.results.length} of ${r.searched} destinations` : 'No bookable destination in this window'}</strong></div>
      <div class="fd-bench-sub">${r.results.length ? 'Cheapest first at your point values + fees. Click any destination to open full award rows.' : 'Try another month, region, or cabin, or add balances under Wallet.'}</div></div></div>`;
    const notes = [...(r.dataStatus.api === 'not-configured' ? ['Add a seats.aero key under <em>Settings</em> to search award space.'] : []), ...r.dataStatus.warnings.map(esc)];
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
        syncFilterCount();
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

  el('fdResults').addEventListener('change', e => {
    const sortSel = e.target.closest('[data-fsort]');
    if (!sortSel) return;
    if (sortSel.dataset.fsort === 'flights' && last) {
      flightFilter.sort = sortSel.value;
      renderFlights(last);
    } else if (sortSel.dataset.fsort === 'hotels' && lastHotels) {
      hotelFilter.sort = sortSel.value;
      renderHotels(lastHotels);
    }
  });

  el('fdResults').addEventListener('click', async e => {
    // View switcher: List vs Calendar Grid
    const viewBtn = e.target.closest('[data-fdview]');
    if (viewBtn && last) {
      flightView = viewBtn.dataset.fdview;
      renderFlights(last);
      return;
    }
    // Matrix direction toggle
    const dirBtn = e.target.closest('[data-mdir]');
    if (dirBtn && last) {
      matrixDir = dirBtn.dataset.mdir;
      renderFlights(last);
      return;
    }
    // Matrix cell click -> filter list to that date & program
    const mcell = e.target.closest('[data-mcell-date]');
    if (mcell && last) {
      selectedDay = mcell.dataset.mcellDate;
      flightFilter.program = mcell.dataset.mcellProg || '';
      if (mcell.classList.contains('unfunded')) flightFilter.scope = 'all';
      flightView = 'list';
      renderFlights(last);
      return;
    }
    // Instant flight filter chips
    const fchip = e.target.closest('[data-fchip]');
    if (fchip && last) {
      const k = fchip.dataset.fchip, v = fchip.dataset.val;
      if (k === 'scope') flightFilter.scope = v;
      else if (k === 'bank') flightFilter.bank = flightFilter.bank === v ? '' : v;
      else if (k === 'nonstop') flightFilter.nonstop = !flightFilter.nonstop;
      else if (k === 'lowFees') flightFilter.lowFees = !flightFilter.lowFees;
      else if (k === 'fullCabin') flightFilter.fullCabin = !flightFilter.fullCabin;
      else if (k === 'reset') {
        selectedDay = null;
        flightFilter = { ...flightFilter, bank: '', program: '', nonstop: false, lowFees: false, fullCabin: false };
      }
      renderFlights(last);
      return;
    }
    // Instant hotel filter chips
    const hchip = e.target.closest('[data-hchip]');
    if (hchip && lastHotels) {
      const k = hchip.dataset.hchip, v = hchip.dataset.val;
      if (k === 'scope') hotelFilter.scope = v;
      else if (k === 'bank') hotelFilter.bank = hotelFilter.bank === v ? '' : v;
      else if (k === 'chain') hotelFilter.chain = hotelFilter.chain === v ? '' : v;
      else if (k === 'suiteOnly') hotelFilter.suiteOnly = !hotelFilter.suiteOnly;
      else if (k === 'reset') hotelFilter = { ...hotelFilter, scope: 'all', bank: '', chain: '', suiteOnly: false };
      renderHotels(lastHotels);
      return;
    }
    // Date strip tile click
    const dayBtn = e.target.closest('[data-fd-day]');
    if (dayBtn && last) {
      selectedDay = selectedDay === dayBtn.dataset.fdDay ? null : dayBtn.dataset.fdDay;
      renderFlights(last);
      return;
    }
    // Explicit button actions take priority over row expand
    const actionBtn = e.target.closest('[data-fd]');
    const action = actionBtn?.dataset.fd;
    if (action) {
      if (action === 'clear-day' && last) { selectedDay = null; flightFilter.program = ''; renderFlights(last); return; }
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
      if ((action === 'book-deal' || action === 'book-guide') && last) {
        const o = actionBtn.dataset.dealId ? dealById(last, actionBtn.dataset.dealId) : last.options[Number(actionBtn.dataset.opt)];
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
        if ((action === 'booked-deal' || action === 'booked') && last) {
          const o = action === 'booked-deal' ? dealById(last, actionBtn.dataset.dealId) : last.options[Number(actionBtn.dataset.opt)];
          const legs = (o?.legs || []).filter(l => l.pay === 'points');
          for (const l of legs) {
            if (state.alerts.some(a => a.kind === 'rebook' && a.query?.origins === l.origin && a.query?.destination === l.destination && a.query?.departDate === l.date && a.program === l.program)) continue;
            state.alerts.unshift(await api('/api/alerts', { method: 'POST', body: { kind: 'rebook', program: l.program, origin: l.origin, destination: l.destination, date: l.date, cabin: last.query.cabin, travelers: last.query.travelers, paidPoints: l.pointsPerTraveler, paidTaxes: l.taxesPerTraveler || 0, title: `Booked ${l.origin}→${l.destination} ${shortDay(l.date)} · ${l.programName}` } }));
          }
          renderAlerts(); renderKPIs();
          return toast(`Watching ${legs.length} booked flight${legs.length > 1 ? 's' : ''}. You will be notified if the points price drops.`);
        }
        if (action === 'watch' && last) { await createWatch(last, Number(el('fdTarget')?.value) || null, false); renderFlights(last); return; }
        if (action === 'watch-hotel' && lastHotels) {
          const q = lastHotels.query;
          const alert = await api('/api/alerts', { method: 'POST', body: { kind: 'hotel', destination: q.destination, checkIn: q.checkIn, checkOut: q.checkOut, flexDays: q.flexDays, roomType: q.roomType || 'standard', title: `${q.destination} stay · ${shortDay(q.checkIn)}` } });
          state.alerts.unshift(alert); renderAlerts(); renderKPIs(); renderHotels(lastHotels);
          toast('Watching this stay.');
        }
      } catch (err) { toast(err.message); }
      return;
    }
    // Expand / collapse scannable row
    if (e.target.closest('a, button, select, input')) return;
    const rowToggle = e.target.closest('[data-toggle-row]');
    if (rowToggle && last) {
      const id = rowToggle.dataset.toggleRow;
      if (expandedRows.has(id)) expandedRows.delete(id); else expandedRows.add(id);
      renderFlights(last);
      return;
    }
    const hotelToggle = e.target.closest('[data-toggle-hotel]');
    if (hotelToggle && lastHotels) {
      const id = hotelToggle.dataset.toggleHotel;
      if (expandedHotels.has(id)) expandedHotels.delete(id); else expandedHotels.add(id);
      renderHotels(lastHotels);
    }
  });

  el('fdSearch').onclick = () => run(false);
  if (el('fdForceRefresh')) el('fdForceRefresh').onclick = () => run(true);
  if (el('exSearch')) el('exSearch').onclick = () => runExplore();
  if (el('fdMoreFilters')) {
    el('fdMoreFilters').addEventListener('change', syncFilterCount);
    el('fdMoreFilters').addEventListener('input', syncFilterCount);
  }
  if (el('fdSeatProduct')) {
    el('fdSeatProduct').addEventListener('change', () => {
      const p = productOf?.(el('fdSeatProduct').value);
      if (p) el('fdCabin').value = p.cabin;
      syncFilterCount();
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
