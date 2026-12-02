// 3-step "How to Book" guided checklist builder for flights, stopovers, and hotel awards.
// Combines booking deep links, bank transfer portals, transfer increments/bonuses/timings,
// hold/phantom-space advisories, and free-redeposit rules from bundled reference data.
import { programId, programName, BOOKING_URLS } from './programs.mjs';
import { transferData } from './reference.mjs';
import { bonusActive, transferMeta, todayISO } from './transfers.mjs';
import { playbook } from './playbook.mjs';
import { ApiError } from './errors.mjs';

export const BANK_TRANSFER_URLS = Object.freeze({
  amex: 'https://global.americanexpress.com/rewards/transfer',
  chase: 'https://ultimaterewardspoints.chase.com/',
  citi: 'https://www.thankyou.com/',
  capitalone: 'https://myaccounts.capitalone.com/',
  bilt: 'https://www.biltrewards.com/',
  wellsfargo: 'https://rewards.wellsfargo.com/',
  brex: 'https://dashboard.brex.com/',
  ramp: 'https://app.ramp.com/',
  marriott: 'https://www.marriott.com/loyalty/redeem/travel/points-to-miles.mi',
  hyatt: 'https://world.hyatt.com/',
  ihg: 'https://www.ihg.com/',
  accor: 'https://all.accor.com/',
  choice: 'https://www.choicehotels.com/'
});

// Concise program booking tips (hold policies & known partner/phantom quirks).
const PROGRAM_NOTES = Object.freeze({
  aeroplan: { hold: null, quirk: 'If a partner flight errors at checkout, verify the same segment on United before transferring; call Aeroplan with exact flight numbers if needed.' },
  lifemiles: { hold: null, quirk: 'LifeMiles occasionally shows phantom Star Alliance space. Cross-check the flight on United or Aeroplan before moving points.' },
  virginatlantic: { hold: 'Phone agents can sometimes hold partner awards briefly while points post.', quirk: 'Some partner bookings (like ANA) require calling Virgin Atlantic rather than booking online.' },
  flyingblue: { hold: 'Flying Blue phone agents can often place a temporary hold on Air France/KLM awards while a slow transfer completes.', quirk: null },
  american: { hold: 'AAdvantage allows free courtesy holds online on most award itineraries—hold the ticket before transferring.', quirk: null },
  alaska: { hold: null, quirk: 'Verify partner segments on AA or British Airways if an Atmos partner award looks unusually wide open.' },
  ba: { hold: null, quirk: 'Avios can be transferred 1:1 instantly between British Airways, Iberia, Aer Lingus, Qatar, and Finnair if another Avios program charges lower fees.' },
  iberia: { hold: null, quirk: 'New Iberia Plus accounts must be open 90 days and have activity before moving Avios from British Airways; direct bank transfers still post.' },
  qatar: { hold: null, quirk: 'Link your British Airways and Qatar accounts to move Avios 1:1 instantly if needed.' },
  singapore: { hold: null, quirk: 'Transfers to KrisFlyer are often not instant (24–48h). Only transfer if multiple seats are open or waitlisting fits your plan.' },
  cathay: { hold: null, quirk: 'Asia Miles transfers can take 1–2 days from some banks; double-check seat count before transferring.' },
  ana: { hold: null, quirk: 'Amex transfers to ANA typically take 2–3 days and ANA partner awards often require round-trip bookings.' },
  turkish: { hold: null, quirk: 'Turkish partner awards frequently fail online; keep flight numbers ready to call or email a ticket office.' },
  hyatt: { hold: null, quirk: 'Check the exact cancellation deadline on the checkout page—standard Hyatt award nights are usually refundable up to 48–72 hours prior.' },
  hilton: { hold: null, quirk: 'Hilton elite members receive the 5th night free on standard-room award stays of 5+ nights; verify the discounted total at checkout.' },
  marriott: { hold: null, quirk: 'Marriott automatically gives the lowest-priced night free on 5-night award stays; confirm resort/destination fees at checkout.' }
});

