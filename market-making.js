import { quotePlan } from './market-making-model.mjs';

PAGE = 'market-making'; SPORT = '';
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const names = { kal: 'Kalshi', nv: 'Novig', px: 'ProphetX', circa: 'Circa', pn: 'Pinnacle', espn: 'theScore / ESPN', fd: 'FanDuel', dk: 'DraftKings' };
const labels = { ml: 'Moneyline', spread: 'Spread', total: 'Total', away_total: 'Away team total', home_total: 'Home team total', pts: 'Points', reb: 'Rebounds', ast: 'Assists', '3ptm': 'Threes', dd: 'Double-double', atgs: 'Anytime goal', attd: 'Anytime TD', hr: 'Home run' };
const props = { nba: ['pts', 'reb', 'ast', '3ptm', 'dd'], nhl: ['atgs'], nfl: ['attd'], mlb: ['hr'] };
const main = ['ml', 'spread', 'total', 'away_total', 'home_total'];
const keys = ['sport', 'scope', 'venue', 'market', 'method', 'search', 'references', 'reference_policy', 'one_sided'];
const book = code => names[code] || code;
const title = text => String(text || '').replace(/\b\w/g, c => c.toUpperCase());
const money = value => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const cents = value => value == null ? '—' : `${(value * 100).toFixed(2)}¢`;
const pct = value => `${(value * 100).toFixed(2)}%`;
const time = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) + ' ET' : 'Unknown time';
const outcome = (row, i = 0) => row.scope === 'main' && ['ml', 'spread'].includes(row.market)
  ? `${row.game.split(' @ ')[i].toUpperCase()}${row.market === 'spread' ? ` ${i ? -row.line : row.line}` : ''}`
  : `${i ? 'Under' : 'Over'} ${row.line}`;
const caption = row => `${row.player ? title(row.player) : row.game.toUpperCase()} · ${labels[row.market] || row.market}`;
let sessionKey = null, userId = '', token = '', allowed = false, dirty = false, result = null, selected = null, detail = null, plan = null;
let query, scanController, detailController, scanVersion = 0, detailVersion = 0, timer, clockDelta = 0, feeVenue = '';
const now = () => Date.now() + clockDelta;
const status = text => { $('request-status').textContent = text; };
const number = id => $(id).value.trim() === '' ? NaN : Number($(id).value);

