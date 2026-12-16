PAGE = 'dashboard';
const dash = id => document.getElementById('dash-' + id);
const dashboardPages = new Map(PAGE_SECTIONS.flatMap(section => section.pages.map(page =>
	[page.value, { ...page, section: section.key }])));

// Keep local examples out of the account, profile cache and saved-play cleanup.
const localDashboard = IS_LOCALHOST ? {
	page_favorites: ['nba', 'ncaab', 'nfl'],
	get watchlist() { return BestPlays.previewWatchlist(); },
	bets: [{ player: 'leon hayes', sport: 'nba', prop: 'pts', game: 'nyk @ chi',
		handicap: 24.5, under: true, book: 'fd', odds: 110, gameStart: Date.now() + 4 * 3600000 }],
	'nba-savedFilters': [{ name: 'Assists and rebounds' }],
	'ncaab-savedFilters': [{ name: 'Game lines' }],
	recent: [{ page: 'nba', query: 'Mason Reed' }, { page: 'nfl', query: 'Sam Carter' }],
	sportsbooks: ['fd', 'dk', 'mgm']
} : null;

function dashLink(parent, route, name, detail, price) {
	const link = document.createElement('a');
	link.className = 'dash-link';
	link.href = getPageUrl(route);
	const label = document.createElement('span');
	label.textContent = name;
	if (detail) {
		const sub = document.createElement('small');
		sub.textContent = detail;
		label.append(sub);
	}
	link.append(label);
	if (price) {
		const amount = document.createElement('strong');
		amount.textContent = price;
		const saved = document.createElement('small');
		saved.textContent = 'Saved odds';
		amount.append(saved);
		link.append(amount);
	}
	parent.append(link);
}
function dashEmpty(parent, message) {
	if (parent.childElementCount) return;
	const hint = document.createElement('p');
	hint.textContent = message;
	parent.append(hint);
}
function showDashboardPlays(parent, entries, isBet) {
	for (const entry of entries) {
		const pick = isBet ? entry : entry.quote || entry.selection || {};
		const sport = String(entry.sport || '').toUpperCase();
		const prop = watchlistProp(entry).replaceAll('_', ' ').toUpperCase();
		const sideMarket = /(?:^|_)(?:ml|spread)$/.test(entry.prop);
		const line = pick.handicap == null || /(?:^|_)ml$/.test(entry.prop) ? '' :
			sideMarket ? addPlus(pick.handicap) : (pick.under ? 'U' : 'O') + pick.handicap;
		const date = entry.gameStart ? new Date(entry.gameStart).toLocaleString('en-US', {
			month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : entry.gameDay;
		const label = [title(String(entry.player || entry)), line, prop].filter(Boolean).join(' · ');
		const detail = [sport, pick.game?.toUpperCase(), date, pick.book?.toUpperCase()].filter(Boolean).join(' · ');
		dashLink(parent, isBet ? 'tracker#bets' : 'tracker', label, detail, pick.odds ? oddsDisplay(plusFormatter(pick.odds)) : '');
	}
	dashEmpty(parent, isBet ? 'Add a bet in the tracker to see it here.' : 'Star a line on an odds page to save it here.');
}
async function renderDashboard() {
	const user = CURR_USER;
	const preview = IS_LOCALHOST && !CURR_SESSION;
	BestPlays.connect();
	const status = dash('status');
	const date = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
	dash('date').textContent = preview ? date + ' · Sample data' : date;
	if (!preview && (!user || !CURR_SESSION || user.id !== CURR_SESSION.user.id)) {
		dash('content').hidden = true;
		status.hidden = false;
		status.innerHTML = '<h2>Sign in to see your dashboard</h2><div class="profile-guest-actions"><button class="profile-button" onclick="loginWithGoogle()">Sign in with Google</button><button class="profile-button discord" onclick="loginWithDiscord()">Sign in with Discord</button></div>';
		return;
	}
	if (!preview) {
		await pruneSavedPlays();
		if (user !== CURR_USER || user.id !== CURR_SESSION?.user.id) return;
	}
	const meta = preview ? localDashboard : user.metadata || {};
	for (const section of ['favorites', 'plays', 'bets', 'presets', 'recent']) dash(section).replaceChildren();
	for (const value of meta.page_favorites || []) {
		const page = dashboardPages.get(value);
		if (page && value !== 'dashboard') dashLink(dash('favorites'), value, page.label);
	}
	dashEmpty(dash('favorites'), 'Open Pages and star the pages you use most.');
	dash('count').textContent = (meta.watchlist || []).length;
	showDashboardPlays(dash('plays'), meta.watchlist || [], false);
	showDashboardPlays(dash('bets'), meta.bets || [], true);
	for (const [key, items] of Object.entries(meta)) {
		if (!key.endsWith('-savedFilters') || !Array.isArray(items)) continue;
		const page = key.slice(0, -'-savedFilters'.length);
		const target = dashboardPages.get(page) || [...dashboardPages.values()].find(p => p.value.startsWith(page + '?'));
		if (!target) continue;
		for (const item of items) {
			const route = dashboardPages.has(item.page) ? item.page : target.value;
			dashLink(dash('presets'), route + '#savedFilter=' + encodeURIComponent(item.name), item.name, dashboardPages.get(route).label);
		}
	}
	dashEmpty(dash('presets'), 'Use Save As in Filters to keep a setup here.');
	for (const item of preview ? localDashboard.recent : dashboardSearchHistory()) {
		const page = dashboardPages.get(item.page);
		if (page) dashLink(dash('recent'), item.page + '#playerSearch=' + encodeURIComponent(item.query), item.query, page.label);
	}
	dash('clear').hidden = !dash('recent').childElementCount;
	dashEmpty(dash('recent'), 'Player searches from this tab will appear here.');
	dash('defaults').textContent = [meta.sportsbooks ? meta.sportsbooks.length + ' books' : 'All books',
		kellyFractionLabel(getProfileKellyFraction()) + ' Kelly in ' + getProfileKellyDisplay(), meta.odds_format === 'decimal' ? 'Decimal odds' : 'American odds'].join(' · ');
	status.hidden = true;
	dash('content').hidden = false;
}
dash('clear').onclick = () => {
	if (IS_LOCALHOST && !CURR_SESSION) localDashboard.recent = [];
	else if (CURR_USER?.id) sessionStorage.removeItem('player-searches:' + CURR_USER.id);
	renderDashboard();
};
window.addEventListener('ev-auth-changed', renderDashboard);
handleSession().then(() => { if (!CURR_USER || dash('content').hidden) return renderDashboard(); })
	.catch(() => { dash('status').textContent = 'Could not load your dashboard. Refresh to try again.'; });