const safeHttps = u => (/^https:\/\//i.test(String(u || '')) ? String(u) : null);

function buildFlightScript(leg, cabin, travelers) {
  const parts = [
    leg.flightNumbers?.length ? leg.flightNumbers.join(' / ') : null,
    `${leg.origin} -> ${leg.destination}`,
    leg.date,
    leg.departTime ? `dep ${leg.departTime}` : null,
    cabin ? `${cabin} cabin` : null,
    `${travelers} ${travelers === 1 ? 'traveler' : 'travelers'}`
  ].filter(Boolean);
  return parts.join(' | ');
}

function buildHotelScript(h) {
  return [
    h.name,
    h.city || null,
    `${h.checkIn} to ${h.checkOut} (${h.nights} night${h.nights === 1 ? '' : 's'})`,
    h.roomType ? `${h.roomType} room` : null,
    h.points ? `${Math.round(h.points).toLocaleString('en-US')} pts` : null
  ].filter(Boolean).join(' | ');
}

/**
 * Build a personalized 3-step booking guide for a flight or hotel award option.
 */
export function buildBookingGuide(input, { transfers = transferData(), today = todayISO() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('Provide a flight or hotel option to build a booking guide.', 400, 'INVALID_INPUT');
  }
  const kind = input.kind === 'hotel' ? 'hotel' : 'flight';
  const pb = playbook();
  const freeSet = new Set(pb.freeRedeposit || []);
  const travelers = Math.max(1, Math.min(9, Math.round(Number(input.travelers) || 1)));
  const cabin = String(input.cabin || '').trim().toLowerCase() || null;

  const verifyItems = [];
  const advisories = [];
  const programsInvolved = new Set();
  const rebookAlerts = [];

  if (kind === 'hotel') {
    const h = input.hotel || input;
    const prog = programId(h.program) || String(h.program || '').toLowerCase();
    if (!prog || !h.name || !h.checkIn) throw new ApiError('Hotel booking guide needs program, name, and check-in date.', 400, 'INVALID_INPUT');
    programsInvolved.add(prog);
    const pName = h.programName || programName(prog);
    const bookUrl = safeHttps(h.bookUrl) || BOOKING_URLS[prog] || null;
    verifyItems.push({
      label: h.name,
      sublabel: `${pName}${h.roomType ? ` · ${h.roomType} room` : ''} · ${h.checkIn} → ${h.checkOut || ''} (${h.nights || 1} night${(h.nights || 1) === 1 ? '' : 's'})`,
      pointsLabel: `${Math.round(Number(h.points) || 0).toLocaleString('en-US')} pts total`,
      feesLabel: 'Confirm resort/destination fees & taxes on checkout page',
      program: prog,
      programName: pName,
      bookUrl,
      copyScript: buildHotelScript(h)
    });
    const note = PROGRAM_NOTES[prog];
    if (note?.quirk) advisories.push({ level: 'info', text: note.quirk });
    if (h.estimated) advisories.push({ level: 'warn', text: 'Points total is an estimate (stay exceeds rooms.aero 5-night pricing or spans multiple rooms). Verify the exact points total on the hotel site.' });
  } else {
    const rawLegs = Array.isArray(input.legs) ? input.legs : [];
    const pointLegs = rawLegs.filter(l => l && l.pay !== 'cash');
    if (!pointLegs.length) throw new ApiError('Flight booking guide needs at least one award leg.', 400, 'INVALID_INPUT');
    for (const l of pointLegs) {
      const prog = programId(l.program) || String(l.program || '').toLowerCase();
      if (!prog) continue;
      programsInvolved.add(prog);
      const pName = l.programName || programName(prog);
      const bookUrl = safeHttps(l.bookUrl) || BOOKING_URLS[prog] || null;
      const ptsPer = Math.round(Number(l.pointsPerTraveler ?? l.mileageCost) || 0);
      const taxesPer = l.taxesPerTraveler ?? l.totalTaxes ?? null;
      const fx = l.taxesConvertedFrom ? ` (${l.taxesConvertedFrom.currency} ${Math.round(l.taxesConvertedFrom.amount).toLocaleString('en-US')})` : '';
      const feesLabel = taxesPer != null
        ? `${l.taxesEstimated || l.taxesConvertedFrom ? '≈' : ''}$${Math.round(taxesPer).toLocaleString('en-US')}/person${fx}`
        : 'Taxes not reported — confirm at checkout';
      verifyItems.push({
        label: `${l.dir || 'Flight'} · ${l.origin} → ${l.destination} · ${l.date}`,
        sublabel: [pName, l.flightNumbers?.length ? l.flightNumbers.join(' / ') : l.airlines, l.departTime && l.arriveTime ? `${l.departTime} → ${l.arriveTime}` : null, l.seats != null ? `${l.seats} seat${l.seats === 1 ? '' : 's'} shown` : null].filter(Boolean).join(' · '),
        pointsLabel: `${(ptsPer * travelers).toLocaleString('en-US')} pts${travelers > 1 ? ` (${ptsPer.toLocaleString('en-US')}/person)` : ''}`,
        feesLabel,
        program: prog,
        programName: pName,
        bookUrl,
        copyScript: buildFlightScript(l, cabin, travelers)
      });
      if (l.seats != null && l.seats <= 2) {
        advisories.push({ level: 'warn', text: `Only ${l.seats} award seat${l.seats === 1 ? '' : 's'} shown on ${l.origin}→${l.destination}. Confirm space immediately before moving points.` });
      }
      if (l.mixedCabinPct && l.mixedCabinPct < 100) {
        advisories.push({ level: 'warn', text: `Mixed cabin on ${l.origin}→${l.destination}: only ${l.mixedCabinPct}% is in ${cabin || 'your chosen cabin'}. Check which segment is downgraded before booking.` });
      }
      if (l.taxesEstimated || l.taxesConvertedFrom || taxesPer == null) {
        advisories.push({ level: 'info', text: `Taxes on ${pName} (${l.origin}→${l.destination}) are ${taxesPer == null ? 'not reported' : l.taxesConvertedFrom ? `converted from ${l.taxesConvertedFrom.currency}` : 'estimated from history'}. Confirm the exact cash total at checkout.` });
      }
      if (ptsPer > 0 && /^[A-Z]{3}$/.test(String(l.origin || '')) && /^[A-Z]{3}$/.test(String(l.destination || '')) && /^\d{4}-\d{2}-\d{2}$/.test(String(l.date || ''))) {
        rebookAlerts.push({
          kind: 'rebook',
          program: prog,
          origin: l.origin,
          destination: l.destination,
          date: l.date,
          cabin: cabin || 'economy',
          travelers,
          paidPoints: ptsPer,
          paidTaxes: Number(taxesPer) || 0,
          title: `Booked ${l.origin}→${l.destination} ${l.date} · ${pName}`
        });
      }
    }
    for (const prog of programsInvolved) {
      const note = PROGRAM_NOTES[prog];
      if (note?.quirk) advisories.push({ level: 'info', text: note.quirk });
    }
  }

  // Step 2: Transfer / funding steps
  const rawPlan = Array.isArray(input.plan) ? input.plan : [];
  const transferSteps = rawPlan.map(s => {
    if (s.buy) {
      return {
        kind: 'buy',
        title: `Buy ${Math.round(Number(s.toPoints) || 0).toLocaleString('en-US')} ${s.toName || programName(s.to)} miles`,
        detail: `${s.priceCents}¢/pt · est. $${Math.round(Number(s.costUsd) || 0).toLocaleString('en-US')}. Miles purchases are non-refundable — confirm award space first.`,
        portalUrl: safeHttps(s.url) || BOOKING_URLS[programId(s.to)] || null,
        portalLabel: `Open ${s.toName || programName(s.to)} buy page`,
        slow: false,
        bonusPct: 0
      };
    }
    const fromId = programId(s.from) || String(s.from || '').toLowerCase();
    const toId = programId(s.to || s.targetProgram) || String(s.to || s.targetProgram || '').toLowerCase();
    const fromName = s.fromName || transfers.banks?.[fromId]?.name || programName(fromId);
    const toName = s.toName || programName(toId);
    if (s.direct) {
      return {
        kind: 'direct',
        from: fromId,
        to: toId,
        title: `Use ${Math.round(Number(s.fromPoints) || 0).toLocaleString('en-US')} ${toName} points already in your account`,
        detail: 'No transfer needed for this portion.',
        portalUrl: null,
        portalLabel: null,
        slow: false,
        bonusPct: 0
      };
    }
    const edge = transfers.programs?.[toId]?.transfers?.[fromId] || {};
    const meta = transferMeta(transfers, fromId, edge);
    const activeBonus = bonusActive(edge, today) ? Math.round((edge.bonusPct || 0) * 100) : (Number(s.bonusPct) || 0);
    const bonusEnds = activeBonus && !edge.bonusRolling ? edge.bonusEnds || null : null;
    const days = Number.isFinite(Number(s.days)) ? Number(s.days) : (Number.isFinite(edge.days) ? edge.days : null);
    const slow = days != null && days >= 1;
    const holdTip = slow ? (PROGRAM_NOTES[toId]?.hold || `This transfer takes ~${days} day${days === 1 ? '' : 's'}. Ask ${toName} if they can place a courtesy hold before initiating an irreversible transfer.`) : null;
    const timingLabel = days === 0 ? 'Usually instant' : days > 0 ? `Estimated ~${days} day${days === 1 ? '' : 's'}` : 'Timing varies — confirm at bank portal';
    return {
      kind: 'transfer',
      from: fromId,
      to: toId,
      fromPoints: Math.round(Number(s.fromPoints) || 0),
      toPoints: Math.round(Number(s.toPoints || s.targetPoints) || 0),
      title: `Transfer ${Math.round(Number(s.fromPoints) || 0).toLocaleString('en-US')} ${fromName} → ${Math.round(Number(s.toPoints || s.targetPoints) || 0).toLocaleString('en-US')} ${toName}`,
      detail: `${timingLabel} · min ${meta.minTransfer.toLocaleString('en-US')}, increments of ${meta.increment.toLocaleString('en-US')}${bonusEnds ? ` · bonus ends ${bonusEnds}` : ''}`,
      timingLabel,
      holdTip,
      slow,
      bonusPct: activeBonus,
      bonusEnds,
      portalUrl: BANK_TRANSFER_URLS[fromId] || null,
      portalLabel: BANK_TRANSFER_URLS[fromId] ? `Open ${fromName.split(' ')[0]} portal` : null
    };
  });

  const needsTransfer = transferSteps.some(s => s.kind === 'transfer' || s.kind === 'buy');

  // Step 3: Booking completion + redeposit policy + price-drop watch
  const redepositNotes = [...programsInvolved].map(prog => {
    const pName = programName(prog);
    if (kind === 'hotel') {
      return `${pName}: standard award nights are typically refundable before the property's cancellation deadline — check the exact cutoff on checkout.`;
    }
    return freeSet.has(prog)
      ? `${pName} redeposits award miles for free — book now, then let PointPilot watch for lower prices or better seats.`
      : `${pName} may charge a change or redeposit fee — check the cancellation terms at checkout before ticketing.`;
  });

  // Deduplicate advisories cleanly
  const seenAdv = new Set();
  const uniqueAdvisories = advisories.filter(a => { if (seenAdv.has(a.text)) return false; seenAdv.add(a.text); return true; });

  return {
    kind,
    title: kind === 'hotel' ? `Book ${verifyItems[0].label}` : `Book ${verifyItems.map(v => v.label.split(' · ')[1] || v.label).join(' + ')}`,
    step1: {
      title: 'Verify space at the program first',
      note: 'Point transfers cannot be reversed. Confirm the exact award and cash taxes on the program site before moving any points.',
      items: verifyItems,
      advisories: uniqueAdvisories
    },
    step2: {
      title: needsTransfer ? 'Transfer or prepare points' : 'Points ready in your loyalty account',
      note: needsTransfer ? 'Initiate transfers only after completing Step 1. Log out and back into your airline/hotel account if newly transferred points do not appear right away.' : 'All required points are already sitting in the target loyalty program(s).',
      needsTransfer,
      steps: transferSteps
    },
    step3: {
      title: 'Complete booking & track price drops',
      redepositNotes,
      primaryUrl: verifyItems[0]?.bookUrl || null,
      primaryLabel: verifyItems[0] ? `Complete booking with ${verifyItems[0].programName}` : null,
      rebookAlerts
    }
  };
}