function markets() {
  const previous = $('market').value;
  const supported = $('scope').value === 'main' ? main : props[$('sport').value] || [];
  $('market').innerHTML = '<option value="all">All supported</option>' + supported.map(value => `<option value="${value}">${labels[value]}</option>`).join('');
  if (supported.includes(previous)) $('market').value = previous;
  $('scope').querySelector('[value="player_props"]').disabled = !props[$('sport').value];
  if (!props[$('sport').value] && $('scope').value === 'player_props') { $('scope').value = 'main'; markets(); }
}
function readQuery() { return new URLSearchParams([...keys.map(key => [key, $(key).value]), ['offset', '0'], ['limit', '40']]); }
function cancelScan() { scanVersion++; scanController?.abort(); scanController = null; clearTimeout(timer); $('refresh').disabled = false; }
function clearDetail() {
  detailVersion++; detailController?.abort(); detailController = null; detail = null; plan = null;
  $('market-detail').hidden = true; $('depth-ladders').replaceChildren(); $('history-chart').replaceChildren();
  $('quote-title').textContent = 'Select a market'; $('quote-subtitle').textContent = 'Open a market to load its captured order book.';
  $('quote-results').replaceChildren(); $('save-draft').disabled = true; $('quote-status').textContent = 'Select a market first.'; $('save-status').textContent = '';
  $('refresh-detail').disabled = false;
}
function clearAll() { cancelScan(); clearDetail(); result = null; selected = null; allowed = false; $('maker-workspace').hidden = true; $('scan-rows').replaceChildren(); $('drafts').replaceChildren(); }
function access(code) {
  clearAll(); $('access-panel').hidden = false;
  $('access-title').textContent = code === 403 ? 'Market Making is included with Sharp' : 'Sign in with Sharp';
  $('access-login').hidden = code === 403; $('updated').textContent = 'Sharp access required'; status('');
}
async function request(action, params, controller) {
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(`${API_BASE}/api/market-making/${action}?${params}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || 'Unable to load snapshots.'), { status: response.status });
    return data;
  } finally { clearTimeout(timeout); }
}
function renderScan() {
  if (!result) return;
  $('scan-summary').textContent = `${result.total.toLocaleString()} matching venue markets · ordered by first-outcome headroom`;
  $('scan-rows').innerHTML = result.rows.map((row, index) => {
    const expired = now() >= Date.parse(row.valid_until);
    return `<tr data-selected="${selected?.id === row.id && selected?.venue === row.venue}"><td><strong>${esc(caption(row))}</strong><small>${esc(outcome(row))} · ${esc(row.player ? row.game.toUpperCase() : row.sport.toUpperCase())}</small><small>${esc(time(row.starts_at))}</small></td>
      <td data-label="Venue">${esc(book(row.venue))}</td><td data-label="Fair">${pct(row.fair.probabilities[0])}${row.fair.estimated ? '*' : ''}</td><td data-label="Bid / ask">${cents(row.bid)} / ${cents(row.ask)}</td><td data-label="Headroom" class="${row.headroom > 0 ? 'maker-green' : 'maker-muted'}">${cents(row.headroom)}</td><td><button type="button" data-open="${index}" ${expired ? 'disabled' : ''}>${expired ? 'Expired' : 'Inspect'}</button></td></tr>`;
  }).join('') || '<tr><td colspan="6">No fresh markets fit these filters. Try another reference blend, venue or market.</td></tr>';
  const offset = Number(query.get('offset') || 0);
  $('page-number').textContent = result.total ? `${offset + 1}–${offset + result.rows.length} of ${result.total}` : '0 results';
  $('previous').disabled = offset === 0; $('next').disabled = result.next_offset === null;
  $('available-books').textContent = result.available_reference_books.join(', ') || 'No book codes available.';
  const e = result.exclusions;
  $('coverage-note').textContent = `Excluded: ${e.unsupported_or_push} unsupported/push lines; ${e.no_reference} venue markets without usable references; ${e.no_fresh_venue} without fresh venue offers; ${e.crossed} locked/crossed offers. * Includes one-sided reference estimates.`;
}
async function refresh() {
  if (!token) { access(401); return; }
  if (dirty) return;
  cancelScan(); clearDetail(); const current = ++scanVersion;
  const controller = scanController = new AbortController(), started = Date.now(); $('refresh').disabled = true; status('Loading market snapshots…');
  try {
    const data = await request('scan', query, controller);
    if (current !== scanVersion || controller.signal.aborted) return;
    if (!Array.isArray(data.rows)) throw new Error('Invalid market snapshot.');
    if (Number.isFinite(Date.parse(data.as_of))) clockDelta = Date.parse(data.as_of) - started;
    result = data; allowed = true; $('access-panel').hidden = true; $('maker-workspace').hidden = false;
    $('updated').textContent = `Checked ${time(data.as_of)}`;
    renderScan(); renderDrafts(); status('');
    const row = selected && data.rows.find(row => row.id === selected.id && row.venue === selected.venue);
    if (row) openMarket(row); else selected = null;
  } catch (error) {
    if (current !== scanVersion) return;
    if ([401, 403].includes(error.status)) { access(error.status); return; }
    result = null; selected = null; $('scan-rows').replaceChildren(); $('scan-summary').textContent = 'No current scanner results';
    $('previous').disabled = $('next').disabled = true;
    status(error.name === 'AbortError' ? 'Snapshot request timed out. Refresh to try again.' : error.message);
  } finally {
    if (current === scanVersion) {
      scanController = null; $('refresh').disabled = false;
      timer = setTimeout(() => { if (!document.hidden && !dirty) refresh(); }, 60000);
    }
  }
}
async function openMarket(row) {
  clearDetail(); selected = row; renderScan();
  if (feeVenue !== row.venue) { $('fee').value = ''; feeVenue = row.venue; }
  const current = ++detailVersion, controller = detailController = new AbortController(), started = Date.now();
  $('quote-title').textContent = caption(row); $('quote-subtitle').textContent = book(row.venue); $('quote-status').textContent = 'Loading validated depth…';
  const params = new URLSearchParams(query); params.set('id', row.id); params.set('venue', row.venue);
  try {
    const data = await request('detail', params, controller);
    if (current !== detailVersion || controller.signal.aborted) return;
    if (data.status !== 'ok') throw new Error('This selection is no longer fresh. Refresh the scanner.');
    if (data.row?.id !== row.id || data.row.venue !== row.venue) throw new Error('The returned market does not match this selection.');
    if (Number.isFinite(Date.parse(data.as_of))) clockDelta = Date.parse(data.as_of) - started;
    detail = data; selected = data.row; renderDetail(); renderQuote();
  } catch (error) {
    if (current !== detailVersion) return;
    if ([401, 403].includes(error.status)) { access(error.status); return; }
    $('quote-status').textContent = error.name === 'AbortError' ? 'Depth request timed out. Inspect the market again.' : error.message;
  } finally { if (current === detailVersion) { detailController = null; $('refresh-detail').disabled = false; } }
}
function source() { return detail?.depth?.sources?.find(item => item.book === detail.row.venue); }
function renderDetail() {
  const row = detail.row, depth = source(); $('market-detail').hidden = false;
  $('detail-venue').textContent = `${book(row.venue)} / ${row.sport.toUpperCase()}`; $('detail-title').textContent = caption(row);
  $('detail-time').textContent = `Game ${time(row.starts_at)} · depth ${depth?.updated_at ? time(depth.updated_at) : 'unavailable'}`;
  $('fair-details').innerHTML = row.fair.used.map(item => `<div class="maker-reference"><strong>${esc(book(item.book))}</strong> · ${(item.normalized_weight * 100).toFixed(0)}% weight<small>${esc(item.raw_prices)} · ${item.probabilities.map(pct).join(' / ')}</small><small>${esc(time(item.updated_at))} · ${item.basis.every(b => b === 'paired_prices') ? 'Paired prices' : 'Estimated opposite'}</small></div>`).join('') +
    (row.fair.excluded.length ? `<p class="maker-muted">Excluded references: ${row.fair.excluded.map(item => `${esc(book(item.book))} (${esc(item.reason.replaceAll('_', ' '))})`).join(', ')}.</p>` : '');
  $('depth-status').textContent = depth?.status === 'current' ? 'Captured resting bids. Stakes are dollars committed by existing orders; payout is the gross amount if that outcome wins. These are not completed trades.' : 'Depth is unavailable, stale or invalid for this selection. Paper quoting is disabled.';
  $('depth-ladders').innerHTML = depth?.status === 'current' ? row.sides.map((side, index) => {
    const ladder = depth.sides.find(item => item.side === side);
    return `<div class="maker-ladder"><h3>${esc(outcome(row, index))}</h3><p class="maker-muted">Fair ${pct(row.fair.probabilities[index])}</p><table class="maker-table"><thead><tr><th>Bid</th><th>Stake</th><th>Payout</th></tr></thead><tbody>${(ladder?.levels || []).slice(0, 8).map(level => `<tr><td class="maker-green">${cents(level.probability)}</td><td>${money(level.available_stake_usd)}</td><td>${money(level.payout_usd)}</td></tr>`).join('') || '<tr><td colspan="3">No captured bids</td></tr>'}</tbody></table><p class="maker-muted">${ladder?.truncated || ladder?.levels.length > 8 ? 'Showing a partial ladder.' : 'All captured levels shown.'}</p></div>`;
  }).join('') : '';
  $('history-side').innerHTML = row.sides.map((side, index) => `<option value="${index}">${esc(outcome(row, index))}</option>`).join(''); renderHistory();
}
function renderHistory() {
  const history = detail?.history?.sides?.[Number($('history-side').value)];
  $('history-chart').replaceChildren(); $('history-legend').replaceChildren(); $('history-table').replaceChildren(); $('history-data').hidden = true;
  if (!history?.points?.length || history.status !== 'ok') { $('history-status').textContent = 'No matching recorded prices for this exact event, line and outcome.'; return; }
  $('history-status').textContent = 'Captured raw offers · implied probability before fees · Eastern time. Quotes carry forward between captures; gaps are unavailable prices. Daily history, not trades or historical fair value.' + (history.truncated ? ' Capture history is truncated.' : '');
  const probability = odds => typeof odds === 'number' && Math.abs(odds) >= 100 ? odds > 0 ? 100 / (100 + odds) : -odds / (100 - odds) : null;
  const points = history.points, colors = ['#72e4b1', '#74b8ff', '#e7ba7c', '#c5a1ff'];
  const first = Date.parse(points[0].at), last = Date.parse(points.at(-1).at), all = points.flatMap(point => history.books.map(b => probability(point.prices[b]))).filter(p => p !== null);
  if (!all.length) { $('history-status').textContent = 'No captured prices for these books.'; return; }
  const low = Math.max(0, Math.min(...all) - .03), high = Math.min(1, Math.max(...all) + .03);
  const x = stamp => 48 + (Date.parse(stamp) - first) / Math.max(1, last - first) * 704, y = p => 220 - (p - low) / (high - low) * 190;
  const paths = history.books.map((b, index) => {
    let active = false, path = '', dots = '';
    for (const point of points) {
      const p = probability(point.prices[b]); if (p === null) { active = false; continue; }
      const px = x(point.at).toFixed(2), py = y(p).toFixed(2);
      path += active ? `H${px}V${py}` : `M${px},${py}`; active = true;
      dots += `<circle cx="${px}" cy="${py}" r="1.6" fill="${colors[index]}"><title>${esc(book(b))}: ${pct(p)} · ${esc(time(point.at))}</title></circle>`;
    }
    return `<path d="${path}" fill="none" stroke="${colors[index]}" stroke-width="2"/>${dots}`;
  }).join('');
  $('history-chart').innerHTML = `<svg class="maker-chart" viewBox="0 0 800 260" role="img" aria-label="Recorded implied probabilities for ${esc(outcome(detail.row, Number($('history-side').value)))}">${[low, (low + high) / 2, high].map(p => `<line x1="48" x2="752" y1="${y(p)}" y2="${y(p)}"/><text x="3" y="${y(p) + 4}">${(p * 100).toFixed(1)}%</text>`).join('')}${paths}<text x="48" y="246">${esc(time(points[0].at))}</text><text x="752" y="246" text-anchor="end">${esc(time(points.at(-1).at))}</text></svg>`;
  $('history-legend').innerHTML = history.books.map((b, i) => `<span style="--series:${colors[i]}">${esc(book(b))}</span>`).join('');
  $('history-data').hidden = false;
  $('history-table').innerHTML = `<table class="maker-table"><thead><tr><th>Captured / observed</th>${history.books.map(b => `<th>${esc(book(b))}</th>`).join('')}</tr></thead><tbody>${points.slice(-20).map(point => `<tr><td>${esc(time(point.at))}${point.carried ? `<small>Carried from ${esc(time(point.observed_at))}</small>` : ''}</td>${history.books.map(b => `<td>${point.prices[b] == null ? '—' : esc(point.prices[b] > 0 ? '+' + point.prices[b] : point.prices[b])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
function renderQuote() {
  $('quote-results').replaceChildren(); $('save-draft').disabled = true; plan = null;
  if (!detail || !allowed) return;
  plan = quotePlan(detail.row, source(), { edge_cents: number('edge'), fee_cents: number('fee'), step_cents: number('step'), payout: number('payout') }, now());
  $('quote-status').textContent = plan.status === 'ok' ? `Valid through ${time(plan.valid_until)} · modeled fee reserve, not a venue fee quote` : plan.reason;
  if (plan.status !== 'ok') return;
  $('quote-results').innerHTML = plan.quotes.map((quote, index) => `<div class="maker-quote"><div><b>Bid ${esc(outcome(detail.row, index))}</b><p class="maker-muted">${esc(quote.position)}</p></div><strong>${cents(quote.price)}</strong><small>Net modeled edge ${quote.edge_cents.toFixed(2)}¢ / $1 payout · cash ${money(quote.cash)}</small><small>${money(quote.competing_payout)} captured competing payout at/above bid${quote.depth_truncated ? ' (partial book)' : ''}; queue position unknown.</small></div>`).join('') + `<div class="maker-totals"><p><span>Cash for both bids + reserves</span><strong>${money(plan.total_cash)}</strong></p><p><span>If both fill equally and settle binary</span><strong class="maker-green">${money(plan.matched_pair_profit)}</strong></p><p><span>Maximum loss if only one fills</span><strong>${money(plan.single_fill_max_loss)}</strong></p></div><p class="maker-muted">One-sided fills can lose. Both fills and binary settlement are assumptions, not guaranteed profit.</p>`;
  $('save-draft').disabled = !userId;
}
function draftKey() { return `ev-maker-paper-v1:${userId}`; }
function drafts() {
  if (!userId || !allowed) return [];
  try { const raw = localStorage.getItem(draftKey()); if (!raw || raw.length > 500000) return []; const values = JSON.parse(raw); return Array.isArray(values) ? values.filter(v => typeof v.title === 'string' && Array.isArray(v.quotes) && v.quotes.length === 2 && v.quotes.every(q => Number.isFinite(q.price)) && Number.isFinite(v.total_cash) && Number.isFinite(Date.parse(v.created_at))).slice(0, 40) : []; } catch { return []; }
}
function renderDrafts() {
  if (!allowed) { $('drafts').replaceChildren(); return; }
  $('drafts').innerHTML = drafts().map(item => `<div class="maker-draft"><div><strong>${esc(item.title)}</strong><small>${esc(book(item.venue))} · saved ${esc(time(item.created_at))} · ${now() >= Date.parse(item.valid_until) ? 'Source quotes expired' : 'Source quotes within captured validity'}</small><small>${esc(item.references)} · ${esc(item.method)} · fee reserve ${esc(item.inputs?.fee_cents)}¢ / $1 payout</small></div><div>${item.quotes.map(q => `${esc(q.side)} ${cents(q.price)}`).join(' / ')}<small>${money(item.total_cash)} modeled cash · Draft, never submitted</small></div></div>`).join('') || '<p class="maker-muted">No paper drafts saved on this browser for your account.</p>';
}
$('save-draft').addEventListener('click', () => {
  renderQuote(); if (plan?.status !== 'ok' || !userId || !allowed) return;
  const entry = { ...plan, id: detail.row.id, venue: detail.row.venue, title: caption(detail.row), created_at: new Date(now()).toISOString(),
    references: query.get('references'), method: query.get('method'), one_sided: query.get('one_sided'), reference_policy: query.get('reference_policy'),
    snapshot: detail.snapshot, depth_updated_at: source().updated_at, market_id: source().market_id, reference_details: detail.row.fair.used,
    selection: { sport: detail.row.sport, game: detail.row.game, player: detail.row.player, market: detail.row.market, line: detail.row.line, starts_at: detail.row.starts_at } };
  try { localStorage.setItem(draftKey(), JSON.stringify([entry, ...drafts()].slice(0, 40))); renderDrafts(); $('save-status').textContent = 'Paper draft saved. No order was submitted.'; }
  catch { $('save-status').textContent = 'Browser storage is unavailable; this draft was not saved.'; }
});
$('clear-drafts').addEventListener('click', () => { if (userId && allowed) { try { localStorage.removeItem(draftKey()); renderDrafts(); } catch { status('Browser storage is unavailable.'); } } });
$('quote-inputs').addEventListener('input', () => { $('save-status').textContent = ''; renderQuote(); });
$('quote-inputs').addEventListener('submit', event => event.preventDefault());
$('history-side').addEventListener('change', renderHistory);
$('scan-rows').addEventListener('click', event => { const button = event.target.closest('[data-open]'); if (button && !dirty && result) openMarket(result.rows[Number(button.dataset.open)]); });
$('maker-filters').addEventListener('input', () => { dirty = true; cancelScan(); clearDetail(); selected = null; result = null; $('scan-rows').replaceChildren(); $('scan-summary').textContent = 'Filters changed'; $('previous').disabled = $('next').disabled = true; status('Apply your filters with Scan markets.'); });
['sport', 'scope'].forEach(id => $(id).addEventListener('change', markets));
$('maker-filters').addEventListener('submit', event => { event.preventDefault(); query = readQuery(); dirty = false; selected = null; const url = new URL(location.href); url.search = query; history.replaceState(null, '', url); refresh(); });
$('refresh').addEventListener('click', () => { if (dirty) { query = readQuery(); dirty = false; } refresh(); });
$('refresh-detail').addEventListener('click', () => { if (selected) openMarket(selected); });
$('previous').addEventListener('click', () => { query.set('offset', String(Math.max(0, Number(query.get('offset')) - 40))); selected = null; refresh(); });
$('next').addEventListener('click', () => { if (result?.next_offset != null) { query.set('offset', String(result.next_offset)); selected = null; refresh(); } });
document.addEventListener('visibilitychange', () => { if (document.hidden) { cancelScan(); clearDetail(); } else if (!dirty) refresh(); });
window.addEventListener('pagehide', () => { cancelScan(); clearDetail(); });
setInterval(() => { if (!document.hidden && allowed) { renderQuote(); renderDrafts(); if (result?.rows.some(row => now() >= Date.parse(row.valid_until))) renderScan(); } }, 5000);
for (const id of ['account-link', 'access-login']) $(id).href = `profile${HTML}`;
$('access-pricing').href = `pricing${HTML}`;
const initial = new URL(location.href).searchParams;
for (const key of keys.filter(key => key !== 'market')) if (initial.has(key)) $(key).value = initial.get(key);
markets(); if (initial.has('market')) $('market').value = initial.get('market'); query = readQuery();
function sessionChanged(session) {
  const key = `${session?.user?.id || ''}:${session?.access_token || ''}`;
  if (sessionKey === key) return;
  sessionKey = key; clearAll(); token = session?.access_token || ''; ACCESS_TOKEN = token; userId = session?.user?.id || ''; feeVenue = ''; $('fee').value = '';
  $('account-link').textContent = token ? 'My account' : 'Sign in';
  refresh();
}
async function boot() {
  try {
    if (!SB) throw new Error();
    SB.auth.onAuthStateChange((_event, session) => queueMicrotask(() => sessionChanged(session)));
    const { data, error } = await SB.auth.getSession(); if (error) throw error;
    if (sessionKey === null) sessionChanged(data.session);
  } catch { clearAll(); status('Sign-in service unavailable. Reload to try again.'); }
}
boot();
