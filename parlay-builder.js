/* A shared, local parlay slip. Prices are estimates from independent table legs. */
(function (root) {
  'use strict';
  const MAX_LEGS = 8, MAX_AGE = 10 * 60 * 1000;
  const dayFormat = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'});
  const clean = value => String(value ?? '').trim().toLowerCase();
  const number = value => (typeof value === 'number' || typeof value === 'string') && /^[+-]?\d+(?:\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN;
  const decimal = value => {
    const n = number(value);
    return Number.isFinite(n) && Math.abs(n) >= 100 ? (n > 0 ? 1 + n / 100 : 1 + 100 / -n) : null;
  };
  const american = value => Number.isFinite(value) && value > 1 ? Math.round(value >= 2 ? (value - 1) * 100 : -100 / (value - 1)) : null;
  const day = value => {
    if (!value) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value);
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? dayFormat.format(date) : '';
  };
  const sportName = value => ({atgs: 'nhl', k: 'mlb', props: 'nfl'})[clean(value)] || clean(value);
  const referenceOdds = value => {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const parts = String(value).split('/');
    if (parts.length > 2 || !decimal(parts[0]) || (parts[1]?.trim() && !decimal(parts[1]))) return null;
    return parts[1]?.trim() ? `${number(parts[0])}/${number(parts[1])}` : String(number(parts[0]));
  };

  function gameInfo(row, context = {}) {
    const sport = sportName(row.sport || context.sport);
    const game = clean(row.game);
    const teams = game.split(/\s+@\s+/);
    const start = row.start || row.starts_at || context.times?.[row.game] || '';
    const date = day(start) || day(row.dt || row.date);
    if (!sport || teams.length !== 2 || teams.some(team => !team) || !date) return null;
    const games = [...game.matchAll(/-gm(\d+)\b/g)].map(match => match[1]);
    return {sport, game, date, start: Number.isFinite(Date.parse(start)) ? new Date(start).toISOString() : '',
      teams: teams.map(team => team.replace(/-gm\d+\b/g, '').trim()).sort().join('|'),
      edition: games.length ? games[0] : '', event: clean(row.gameId || row.game_id || row.eventId)};
  }

  function sameGame(a, b) {
    if (a.sport !== b.sport) return false;
    if (a.event && b.event && a.event === b.event && a.date === b.date) return true;
    return a.date === b.date && a.teams === b.teams && (!a.edition || !b.edition || a.edition === b.edition);
  }

  function identity(row, context = {}) {
    const game = gameInfo(row, context);
    const prop = clean(row.prop), player = clean(row.player), team = clean(row.team);
    if (!game || !prop || prop === 'separator' || (!player && !team)) return null;
    const handicap = number(row.handicap);
    if (!Number.isFinite(handicap) && prop !== 'ml') return null;
    return JSON.stringify([game.sport, game.date, game.teams, game.edition, player, team, prop,
      Number.isFinite(handicap) ? handicap : null, row.under === true || row.ouIdx === 1]);
  }

  function makeLeg(row, context = {}) {
    if (!row || row.blurred) return null;
    const id = identity(row, context), game = gameInfo(row, context);
    if (!id || !row.bookOdds || typeof row.bookOdds !== 'object') return null;
    const under = row.under === true || row.ouIdx === 1, quotes = {};
    for (const [book, raw] of Object.entries(row.bookOdds)) {
      if (!/^[a-z][a-z0-9_]*$/.test(book) || (book === 'circa' && row.circa_blurred)) continue;
      const parts = String(raw).split('/'), value = parts[under ? 1 : 0];
      if (!decimal(value)) continue;
      let adjusted = value;
      if (typeof context.fees?.[book] === 'function') {
        adjusted = String(context.fees[book](String(raw), row, context.page)).split('/')[under ? 1 : 0];
      }
      if (!decimal(adjusted)) continue;
      const updated = Date.parse(context.updated?.[book]);
      quotes[book] = {odds: number(adjusted), raw: number(value), market: referenceOdds(raw), updated: Number.isFinite(updated) ? updated : null,
        fee: typeof context.fees?.[book] === 'function'};
    }
    if (!Object.keys(quotes).length) return null;
    const implied = number(row.implied), fair = decimal(row.fairVal);
    const probability = implied > 0 && implied < 100 ? implied / 100 : fair ? 1 / fair : null;
    return {id, game, player: String(row.player || '').trim(), team: String(row.team || '').trim(),
      prop: String(row.prop), handicap: Number.isFinite(number(row.handicap)) ? number(row.handicap) : null,
      under, quotes, probability, page: String(context.page || ''), reference: String(context.reference || ''), missing: false};
  }

  function unavailable(leg, now = Date.now()) {
    if (leg.missing) return 'No longer available in this table';
    if ((leg.game.start && Date.parse(leg.game.start) <= now) || leg.game.date < day(now)) return 'Game has started or finished';
    return '';
  }
  const fresh = (quote, now) => quote?.updated !== null && Number.isFinite(quote?.updated)
    && now - quote.updated <= MAX_AGE && quote.updated <= now + 60000 && !!decimal(quote.odds);
  function selectionError(legs, next, now = Date.now()) {
    if (!next) return 'This pick needs visible odds and a known game date.';
    if (legs.some(leg => leg.id === next.id)) return 'This pick is already selected.';
    if (legs.some(leg => sameGame(leg.game, next.game))) return 'One pick per game. Remove the other pick from this game first.';
    if (legs.length >= MAX_LEGS) return `Choose up to ${MAX_LEGS} legs.`;
    return unavailable(next, now) || (!Object.values(next.quotes).some(quote => fresh(quote, now)) ? 'Refresh this table for current prices.' : '');
  }

  function referenceProbability(legs, book = '', now = Date.now(), fairValue) {
    if (legs.length < 2 || legs.some(leg => unavailable(leg, now))) return null;
    let combined = 1;
    for (const leg of legs) {
      let probability = leg.probability;
      if (book) {
        const quote = leg.quotes[book], market = referenceOdds(quote?.market);
        if (!fresh(quote, now) || !market || (leg.under && !market.includes('/')) || typeof fairValue !== 'function') return null;
        // Raw book odds are devigged with the site's existing method; taker fees
        // affect the offered payout, not the reference probability.
        try { probability = fairValue(market, leg.under); } catch (_) { return null; }
      }
      if (!Number.isFinite(probability) || probability <= 0 || probability >= 1) return null;
      combined *= probability;
    }
    return combined;
  }

  function calculate(legs, now = Date.now(), reference = '', fairValue) {
    if (legs.length < 2 || legs.length > MAX_LEGS || legs.some(leg => unavailable(leg, now))
      || legs.some((leg, index) => legs.slice(0, index).some(other => sameGame(leg.game, other.game)))) return {prices: [], probability: null, fairOdds: null};
    const probability = referenceProbability(legs, reference, now, fairValue);
    const prices = Object.keys(legs[0].quotes).flatMap(book => {
      if (!legs.every(leg => fresh(leg.quotes[book], now))) return [];
      const value = legs.reduce((product, leg) => product * decimal(leg.quotes[book].odds), 1);
      if (!Number.isFinite(value)) return [];
      return [{book, decimal: value, odds: american(value), ev: probability === null ? null : (probability * value - 1) * 100,
        fee: legs.some(leg => leg.quotes[book].fee), exchange: ['kal', 'nv', 'px', 'poly'].includes(book)}];
    }).sort((a, b) => b.decimal - a.decimal || a.book.localeCompare(b.book));
    return {prices, probability, fairOdds: probability ? american(1 / probability) : null};
  }

  // Match the table's Kelly units, using the unrounded combined price.
  function recommendedKelly(price, fraction) {
    if (!Number.isFinite(price?.ev) || !Number.isFinite(price?.decimal) || price.decimal <= 1
      || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) return null;
    return Math.max(0, price.ev / (price.decimal - 1) * fraction);
  }

  // Saved snapshots are untrusted input; restore only validated data fields.
  function restore(value) {
    if (!Array.isArray(value)) return [];
    const result = [];
    for (const item of value.slice(0, MAX_LEGS)) {
      if (!item || typeof item !== 'object' || !item.game || !item.quotes) continue;
      const context = {sport: item.game.sport, page: item.page, reference: item.reference, updated: {}};
      const row = {sport: item.game.sport, game: item.game.game, dt: item.game.date, start: item.game.start,
        gameId: item.game.event, player: item.player, team: item.team, prop: item.prop,
        handicap: item.handicap, under: item.under, implied: number(item.probability) * 100, bookOdds: {}};
      for (const [book, quote] of Object.entries(item.quotes)) {
        if (!quote || !decimal(quote.odds)) continue;
        row.bookOdds[book] = item.under ? `/${quote.odds}` : String(quote.odds);
        context.updated[book] = Number.isFinite(quote.updated) && Math.abs(quote.updated) <= 8640000000000000 ? new Date(quote.updated).toISOString() : '';
      }
      const leg = makeLeg(row, context);
      if (!leg || result.some(other => other.id === leg.id || sameGame(other.game, leg.game))) continue;
      for (const book of Object.keys(leg.quotes)) {
        leg.quotes[book].fee = item.quotes[book].fee === true;
        leg.quotes[book].market = referenceOdds(item.quotes[book].market);
      }
      leg.missing = item.missing === true;
      result.push(leg);
    }
    return result;
  }

  const api = {MAX_LEGS, MAX_AGE, decimal, american, gameInfo, sameGame, identity, makeLeg, fresh, unavailable, selectionError, referenceProbability, calculate, recommendedKelly, restore};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ParlayBuilder = api;
  if (typeof document === 'undefined') return;

  const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
  const bookName = book => typeof parseBook === 'function' ? parseBook(book) : book.toUpperCase();
  const bookLogo = book => {
    const logo = book.replace(/^hr_(az|oh)$/, 'hr').replace(/^kambi$/, 'parx');
    return `<span class="pb-book-mark"><img class="pb-book-logo" src="logos/${encodeURIComponent(logo)}.png" alt="${escape(bookName(book))}" title="${escape(bookName(book))}" width="24" height="24"><span hidden>${escape(bookName(book))}</span></span>`;
  };
  const odds = value => value === null ? '—' : typeof oddsDisplay === 'function' ? oddsDisplay(value > 0 ? `+${value}` : String(value)) : (value > 0 ? `+${value}` : String(value));
  const money = value => new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD', maximumFractionDigits: 2}).format(value);
  const fairValue = (market, under) => typeof getFV === 'function' ? getFV(market, under) : null;
  const currentUser = () => (typeof CURR_SESSION !== 'undefined' && CURR_SESSION?.user?.id)
    || (typeof CURR_USER !== 'undefined' && CURR_USER?.id) || 'guest';
  let table, footer, launcher, panel, list, results, status, stakeInput, opened = false, legs = [], owner, busyColumn = false;
  let frame = null, timer = null, cardObserver = null, resizeObserver = null, blocked = false, selectedBook = '', pendingAuthoritative = false, booksExpanded = false, fairReference = '';
  const COLUMN = '_parlay', STORAGE = 'ev_parlay_builder_v1:';
  const context = () => ({sport: typeof SPORT !== 'undefined' ? SPORT : '', page: typeof PAGE !== 'undefined' ? PAGE : '',
    times: typeof RES !== 'undefined' ? RES?.times : {}, updated: typeof RES !== 'undefined' ? RES?.updated || (typeof UPDATED !== 'undefined' ? UPDATED[PAGE] : {}) : {},
    fees: typeof BOOK_FEE_FUNCTIONS !== 'undefined' ? BOOK_FEE_FUNCTIONS : {},
    reference: [typeof DEVIG !== 'undefined' ? DEVIG : '', typeof METHOD !== 'undefined' ? METHOD : ''].filter(Boolean).join(' · ')});
  const save = () => { try {
    sessionStorage.setItem(STORAGE + owner, JSON.stringify(legs));
    sessionStorage.setItem(STORAGE + owner + ':fair-reference', fairReference);
  } catch (_) { /* The slip also works without storage. */ } };
  function load() {
    owner = currentUser();
    try { legs = restore(JSON.parse(sessionStorage.getItem(STORAGE + owner) || '[]')); } catch (_) { legs = []; }
    try {
      const reference = sessionStorage.getItem(STORAGE + owner + ':fair-reference') || '';
      fairReference = /^[a-z][a-z0-9_]*$/.test(reference) ? reference : '';
    } catch (_) { fairReference = ''; }
  }
  function announce(message) { status.textContent = message; }
  function label(leg) {
    const prop = typeof convertProp === 'function' ? convertProp(leg.prop) : leg.prop;
    if (leg.prop === 'ml') return `${leg.team.toUpperCase()} moneyline`;
    if (leg.prop === 'spread') return `${leg.team.toUpperCase()} ${leg.handicap > 0 ? '+' : ''}${leg.handicap}`;
    return `${leg.under ? 'Under' : 'Over'} ${leg.handicap} ${prop}`;
  }
  function bestQuote(leg) {
    return Object.entries(leg.quotes).filter(([, quote]) => fresh(quote, Date.now()))
      .sort((a, b) => decimal(b[1].odds) - decimal(a[1].odds))[0];
  }
  function position() {
    if (!panel || !launcher) return;
    const anchor = launcher.getBoundingClientRect();
    panel.style.bottom = `${Math.max(8, innerHeight - anchor.top + 8)}px`;
    const mobile = innerWidth <= 600;
    const tableTop = document.getElementById('table-container')?.getBoundingClientRect().top || 100;
    const available = mobile ? Math.max(96, Math.min(innerHeight * .42, anchor.top - tableTop - 150)) : Math.max(120, anchor.top - 16);
    panel.style.maxHeight = `${available}px`;
    // Leave a real scrolling viewport above the mobile slip, so picks remain reachable.
    document.body.style.setProperty('--pb-reserved-space', `${opened && mobile ? panel.getBoundingClientRect().height + 8 : 0}px`);
  }
  function render() {
    if (!panel) return;
    const focused = document.activeElement;
    const focusRemove = focused?.dataset?.pbRemove, focusBook = focused?.dataset?.pbBook;
    const focusExpand = focused?.hasAttribute('data-pb-expand-books');
    const focusReference = focused?.id === 'pb-fair-reference';
    launcher.querySelector('.pb-count').textContent = String(legs.length);
    launcher.setAttribute('aria-label', `Parlay builder, ${legs.length} selected legs`);
    const now = Date.now(), quote = calculate(legs, now, fairReference, fairValue), best = quote.prices[0];
    const references = [...new Set([...legs.flatMap(leg => Object.keys(leg.quotes)), ...(fairReference ? [fairReference] : [])])]
      .sort((a, b) => bookName(a).localeCompare(bookName(b)))
      .map(book => ({book, available: referenceProbability(legs, book, now, fairValue) !== null}));
    const chosen = quote.prices.find(price => price.book === selectedBook) || best;
    list.innerHTML = legs.map(leg => {
      const quote = chosen ? [chosen.book, leg.quotes[chosen.book]] : bestQuote(leg);
      const issue = unavailable(leg) || (!quote ? 'Prices expired — refresh the source table' : '');
      return `<li class="pb-leg${issue ? ' pb-unavailable' : ''}"><div class="pb-leg-details"><strong>${escape(leg.player || leg.team.toUpperCase())}</strong>
        <span>${escape(label(leg))}</span><small>${escape(leg.game.sport.toUpperCase())} · ${escape(leg.game.game.toUpperCase())}</small>
        ${issue ? `<small class="pb-leg-issue">${escape(issue)}</small>` : ''}</div>
        <div class="pb-leg-price" aria-label="${issue ? 'Price unavailable' : escape(`${bookName(quote[0])} ${odds(quote[1].odds)}`)}">${issue ? '—' : `${bookLogo(quote[0])}<b>${escape(odds(quote[1].odds))}</b>`}</div>
        <button type="button" data-pb-remove="${escape(leg.id)}" aria-label="Remove ${escape(leg.player || leg.team)} ${escape(label(leg))}">×</button></li>`;
    }).join('');
    const stake = number(stakeInput.value), amount = Number.isFinite(stake) && stake > 0 && stake <= 1000000 ? stake : null;
    const fraction = typeof getKellyFraction === 'function' ? getKellyFraction() : .25;
    const fractionLabel = typeof kellyFractionLabel === 'function' ? kellyFractionLabel(fraction) : '¼';
    const kelly = recommendedKelly(chosen, fraction);
    const unitSize = typeof getUnitSize === 'function' ? number(getUnitSize()) : null;
    const kellyDollars = kelly !== null && Number.isFinite(unitSize) && unitSize > 0 ? money(kelly * unitSize) : '';
    const visiblePrices = booksExpanded ? quote.prices : quote.prices.slice(0, 9);
    const empty = legs.length < 2 ? (legs.length ? 'Add one more pick from a different game.' : 'Use + beside a pick to start your parlay.')
      : 'No book currently has fresh prices for every leg. Refresh the source tables or remove unavailable picks.';
    results.innerHTML = !chosen ? `<p class="pb-empty">${escape(empty)}</p>` : `
      <div class="pb-price-heading"><div><span>${chosen.book === best.book ? 'Best' : 'Selected'} parlay odds <small>Estimate</small></span>
        <div class="pb-total-price">${bookLogo(chosen.book)}<strong data-pb-total>${escape(odds(chosen.odds))}${chosen.exchange ? '*' : ''}</strong></div></div>
        <div class="pb-fair-price"><label for="pb-fair-reference">Fair value</label>
          <select id="pb-fair-reference" aria-label="Fair value reference" title="Table FV uses each leg’s table devig. A single book uses this page’s devig method.">
            <option value=""${!fairReference ? ' selected' : ''}>Table FV</option>
            ${references.map(({book, available}) => `<option value="${escape(book)}"${book === fairReference ? ' selected' : ''}${available ? '' : ' disabled'}>${escape(bookName(book))}${available ? '' : ' — unavailable'}</option>`).join('')}
          </select><strong data-pb-fair>${escape(odds(quote.fairOdds))}</strong></div></div>
      ${fairReference && quote.probability === null ? `<p class="pb-reference-unavailable">${escape(bookName(fairReference))} needs fresh reference odds for every leg.</p>` : ''}
      <div class="pb-metrics"><div><span>EV</span><strong data-pb-ev class="${chosen.ev !== null && chosen.ev > 0 ? 'pb-positive' : ''}">${chosen.ev === null ? '—' : `${chosen.ev > 0 ? '+' : ''}${chosen.ev.toFixed(1)}%`}</strong></div>
        <div title="Uses this page’s Kelly fraction and unit size. Negative edges recommend zero units."><span>Rec. ${escape(fractionLabel)} Kelly</span><strong data-pb-kelly>${kelly === null ? '—' : `${kelly.toFixed(2)}u`}</strong>${kellyDollars ? `<small data-pb-kelly-dollars>${kellyDollars}</small>` : ''}</div>
        <div><span>Return incl. stake</span><strong data-pb-return>${amount === null ? '—' : money(amount * chosen.decimal)}</strong></div></div>
      <div class="pb-books-heading">Parlay odds by book</div>
      <div class="pb-book-grid" id="pb-book-grid">${visiblePrices.map(price => `<button type="button" data-pb-book="${escape(price.book)}" aria-pressed="${price.book === chosen.book}" aria-label="${escape(`${bookName(price.book)} ${odds(price.odds)}`)}${price.exchange ? ', exchange estimate' : ''}" title="${escape(bookName(price.book))}${price.fee ? ' · estimated after fees' : ''}${price.exchange ? ' · calculated estimate, not a quoted parlay' : ''}">
        ${bookLogo(price.book)}<strong>${escape(odds(price.odds))}${price.exchange ? '*' : ''}</strong>${price.book === best.book ? '<small>Best estimate</small>' : ''}</button>`).join('')}</div>
      ${quote.prices.length > 9 ? `<button type="button" data-pb-expand-books aria-expanded="${booksExpanded}" aria-controls="pb-book-grid">${booksExpanded ? 'Show fewer books' : `Show all ${quote.prices.length} books`}</button>` : ''}`;
    panel.querySelector('[data-pb-clear]').disabled = !legs.length;
    if (focusRemove) [...list.querySelectorAll('[data-pb-remove]')].find(button => button.dataset.pbRemove === focusRemove)?.focus({preventScroll: true});
    if (focusBook) results.querySelector(`[data-pb-book="${focusBook}"]`)?.focus({preventScroll: true});
    if (focusExpand) results.querySelector('[data-pb-expand-books]')?.focus({preventScroll: true});
    if (focusReference) results.querySelector('#pb-fair-reference')?.focus({preventScroll: true});
    position();
    updateButtons();
  }
  function toggleRow(row) {
    if (blocked) return announce('Wait for this account’s table to refresh.');
    const leg = makeLeg(row, context()), index = leg ? legs.findIndex(item => item.id === leg.id) : -1;
    if (index !== -1) { legs.splice(index, 1); announce('Pick removed.'); }
    else {
      const error = selectionError(legs, leg);
      if (error) return announce(error);
      legs.push(leg); announce(`${leg.player || leg.team} added. ${legs.length} of ${MAX_LEGS} legs.`);
    }
    save(); render();
  }
  function updateButton(button, row) {
    const leg = makeLeg(row, context()), selected = !!leg && legs.some(item => item.id === leg.id);
    const error = blocked ? 'Wait for this account’s table to refresh.' : selected ? '' : selectionError(legs, leg);
    button.textContent = selected ? '✓' : '+';
    button.disabled = !!error;
    button.setAttribute('aria-pressed', String(selected));
    button.setAttribute('aria-label', error || `${selected ? 'Remove from' : 'Add to'} parlay: ${leg?.player || leg?.team || ''}, ${leg ? label(leg) : ''}`);
    button.title = error || (selected ? 'Remove from parlay' : 'Add to parlay');
  }
  function rowButton(getRow) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'pb-add'; button.parlayRow = getRow;
    button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); toggleRow(getRow()); });
    updateButton(button, getRow());
    return button;
  }
  function updateButtons() {
    document.querySelectorAll('.pb-add').forEach(button => { if (button.parlayRow) updateButton(button, button.parlayRow()); });
  }
  async function ensureColumn() {
    if (!table || busyColumn) return;
    const column = table.getColumns().find(column => column.getField() === COLUMN);
    if (column) { opened ? column.show() : column.hide(); return; }
    if (!opened) return;
    busyColumn = true;
    try {
      await table.addColumn({title: '+', field: COLUMN, width: 36, minWidth: 36, maxWidth: 36,
        frozen: true, headerSort: false, resizable: false, responsive: 0, hozAlign: 'center',
        headerTooltip: 'Add to your parlay · one pick per game',
        formatter: cell => rowButton(() => cell.getRow().getData())}, true);
      if (!opened) table.getColumn(COLUMN)?.hide();
    } finally { busyColumn = false; }
  }
  function cards() {
    document.querySelectorAll('#card-container .data-card').forEach(card => {
      let button = card.querySelector('.pb-add');
      if (opened && !button && card.playerLinesData) {
        button = rowButton(() => card.playerLinesData);
        card.querySelector('.card-header')?.prepend(button);
      }
      if (button) button.hidden = !opened;
    });
    updateButtons();
  }
  function setOpen(value) {
    opened = value;
    panel.hidden = !value;
    launcher.setAttribute('aria-expanded', String(value));
    document.body.classList.toggle('parlay-builder-open', value);
    ensureColumn(); cards(); render();
    clearInterval(timer); timer = value ? setInterval(() => { if (!document.hidden) render(); }, 30000) : null;
    cardObserver?.disconnect();
    const holder = document.getElementById('card-container');
    if (value && holder) {
      cardObserver ||= new MutationObserver(() => schedule(false));
      cardObserver.observe(holder, {childList: true});
    }
  }
  function reconcile(authoritative) {
    if (!table || blocked) return;
    if (owner !== currentUser()) {
      try { sessionStorage.removeItem(STORAGE + owner); sessionStorage.removeItem(STORAGE + owner + ':fair-reference'); } catch (_) {}
      owner = currentUser(); legs = []; selectedBook = ''; booksExpanded = false; fairReference = '';
    }
    if (!legs.length) { render(); if (opened) cards(); return; }
    const ctx = context(), rows = typeof RES !== 'undefined' && Array.isArray(RES?.data) ? RES.data : table.getData();
    const identities = new Map(rows.map(row => [identity(row, ctx), row]));
    legs = legs.map(leg => {
      if (leg.page !== ctx.page || leg.game.sport !== sportName(ctx.sport)) return leg;
      const row = identities.get(leg.id);
      if (!row) return authoritative ? {...leg, missing: true} : leg;
      return makeLeg(row, ctx) || {...leg, quotes: {}, probability: null, missing: true};
    });
    save(); render(); if (opened) cards();
  }
  function schedule(authoritative) {
    if (authoritative) blocked = false;
    pendingAuthoritative ||= authoritative;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => { const full = pendingAuthoritative; frame = null; pendingAuthoritative = false; reconcile(full); });
  }
  function mount() {
    if (launcher || !table || !table.getColumns().some(column => column.getField()?.startsWith('bookOdds.'))) return;
    footer = document.querySelector('.site-footer') || document.querySelector('#app > footer');
    if (!footer) return;
    load();
    launcher = document.createElement('button'); launcher.type = 'button'; launcher.id = 'parlay-builder-toggle';
    launcher.setAttribute('aria-expanded', 'false'); launcher.setAttribute('aria-controls', 'parlay-builder-panel');
    launcher.innerHTML = '<span>Parlay builder</span><span class="pb-count">0</span><span aria-hidden="true">⌃</span>';
    launcher.addEventListener('click', () => setOpen(!opened));
    footer.classList.add('has-parlay-builder');
    if (root.EV_APP_CONFIG?.packaged) { launcher.classList.add('pb-native-launcher'); document.body.append(launcher); }
    else footer.append(launcher);
    panel = document.createElement('section'); panel.id = 'parlay-builder-panel'; panel.hidden = true;
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-labelledby', 'pb-title');
    panel.innerHTML = `<div class="pb-header"><div><strong id="pb-title">Your parlay</strong><span>One pick per game · 2–8 legs</span></div>
      <button type="button" data-pb-close aria-label="Collapse parlay builder">×</button></div>
      <div class="pb-content"><ol class="pb-legs" aria-label="Selected parlay picks"></ol>
      <div class="pb-stake"><label for="pb-stake">Stake $</label><input id="pb-stake" type="number" inputmode="decimal" min="0.01" max="1000000" step="0.01" value="10"><button type="button" data-pb-clear>Clear</button></div>
      <div class="pb-results"></div><p class="pb-status" role="status" aria-live="polite"></p>
      <p class="pb-note">Totals multiply each book’s leg prices. Confirm parlay availability and final odds with the book. Fair value uses the selected reference and assumes independent games. Single-sided reference prices use the site’s margin estimate. * Exchange estimates include fees.</p></div>`;
    document.body.append(panel);
    panel.addEventListener('error', event => {
      if (event.target.matches?.('.pb-book-logo')) {
        event.target.hidden = true;
        event.target.nextElementSibling.hidden = false;
      }
    }, true);
    list = panel.querySelector('.pb-legs'); results = panel.querySelector('.pb-results'); status = panel.querySelector('.pb-status'); stakeInput = panel.querySelector('#pb-stake');
    stakeInput.addEventListener('input', render);
    panel.addEventListener('change', event => {
      if (event.target.id !== 'pb-fair-reference') return;
      fairReference = event.target.value;
      save(); render(); announce(`Fair value reference: ${fairReference ? bookName(fairReference) : 'Table FV'}.`);
    });
    panel.addEventListener('click', event => {
      const close = event.target.closest('[data-pb-close]');
      if (close) { setOpen(false); launcher.focus(); }
      const remove = event.target.closest('[data-pb-remove]');
      if (remove) {
        const index = legs.findIndex(leg => leg.id === remove.dataset.pbRemove);
        legs = legs.filter(leg => leg.id !== remove.dataset.pbRemove); save(); render(); announce('Pick removed.');
        (list.querySelectorAll('[data-pb-remove]')[Math.max(0, index - 1)] || panel.querySelector('[data-pb-close]')).focus();
      }
      if (event.target.closest('[data-pb-clear]')) { legs = []; selectedBook = ''; booksExpanded = false; fairReference = ''; save(); render(); announce('Parlay cleared.'); panel.querySelector('[data-pb-close]').focus(); }
      if (event.target.closest('[data-pb-expand-books]')) { booksExpanded = !booksExpanded; render(); }
      const book = event.target.closest('[data-pb-book]');
      if (book) { selectedBook = book.dataset.pbBook; render(); results.querySelector(`[data-pb-book="${selectedBook}"]`)?.focus(); }
    });
    document.addEventListener('keydown', event => {
      const dialog = event.target.closest?.('dialog, [role="dialog"], .modal');
      if (event.key === 'Escape' && !event.defaultPrevented && opened && (!dialog || dialog === panel)
        && !document.querySelector('dialog[open], .modal[style*="display: flex"]')) {
        setOpen(false); launcher.focus(); event.preventDefault();
      }
    });
    root.addEventListener('resize', position);
    root.visualViewport?.addEventListener('resize', position);
    if (typeof ResizeObserver !== 'undefined') { resizeObserver = new ResizeObserver(position); resizeObserver.observe(footer); }
    render();
  }
  function attach(value) {
    if (table === value) return;
    if (table || !value) return;
    table = value; mount();
    table.on('columnsLoaded', () => { mount(); ensureColumn(); });
    table.on('dataProcessed', () => schedule(false));
    root.addEventListener('odds-rendered', () => schedule(true));
    root.addEventListener('ev-auth-changed', () => {
      const next = currentUser();
      if (next !== owner) {
        try { sessionStorage.removeItem(STORAGE + owner); sessionStorage.removeItem(STORAGE + owner + ':fair-reference'); } catch (_) {}
        owner = next; legs = []; selectedBook = ''; booksExpanded = false; fairReference = ''; blocked = true;
      }
      render();
    });
    root.addEventListener('pagehide', () => { clearInterval(timer); cardObserver?.disconnect(); if (frame !== null) cancelAnimationFrame(frame); });
    root.addEventListener('pageshow', () => { if (opened) setOpen(true); });
  }
  api.attach = attach;
  const start = () => {
    if (typeof tableReady !== 'undefined') Promise.resolve(tableReady).then(() => { if (typeof TABLE !== 'undefined') attach(TABLE); });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
  else start();
})(typeof window !== 'undefined' ? window : globalThis);
