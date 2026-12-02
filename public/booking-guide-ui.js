'use strict';
/* global api, esc, toast, busy, state, renderAlerts, renderKPIs, safeUrl */
// 3-step "How to Book" guided checklist modal for flights, stopovers, hotels, and Exact Search.
(function () {
  const el = id => document.getElementById(id);
  let currentGuide = null;
  let step1Done = false;
  let step2Done = false;
  let trackedDone = false;
  let lastTrigger = null;

  const extLink = (url, text, cls = '') => (safeUrl(url)
    ? `<a class="btn small ${cls}" href="${esc(url)}" target="_blank" rel="noreferrer">${esc(text)} ↗</a>`
    : '');

  function close() {
    const backdrop = el('bookModal');
    if (!backdrop || backdrop.hidden) return;
    backdrop.hidden = true;
    document.body.classList.remove('modal-open');
    currentGuide = null;
    if (lastTrigger && typeof lastTrigger.focus === 'function') {
      try { lastTrigger.focus(); } catch { /* ignore */ }
    }
    lastTrigger = null;
  }

  function render() {
    const sheet = el('bookModalBody');
    if (!sheet || !currentGuide) return;
    const g = currentGuide;
    const step1 = g.step1;
    const step2 = g.step2;
    const step3 = g.step3;

    const verifyHtml = step1.items.map((item, idx) => `
      <div class="bm-item">
        <div>
          <b>${esc(item.label)}</b>
          ${item.sublabel ? `<div class="muted">${esc(item.sublabel)}</div>` : ''}
          <div class="bm-item-cost">${esc(item.pointsLabel)} · <span class="muted">${esc(item.feesLabel)}</span></div>
        </div>
        <div class="btnrow" style="margin-top:6px">
          ${extLink(item.bookUrl, `Open ${item.programName}`, 'primary')}
          <button type="button" class="btn small" data-bm-copy="${idx}">Copy flight/stay details</button>
        </div>
      </div>`).join('');

    const advHtml = step1.advisories.length
      ? `<div class="bm-advisories">${step1.advisories.map(a => `<div class="bm-adv ${a.level === 'warn' ? 'warn' : 'info'}">${a.level === 'warn' ? '⚠' : 'ℹ'} ${esc(a.text)}</div>`).join('')}</div>`
      : '';

    const transferHtml = step2.steps.length
      ? `<ol class="bm-transfers">${step2.steps.map(s => `
        <li>
          <div class="bm-transfer-head">
            <b>${esc(s.title)}</b>
            ${s.bonusPct ? `<span class="tag">+${esc(s.bonusPct)}% BONUS</span>` : ''}
            ${s.slow ? `<span class="tag warn">${esc(s.timingLabel)}</span>` : s.timingLabel ? `<span class="tag muted">${esc(s.timingLabel)}</span>` : ''}
          </div>
          <div class="muted">${esc(s.detail)}</div>
          ${s.holdTip ? `<div class="bm-hold-tip">💡 ${esc(s.holdTip)}</div>` : ''}
          ${s.portalUrl ? `<div class="btnrow" style="margin-top:6px">${extLink(s.portalUrl, s.portalLabel || 'Open transfer portal')}</div>` : ''}
        </li>`).join('')}</ol>`
      : '<p class="muted" style="margin:6px 0 0">Confirm your point balance in the target loyalty account before checkout.</p>';

    const rebookCount = step3.rebookAlerts?.length || 0;
    const trackBtn = rebookCount
      ? (trackedDone
        ? '<span class="tag">✓ TRACKING PRICE DROPS</span>'
        : `<button type="button" class="btn small" id="bmTrackDrops">I booked this — track lower points prices</button>`)
      : '';

    sheet.innerHTML = `
      <div class="bm-head">
        <div>
          <div class="eyebrow">Guided booking checklist</div>
          <h2 id="bookModalTitle">${esc(g.title)}</h2>
          <p class="muted">Follow these three steps in order so your points never get stranded.</p>
        </div>
        <button type="button" class="btn small ghost" id="bmClose" aria-label="Close booking guide">✕</button>
      </div>
      <div class="bm-progress" aria-label="Booking progress">
        <span class="bm-pill${step1Done ? ' done' : ' active'}">${step1Done ? '✓' : '1'} Verify space</span>
        <span class="bm-pill${step2Done ? ' done' : step1Done ? ' active' : ''}">${step2Done ? '✓' : '2'} Transfer points</span>
        <span class="bm-pill${trackedDone ? ' done' : (step1Done && step2Done) ? ' active' : ''}">${trackedDone ? '✓' : '3'} Book &amp; track</span>
      </div>

      <section class="bm-step${step1Done ? ' done' : ' active'}">
        <div class="bm-step-head"><span class="ob-dot">${step1Done ? '✓' : '1'}</span><div><h3>${esc(step1.title)}</h3><p class="muted">${esc(step1.note)}</p></div></div>
        ${verifyHtml}
        ${advHtml}
        <label class="check bm-check"><input type="checkbox" id="bmCheck1"${step1Done ? ' checked' : ''}> I checked the program site and confirmed this exact award is available</label>
      </section>

      <section class="bm-step${step2Done ? ' done' : step1Done ? ' active' : ' waiting'}">
        <div class="bm-step-head"><span class="ob-dot">${step2Done ? '✓' : '2'}</span><div><h3>${esc(step2.title)}</h3><p class="muted">${esc(step2.note)}</p></div></div>
        ${!step1Done && step2.needsTransfer ? '<div class="bm-gate-note">Complete Step 1 before initiating any transfer — bank transfers cannot be reversed.</div>' : ''}
        ${transferHtml}
        <label class="check bm-check"><input type="checkbox" id="bmCheck2"${step2Done ? ' checked' : ''}> ${step2.needsTransfer ? 'Points have been transferred and appear in my loyalty account' : 'Required points are ready in my loyalty account'}</label>
      </section>

      <section class="bm-step${(step1Done && step2Done) ? ' active' : ' waiting'}">
        <div class="bm-step-head"><span class="ob-dot">3</span><div><h3>${esc(step3.title)}</h3></div></div>
        ${step3.redepositNotes.length ? `<ul class="bm-notes">${step3.redepositNotes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
        <div class="btnrow">
          ${extLink(step3.primaryUrl, step3.primaryLabel || 'Complete booking', 'primary')}
          ${trackBtn}
          <button type="button" class="btn small ghost" id="bmDoneClose" style="margin-left:auto">Done</button>
        </div>
      </section>`;
  }

  async function open(payload, triggerEl) {
    const backdrop = el('bookModal');
    const sheet = el('bookModalBody');
    if (!backdrop || !sheet) return;
    lastTrigger = triggerEl || document.activeElement;
    step1Done = false;
    step2Done = false;
    trackedDone = false;
    currentGuide = null;
    sheet.innerHTML = '<div class="bm-head"><div><h2 id="bookModalTitle">Preparing booking guide…</h2></div><button type="button" class="btn small ghost" id="bmClose" aria-label="Close booking guide">✕</button></div><p class="muted">Checking transfer portals, rules, and booking details…</p>';
    backdrop.hidden = false;
    document.body.classList.add('modal-open');
    el('bmClose')?.focus();
    try {
      const guide = await api('/api/booking-guide', { method: 'POST', body: payload });
      currentGuide = guide;
      step2Done = !guide.step2.needsTransfer;
      render();
      el('bmClose')?.focus();
    } catch (e) {
      sheet.innerHTML = `<div class="bm-head"><div><h2 id="bookModalTitle">Could not build booking guide</h2></div><button type="button" class="btn small ghost" id="bmClose" aria-label="Close">✕</button></div><div class="warnbox">${esc(e.message)}</div>`;
    }
  }

  const backdrop = el('bookModal');
  if (backdrop) {
    backdrop.addEventListener('click', async e => {
      if (e.target === backdrop || e.target.closest('#bmClose, #bmDoneClose')) { close(); return; }
      const copyBtn = e.target.closest('[data-bm-copy]');
      if (copyBtn && currentGuide) {
        const item = currentGuide.step1.items[Number(copyBtn.dataset.bmCopy)];
        if (item?.copyScript) {
          try { await navigator.clipboard.writeText(item.copyScript); toast('Copied booking details to clipboard.'); }
          catch { toast(item.copyScript); }
        }
        return;
      }
      if (e.target.closest('#bmTrackDrops') && currentGuide?.step3?.rebookAlerts?.length) {
        const btn = e.target.closest('#bmTrackDrops');
        busy(btn, true, 'Saving watch…');
        try {
          let created = 0;
          for (const body of currentGuide.step3.rebookAlerts) {
            const exists = state.alerts.some(a => a.kind === 'rebook' && a.query?.origins === body.origin && a.query?.destination === body.destination && a.query?.departDate === body.date && a.program === body.program);
            if (exists) continue;
            state.alerts.unshift(await api('/api/alerts', { method: 'POST', body }));
            created++;
          }
          trackedDone = true;
          renderAlerts(); renderKPIs(); render();
          toast(created ? `Watching ${created} booked flight${created === 1 ? '' : 's'} for lower points prices.` : 'Already watching these booked flights.');
        } catch (err) { toast(err.message); busy(btn, false); }
      }
    });
    backdrop.addEventListener('change', e => {
      if (e.target.id === 'bmCheck1') { step1Done = e.target.checked; render(); }
      else if (e.target.id === 'bmCheck2') { step2Done = e.target.checked; render(); }
    });
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && backdrop && !backdrop.hidden) close(); });

  window.PPBookingGuide = { open, close };
})();
