/* Best Plays and the top three on My dashboard share the same report and filters. */
const BestPlays = (() => {
  'use strict';
  const panel = document.getElementById('best-plays');
  const dashboard = !!document.getElementById('dash-content');
  if (!dashboard) PAGE = 'best-plays';
  const { books, esc, title, odds, numeric, pct, propLabel, validLink, localDay, timeLabel, validate, availablePicks, bestOffers } = RecommendationData;
  const $ = id => document.getElementById('bp-' + id);
  const bookName = code => Object.hasOwn(books, code) ? books[code] : String(code).toUpperCase();
  const edge = value => (Number(value) > 0 ? '+' : '') + pct(value);
  const icon = path => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  const previewUrl = getPageUrl('best-plays?preview=1');
  const requestedPreview = IS_LOCALHOST && new URLSearchParams(location.search).get('preview') === '1';
  let preview = false, report = null, owner = null, pending = null, version = 0;
  let activeKey = null, limit = 50, savedOnly = false, preferences = [], scope = '';
  let lastRender = '', error = '', access = 0;

  // Local preview is opt-in on the feed and automatic on the signed-out test dashboard.
  // It never creates a session, reads a real watchlist or saves changes to a profile.
  const sampleBooks = ['fd', 'dk', 'mgm'];
  const sampleKey = 'ev-best-plays-preview-v1';
  const sampleStart = Date.now();
  function sampleReport() {
    const now = Date.now(), timezone = 'America/New_York';
    const date = localDay(now, timezone);
    const examples = [
      ['nba','bos @ mia','mason reed','ast',5.5,false,2, .474,.470,
        {fd:[125,-150], dk:[120,-145], b365:[130,-160]}, {pn:[106,-124],circa:[104,-125],cz:[101,-123]}],
      ['ncaab','duke @ unc','','spread',-3.5,true,3, .55,.54,
        {dk:[-114,-106],mgm:[-110,-110]}, {pn:[112,-125],circa:[116,-130],cz:[115,-135]}],
      ['nba','nyk @ chi','leon hayes','pts',24.5,true,4, .506,.498,
        {fd:[-134,110],dk:[-125,105]}, {pn:[-108,-107],circa:[-105,-110],cz:[-106,-114]}],
      ['nba','phx @ lal','owen brooks','3ptm',2.5,false,5, .532,.521,
        {mgm:[100,-120],fd:[-102,-118]}, {pn:[-114,103],circa:[-121,106],cz:[-125,105]}],
      ['nhl','sea @ van','','ml',null,false,5.5, .452,.444,
        {dk:[134,-155],b365:[142,-165]}, {pn:[119,-133],circa:[115,-129],cz:[110,-130]}],
      ['nba','bos @ mia','mason reed','ast',6.5,false,2, .39,.383,
        {mgm:[170,-204]}, {pn:[154,-174],circa:[148,-171],cz:[145,-170]}],
      ['nfl','buf @ mia','sam carter','rec_yd',64.5,true,144, .55,.54,
        {mgm:[-110,-110],dk:[-108,-112]}, {pn:[110,-126],circa:[115,-130],cz:[115,-135]}]
    ];
    const picks = examples.flatMap(([sport,game,player,prop,handicap,under,hours,prob,floor,prices,refs],index) => {
      const required = Math.max(1.03 / prob, 1.01 / floor);
      const minimum = Math.ceil(required >= 2 ? (required - 1) * 100 : -100 / (required - 1));
      return Object.entries(prices).map(([book,pair]) => {
        const price = pair[Number(under)];
        const reference_odds = {...prices, ...refs};
        delete reference_odds[book];
        const net = americanToDecimal(price);
        return { sport, game, player, prop, handicap, under, eventId:game, main:!player, book, odds:price,
          net_decimal:net, minimum_odds:minimum, fair_odds:decimalToAmerican(1 / prob),
          ev:100 * (prob * net - 1), floor_ev:100 * (floor * net - 1),
          start:new Date(sampleStart + hours * 3600000).toISOString(),
          quote_updated:new Date(now - (index + 1) * 30000).toISOString(),
          reference_groups:3, reference_probabilities:{pn:floor,circa:prob,cz:prob + .004},
          reference_odds, reference_age_minutes:Object.fromEntries(Object.keys(reference_odds).map(key => [key,1])) };
      });
    });
    return {date, generated_at:new Date(now).toISOString(), picks, criteria:{timezone,max_age_minutes:10,min_minutes_to_start:5,min_references:3}};
  }
  const sampleId = p => JSON.stringify([p.sport, p.game, p.player, p.prop, p.handicap, !!p.under]);
  let sampleSaved;
  function previewSaved() {
    if (!sampleSaved) {
      let values;
      try { values = JSON.parse(sessionStorage.getItem(sampleKey)); } catch {}
      const rows = bestOffers(sampleReport().picks, {allowedBooks:sampleBooks});
      sampleSaved = new Set(Array.isArray(values) ? values : rows.filter(({best:p}) =>
        p.sport === 'ncaab' || p.sport === 'nfl' || p.prop === 'ast' && p.handicap === 5.5).map(row => sampleId(row.best)));
    }
    return sampleSaved;
  }
  function previewWatchlist() {
    return bestOffers(sampleReport().picks, {allowedBooks:sampleBooks}).filter(({best}) => previewSaved().has(sampleId(best)))
      .map(({best:p}) => ({...watchRow(p), gameStart:p.start, quote:sanitizeWatchlistQuote(p)}));
  }

  function sourcePage(p) {
    if (p.sport === 'ncaab') return 'ncaab';
    if (p.sport === 'ncaaf') return p.main ? 'ncaaf' : 'ncaafprops';
    if (p.feed?.endsWith('_main') || p.main && !['soccer','ufc'].includes(p.sport)) return 'main';
    return ({attd:'tds','2+td':'tds2',dingers:'dingers',atgs:'atgs'})[p.feed] || p.sport;
  }
  function watchRow(p) {
    const page = sourcePage(p);
    const player = p.player || watchlistGamePlayer(p) || p.team || p.game;
    return { page, player, team:p.team, sport:p.sport, game:p.game, start:p.start, prop:p.prop,
      handicap:p.handicap, under:!!p.under, book:p.book, line:decimalToAmerican(p.net) };
  }
  function isSaved(p) {
    if (preview) return previewSaved().has(sampleId(p));
    const row = watchRow(p);
    return isWatchlisted(row.player, row.sport, row.page, row.prop, watchSelection(row));
  }
  function describe(p) {
    const name = p.player ? title(p.player) : String(watchRow(p).player).toUpperCase();
    const period = p.prop.replace(/(?:^|_)(?:(?:home|away)_)?(?:ml|spread|total)$/, '').replaceAll('_',' ').toUpperCase();
    const suffix = period ? ' · ' + period : '';
    if (/(?:^|_)ml$/.test(p.prop)) return [name, 'Moneyline' + suffix];
    if (/(?:^|_)spread$/.test(p.prop)) return [name, addPlus(Number(p.handicap)) + ' spread' + suffix];
    if (['atgs','attd','2+td','3+td'].includes(p.prop)) {
      const line = p.prop === 'atgs' && Number(p.handicap) > .5 ? Math.ceil(p.handicap) + '+ goals' : propLabel(p.prop);
      return [name, title(line) + (p.under ? ' · No' : ' · Yes')];
    }
    if (!numeric(p.handicap)) return [name, p.selection || title(propLabel(p.prop))];
    const label = /(?:^|_)total$/.test(p.prop) ? 'total' + suffix : propLabel(p.prop);
    return [name, `${p.under ? 'Under' : 'Over'} ${p.handicap} ${label}`];
  }

  const heading = dashboard ? 'h2' : 'h1';
  panel.innerHTML = `<div class="bp-heading">
    <${heading} id="bp-title">Best plays</${heading}>
    ${dashboard ? '<a id="bp-all">See all →</a>' : `<button id="bp-refresh" type="button" aria-label="Refresh best plays"><span id="bp-age">Refresh</span>${icon('M20 11a8 8 0 1 0-2 6M20 4v7h-7')}</button>`}
  </div>
  <div id="bp-controls" hidden>
    <select id="bp-book" aria-label="Sportsbook"></select>
    <select id="bp-sport" aria-label="Sport"></select>
    <select id="bp-sort" aria-label="Sort plays"><option value="floor">EV floor</option><option value="time">Soonest</option></select>
    <button type="button" id="bp-filter" aria-expanded="false" aria-controls="bp-extra" aria-label="Market filters">${icon('M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z')}</button>
  </div>
  <div id="bp-extra" hidden>
    <select id="bp-market" aria-label="Market"><option value="">All markets</option><option value="props">Player props</option><option value="main">Game lines</option></select>
    <button type="button" id="bp-reset">Reset filters</button>
  </div>
  <p id="bp-note" hidden></p><div id="bp-status" role="status">Loading best plays…</div>
  <div id="bp-columns" class="bp-grid" hidden><span>Play<span class="bp-mobile-time"> · ET</span></span><span class="bp-match-col">Matchup · ET</span><span>Best price</span><span>EV floor</span></div>
  <div id="bp-list"></div>
  <button type="button" id="bp-more" hidden>Show more</button>`;
  const dialog = document.createElement('dialog');
  dialog.id = 'bp-sheet';
  dialog.setAttribute('aria-labelledby','bp-detail-name');
  dialog.innerHTML = `<div class="bp-sheet-head"><span id="bp-detail-sport"></span><button id="bp-close" aria-label="Close details" type="button">${icon('M5 5l14 14M19 5 5 19')}</button></div><div id="bp-body"></div>`;
  document.body.append(dialog);
  $('close').onclick = () => dialog.close();
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => { activeKey = null; $('body').replaceChildren(); });

  const nav = document.createElement('nav');
  nav.id = 'bp-nav';
  nav.setAttribute('aria-label','Quick navigation');
  nav.innerHTML = `<a id="bp-home" href="${getPageUrl('dashboard')}">${icon('M3 10 12 3l9 7v10H3zM9 20v-7h6v7')}</a>
  <a id="bp-plays">${icon('M3 6h1m4 0h13M3 12h1m4 0h13M3 18h1m4 0h13')}</a>
  <a id="bp-saved">${icon('m12 2 3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5L7 14.5l-5-5 7-1z')}</a>
  <button id="bp-pages" type="button">${icon('M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z')}</button>`;
  ['Home','Plays','Saved','More'].forEach((name,i) => nav.children[i].append(name));
  document.getElementById('auth-buttons').before(nav);
  $('pages').onclick = e => { e.stopPropagation(); document.getElementById('page-picker-btn')?.click(); };
  function navigation() {
    const path = preview ? previewUrl : getPageUrl('best-plays');
    $('plays').href = path;
    $('saved').href = path + '#saved';
    if (dashboard) $('all').href = path;
    for (const child of nav.children) child.removeAttribute('aria-current');
    $(dashboard ? 'home' : savedOnly ? 'saved' : 'plays').setAttribute('aria-current','page');
  }

  function makeStar(p, expanded = false) {
    const row = watchRow(p);
    const star = preview ? document.createElement('button') : createWatchlistStar(row, {sourcePage:row.page, applyFees:false});
    if (preview) {
      const saved = isSaved(p);
      star.type = 'button';
      star.setAttribute('aria-pressed', String(saved));
      star.title = saved ? 'Remove from sample watchlist' : 'Save to sample watchlist';
      star.setAttribute('aria-label', star.title + ' · ' + describe(p).join(' '));
      star.textContent = saved ? '★' : '☆';
    }
    star.classList.add('bp-star');
    if (expanded) star.classList.add('bp-detail-star');
    star.onclick = async e => {
      if (preview) {
        const id = sampleId(p), saved = previewSaved();
        if (saved.has(id)) saved.delete(id); else saved.add(id);
        try { sessionStorage.setItem(sampleKey, JSON.stringify([...saved])); } catch {}
      } else {
        const ok = await toggleWatchlist(e, row.player, row.sport, row.team, row.page, row.prop,
          watchlistQuoteFromStar(star), watchSelection(row));
        if (!ok) return;
      }
      lastRender = '';
      render();
      if (dashboard) renderDashboard();
    };
    return star;
  }
  function when(p) {
    const start = new Date(p.start), tz = report.criteria.timezone;
    return start.toLocaleString('en-US',{timeZone:tz, hour:'numeric', minute:'2-digit',
      ...(localDay(start, tz) !== report.date ? {weekday:'short'} : {})});
  }
  function age(stamp) {
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(stamp)) / 60000));
    return !minutes ? 'Just now' : minutes < 60 ? minutes + ' min ago' : Math.floor(minutes/60) + ' h ago';
  }
  function logo(book, alt = '') {
    if (!Object.hasOwn(books, book)) return '';
    const asset = ({hr_az:'hr',hr_oh:'hr',kambi:'parx'})[book] || book;
    return `<img alt="${esc(alt)}" width="16" height="16" src="logos/${asset}.png">`;
  }
  // A reference pair is always in market order, even when the pick is on side two.
  // These are raw prices for comparison only. They never affect eligibility or EV.
  function comparison({best, offers}) {
    const teams = /(?:^|_)(?:ml|spread)$/.test(best.prop);
    const binary = ['attd','2+td','3+td','atgs'].includes(best.prop);
    const labels = teams ? ['Away','Home'] : binary ? ['Yes','No'] : ['Over','Under'];
    const short = teams ? 'Away/Home' : binary ? 'Yes/No' : 'O/U';
    const side = Number(!!best.under);
    const pairs = new Map();
    const valid = n => numeric(n) && Math.abs(Number(n)) >= 100;
    for (const offer of offers) {
      for (const [book, raw] of Object.entries(offer.reference_odds || {})) {
        if (book === best.book || !Array.isArray(raw)) continue;
        const pair = pairs.get(book) || [null,null];
        for (const i of [0,1]) {
          if (pair[i] == null && valid(raw[i])) pair[i] = Number(raw[i]);
        }
        if (pair.some(valid)) pairs.set(book, pair);
      }
    }
    for (const offer of offers.slice(1)) {
      const pair = pairs.get(offer.book) || [null,null];
      pair[side] = offer.odds;
      pairs.set(offer.book, pair);
    }
    const order = CURR_USER?.metadata?.[sourcePage(best) + '-order'];
    const saved = Array.isArray(order) ? order.filter(k => /^bookOdds[._]/.test(k)).map(k => k.slice(9)) : [];
    const codes = new Set([...saved, ...preferences, ...pairs.keys()]);
    const rows = [...codes].filter(code => pairs.has(code)).map(code => ({
      code, prices:pairs.get(code).map(price => price == null ? '—' : odds(price))
    }));
    return {labels,short,side,rows};
  }
  function bookStrip({labels,short,side,rows}) {
    if (!rows.length) return '';
    const quotes = rows.map(({code,prices}) => {
      const name = esc(bookName(code));
      const values = prices.map((price,i) =>
        `<span class="${i === side ? 'bp-side' : ''}">${esc(price)}</span>`).join('<span class="bp-slash">/</span>');
      return `<span class="bp-pair" title="${name} · ${labels.join(' / ')}">
        ${logo(code, bookName(code)) || name}<span>${values}</span></span>`;
    }).join('');
    return `<div class="bp-comparison"><span class="bp-side-label" title="${labels.join(' / ')}">${short}</span>
      <div class="bp-strip" role="region" tabindex="0" aria-label="Other books · ${labels.join(' / ')}">${quotes}</div></div>`;
  }
  function bookTable({labels,side,rows}) {
    if (!rows.length) return '';
    return `<table class="bp-book-table"><caption>Other sportsbooks</caption>
      <thead><tr><th scope="col">Book</th>${labels.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(({code,prices}) => `<tr><th scope="row">${logo(code)}${esc(bookName(code))}</th>
        ${prices.map((price,i) => `<td class="${i === side ? 'bp-side' : ''}">${esc(price)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table><p class="bp-help">Published prices before fees, including books outside your filters. A dash means no quote was available.</p>`;
  }
  function rowElement(entry) {
    const {key, best:p} = entry;
    const [name,line] = describe(p);
    const game = String(p.game).toUpperCase(), sport = String(p.sport).toUpperCase();
    const row = document.createElement('div');
    row.className = 'bp-row';
    row.dataset.key = key;
    row.innerHTML = `<button type="button" class="bp-open bp-grid" aria-haspopup="dialog">
      <span class="bp-selection"><strong>${esc(name)}<span class="bp-league">${esc(sport)}</span></strong><span>${esc(line)}</span>
      <small>${esc(game)} · <time>${esc(when(p))}</time></small></span>
      <span class="bp-match-col"><span>${esc(game)}</span><small>${esc(sport)} · ${esc(when(p))}</small></span>
      <span class="bp-quote"><strong>${esc(odds(p.odds))}</strong>
      <span>${logo(p.book)}${esc(bookName(p.book))}</span><small>Min ${esc(odds(p.minimum_odds))}</small></span>
      <span class="bp-edge"><strong>${esc(edge(p.floor_ev))}</strong><small>EV ${esc(edge(p.ev))}</small></span>
    </button>`;
    row.querySelector('button').onclick = () => {
      // Recheck timestamps even if the user just returned from a background tab.
      activeKey = key;
      render();
      if (activeKey) {
        dialog.showModal();
        dialog.scrollTop = 0;
      }
    };
    row.append(makeStar(p));
    if (!dashboard) row.insertAdjacentHTML('beforeend', bookStrip(comparison(entry)));
    return row;
  }
  function detail({best:p, offers}) {
    const [name,line] = describe(p);
    $('detail-sport').textContent = [p.sport.toUpperCase(),p.game.toUpperCase(),when(p) + ' ET'].join(' · ');
    const stat = (label,value) => `<div><small>${esc(label)}</small><strong>${esc(value)}</strong></div>`;
    const prices = offers.map((offer,index) => {
      const link = validLink(offer.link);
      const book = logo(offer.book) + esc(bookName(offer.book));
      return `<div class="bp-offer">
        <span>${link ? `<a target="_blank" rel="noopener noreferrer" href="${esc(link)}">${book} ↗</a>` : book}
          <small><time data-quote-time="${esc(offer.quote_updated)}">${esc(age(offer.quote_updated))}</time>${numeric(offer.liquidity) ? ' · $' + Math.round(offer.liquidity).toLocaleString() + ' liquidity' : ''}</small></span>
        <span class="bp-offer-right"><strong>${esc(odds(offer.odds))}</strong><small>Min ${esc(odds(offer.minimum_odds))}</small></span>
        <span class="bp-offer-right ${index === 0 ? 'bp-highlight' : ''}"><strong>${esc(odds(decimalToAmerican(offer.net)))}</strong><small>After fees</small></span>
      </div>`;
    }).join('');
    const refs = Object.entries(p.reference_probabilities || {}).filter(([,prob]) => numeric(prob))
      .map(([book,prob]) => `<span>${esc(bookName(book))} <b>${esc(pct(prob * 100))}</b></span>`).join('');
    const history = p.history && numeric(p.history.games) && p.history.games > 0 ?
      `<p>Recent results at this line · ${esc(p.history.hits)} of ${esc(p.history.games)} hits</p>` : '';
    const link = validLink(p.link);
    $('body').innerHTML = `<div class="bp-title-row"><div><h2 id="bp-detail-name">${esc(name)}</h2><p>${esc(line)}</p></div></div>
      <div class="bp-stats">${stat('EV floor',edge(p.floor_ev))}${stat('Estimated EV',edge(p.ev))}${stat('Fair odds',odds(p.fair_odds))}</div>
      <h3>Qualifying prices</h3>${prices}
      <p class="bp-help">Best after fees at ${esc(bookName(p.book))}. Look for ${esc(odds(p.minimum_odds))} or better while the reference prices hold.</p>
      ${link ? `<a class="bp-action" target="_blank" rel="noopener noreferrer" href="${esc(link)}">Open ${esc(bookName(p.book))} ↗</a>` : ''}
      ${bookTable(comparison({best:p,offers}))}
      ${refs ? `<h3>Reference probabilities</h3><div class="bp-refs">${refs}</div>` : ''}
      <p class="bp-help">The EV floor uses the more conservative reference estimates. It isn’t a win probability.</p>
      ${history}
      ${preview ? '<p class="bp-help">Local sample data. Saves stay in this tab.</p>' : ''}`;
    $('body').querySelector('.bp-title-row').append(makeStar(p,true));
  }

  function setOptions(select, options, value) {
    select.replaceChildren(...options.map(([key,name]) => new Option(name,key)));
    select.value = value;
  }
  function fillOptions() {
    const sources = [...report.picks, ...(report.coverage || [])];
    const values = (field,current) => [...new Set([...sources.map(p => p[field]), current].filter(Boolean))].sort();
    const sport = $('sport').value;
    setOptions($('sport'), [['','All sports'], ...values('sport',sport).map(code => [code, code.toUpperCase()])], sport);
    const books = values('book',scope === 'mine' ? '' : scope);
    setOptions($('book'), [...(preferences.length ? [['mine','My books']] : []),['','All books'],
      ...books.map(code => [code, bookName(code)])],scope);
    $('book').classList.toggle('bp-selected', scope === 'mine');
  }
  function status(text, link, href) {
    $('status').textContent = text;
    if (link) {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = link;
      $('status').append(' ',a);
    }
    $('status').hidden = !text;
  }
  function clear() {
    if (dialog.open) dialog.close();
    activeKey = null;
    report = null;
    lastRender = '';
    $('list').replaceChildren();
    for (const id of ['columns','controls','extra','note','more']) $(id).hidden = true;
    $('filter').setAttribute('aria-expanded','false');
    if (!dashboard) $('age').textContent = 'Refresh';
  }
  function render() {
    if (!report) return;
    const fresh = availablePicks(report, preview ? Date.parse(report.generated_at) : Date.now());
    const allowedBooks = scope === 'mine' ? preferences : scope ? [scope] : null;
    const sport = $('sport').value, market = $('market').value;
    const ranked = bestOffers(fresh, {sport,market,allowedBooks,soonest:$('sort').value === 'time'});
    const matches = savedOnly ? ranked.filter(({best}) => isSaved(best)) : ranked;
    const entries = matches.slice(0, dashboard ? 3 : limit);
    $('title').textContent = savedOnly ? 'Saved plays' : 'Best plays';
    $('columns').hidden = !entries.length;
    $('controls').hidden = dashboard;
    $('more').hidden = dashboard || matches.length <= limit;
    $('more').textContent = 'Show ' + Math.min(50, Math.max(0, matches.length - limit)) + ' more';
    $('book').classList.toggle('bp-selected', scope === 'mine');
    $('filter').classList.toggle('bp-selected', !!market);
    const notes = [];
    if (preview) notes.push('Sample data');
    if (dashboard) notes.push(scope === 'mine' ? 'My books' : 'All books');
    if (market) notes.push(market === 'main' ? 'Game lines' : 'Player props');
    if (!dashboard) {
      $('age').textContent = age(report.generated_at);
      $('age').title = 'Published ' + timeLabel(report.generated_at,report.criteria.timezone);
      if (!preview && IS_LOCALHOST && !CURR_SESSION) notes.push('Local feed · Sign in to save');
    }
    $('note').hidden = !notes.length;
    $('note').textContent = notes.join(' · ');
    const stale = report.date !== localDay(Date.now(),report.criteria.timezone)
      || Date.now() - Date.parse(report.generated_at) > report.criteria.max_age_minutes * 60000;
    if (error) status(error);
    else if (!entries.length && (stale || (!fresh.length && report.picks.length))) status('Waiting for fresh prices. Expired plays and games close to starting are hidden.');
    else if (!entries.length && savedOnly) status('No saved plays match the current feed.',preview ? 'Browse sample plays' : 'Open watchlist',preview ? previewUrl : getPageUrl('tracker'));
    else if (!entries.length && (sport || market || scope)) status('No qualifying plays match these filters.',scope === 'mine' && !dashboard ? 'Edit my books' : '',getPageUrl('profile#my-sportsbooks'));
    else if (!entries.length) status('No qualifying plays right now. The feed checks for new prices automatically.');
    else if (savedOnly && !preview) status('Showing saved plays with current qualifying prices.', 'Full watchlist ↗',getPageUrl('tracker'));
    else status(Object.keys(report.errors || {}).length ? 'Some sports are unavailable. Showing the feeds that loaded.' : '');
    // Preserve focus, scroll and the open selection on background polls.
    const signature = JSON.stringify([entries, CURR_USER?.metadata?.odds_format, savedOnly]);
    const changed = lastRender !== signature;
    if (changed) {
      const focused = document.activeElement, focusKey = focused.closest('.bp-row')?.dataset.key;
      const scroll = new Map([...$('list').querySelectorAll('.bp-strip')].map(strip =>
        [strip.closest('.bp-row').dataset.key, strip.scrollLeft]));
      const nodes = entries.map(rowElement);
      $('list').replaceChildren(...nodes);
      for (const row of nodes) {
        const strip = row.querySelector('.bp-strip');
        if (strip && scroll.get(row.dataset.key)) strip.scrollLeft = scroll.get(row.dataset.key);
      }
      lastRender = signature;
      const focusTarget = focused.matches('.bp-strip') ? '.bp-strip' : focused.matches('.bp-star') ? '.bp-star' : '.bp-open';
      if (focusKey) nodes.find(row => row.dataset.key === focusKey)?.querySelector(focusTarget)?.focus({preventScroll:true});
    }
    if (activeKey) {
      const selection = entries.find(row => row.key === activeKey);
      if (selection) {
        if (!dialog.open || changed) detail(selection);
        else $('body').querySelectorAll('[data-quote-time]').forEach(time => {
          time.textContent = age(time.dataset.quoteTime);
        });
      } else {
        activeKey = null;
        dialog.close();
        if (!savedOnly) status('That play is no longer available. The feed has been updated.');
      }
    }
  }

  async function refresh() {
    if (pending || owner === null) return;
    const current = version;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    pending = controller;
    if (!dashboard) $('refresh').disabled = true;
    try {
      let data;
      if (preview) data = sampleReport();
      else {
        const token = SB?.auth ? await getFreshAccessToken() : ACCESS_TOKEN;
        if (version !== current || owner !== (CURR_SESSION?.user?.id || 'guest')) return;
        const response = await fetch(API_BASE + '/api/recommendations', {
          headers:token ? {Authorization:'Bearer ' + token} : {}, cache:'no-store', signal:controller.signal
        });
        if (version !== current) return;
        if (response.status === 401 || response.status === 403) {
          access = response.status;
          clear();
          if (dashboard) panel.hidden = true;
          else if (access === 401) status('Sign in with your Sharp account to see Best plays.', 'Sign in', getPageUrl('profile'));
          else status('Best plays is included with Sharp.', 'View plans',getPageUrl('pricing'));
          return;
        }
        if (!response.ok) throw new Error('Feed unavailable');
        data = await response.json();
      }
      if (version !== current || !preview && owner !== (CURR_SESSION?.user?.id || 'guest')) return;
      access = 0;
      error = '';
      report = validate(data);
      fillOptions();
      render();
    } catch (err) {
      if (version !== current) return;
      error = 'Couldn’t refresh best plays. ' + (report ? 'Showing only unexpired prices.' : 'Please try again.');
      if (report) render();
      else status(error);
    } finally {
      clearTimeout(timer);
      if (version === current) {
        pending = null;
        if (!dashboard) $('refresh').disabled = false;
      }
    }
  }
  function resetFilters() {
    scope = preferences.length ? 'mine' : '';
    $('sport').value = $('market').value = '';
    $('sort').value = 'floor';
    limit = 50;
    if (report) fillOptions();
  }
  function connect() {
    const user = CURR_USER?.id && CURR_SESSION?.user?.id === CURR_USER.id ? CURR_USER : null;
    preview = IS_LOCALHOST && (dashboard ? !CURR_SESSION : requestedPreview);
    const next = preview ? 'preview' : user?.id || 'guest';
    const allowed = preview || (dashboard ? user?.tier === 'sharp' : !CURR_SESSION || !!user);
    const preferred = preview ? sampleBooks : user?.metadata?.sportsbooks;
    navigation();
    if (owner === next && allowed && !access && JSON.stringify(preferences) === JSON.stringify(preferred || [])) {
      if (report) render();
      return;
    }
    version++;
    pending?.abort();
    pending = null;
    access = 0;
    clear();
    owner = allowed ? next : null;
    panel.hidden = !allowed && dashboard;
    preferences = Array.isArray(preferred) ? [...preferred] : [];
    resetFilters();
    if (!allowed) {
      if (!dashboard) status('Waiting for your profile…');
      return;
    }
    status('Loading best plays…');
    refresh();
  }
  function view() {
    savedOnly = !dashboard && location.hash === '#saved';
    navigation();
    limit = 50;
    render();
  }
  window.addEventListener('hashchange', () => {
    view();
    if (!dashboard) window.scrollTo(0, 0);
  });
  view();
  if (!dashboard) {
    $('research').href = getPageUrl('recommendations');
    $('profile').href = getPageUrl('profile#my-sportsbooks');
    if (IS_LOCALHOST) {
      const link = document.createElement('a');
      link.href = requestedPreview ? getPageUrl('best-plays') : previewUrl;
      link.textContent = requestedPreview ? 'Use local API ↗' : 'Try sample data ↗';
      $('footer').append(link);
    }
    $('refresh').onclick = refresh;
    $('filter').onclick = () => {
      $('extra').hidden = !$('extra').hidden;
      $('filter').setAttribute('aria-expanded',String(!$('extra').hidden));
    };
    for (const id of ['market','sort','book','sport']) $(id).onchange = () => {
      scope = $('book').value;
      limit = 50;
      render();
    };
    $('reset').onclick = () => { resetFilters(); render(); };
    $('more').onclick = () => { limit += 50; render(); };
    if (requestedPreview) connect();
    else {
      window.addEventListener('ev-auth-changed', connect);
      handleSession().then(connect).catch(() => status('Couldn’t load your profile. Reload to try again.'));
    }
  }
  function poll() {
    if (document.hidden || !owner || preview || access) return;
    refresh();
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { render(); poll(); }
  });
  setInterval(poll, 30000);
  setInterval(() => { if (!document.hidden && !preview) render(); }, 10000);
  return { connect, previewWatchlist };
})();
