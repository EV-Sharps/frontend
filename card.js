let ALL_CARD_DATA = [];

// oppRank is a plain rank number on most pages, but on NFL/TDS pages it's a dict of
// {statKey: {rank, ...}} bundling several opponent-defense stats together (e.g.
// "opp-pass-yds", "opp-rz-scoring-pct") - rendering that dict directly produces
// "[object Object]". Picks out the one rank relevant to the current page/prop,
// mirroring the same per-page key selection rankingFormatter uses for the table column.
function resolveOppRankValue(data) {
	const value = data?.oppRank;
	if (value == null || typeof value !== "object") return value;
	if (PAGE === "nfl") {
		const keys = {
			pass_yds: "opp-pass-yds", rec_yds: "opp-pass-yds", rush_yds: "opp-rush-yds",
			rec: "opp-cmp", pass_cmp: "opp-cmp", pass_td: "opp-pass-td",
			pass_att: "opp-pass-att", rush_att: "opp-rush-att"
		};
		const key = keys[data.prop];
		return (key && value[key]) ? value[key]["rank"] : null;
	}
	if (["tds", "tds2", "ftd"].includes(PAGE)) {
		if (data.player?.includes("d/st")) return null;
		return value["opp-rz-scoring-pct"]?.rank ?? null;
	}
	return null;
}

if (typeof tableReady !== "undefined") {
	tableReady.then(() => {
		initializeWatchlistTable(TABLE);
		initializeCardBookOrder(TABLE);
	});
}

let MASTER_DATA = [];
let CURRENT_CARD_INDEX = 0;
const CARDS_PER_LOAD = 20;
// Flag to prevent loading multiple batches simultaneously
let IS_LOADING_CARDS = false;

function cardStateKey(rowData) {
  const liveMainId = liveNflMainIdentity(rowData);
  if (liveMainId) return `cardOpen:${liveMainId}`;
  const player = (rowData.player || "").trim();
  const prop   = (rowData.prop || "").trim();
  const line   = String(rowData.handicap ?? "");
  const side   = rowData.under ? "U" : "O";

  return `cardOpen:${player}|${prop}|${side}|${line}`;
}

function clearCardOpenState() {
  Object.keys(localStorage)
    .filter(k => k.startsWith("cardOpen:"))
    .forEach(k => localStorage.removeItem(k));
}

clearCardOpenState();

function initializeCards(data) {
	MASTER_DATA = data;
	populateHandicapFilter(data);
	applyFilters();
}

function populateHandicapFilter(data) {
	const sel = document.getElementById("handicap-filter");
	if (!sel) return;
	const current = sel.value;
	const values = [...new Set(data.map(r => r.handicap).filter(h => h != null))].sort((a, b) => parseFloat(a) - parseFloat(b));
	sel.innerHTML = `<option value="">All Lines</option>` + values.map(v => `<option value="${v}">${v}</option>`).join("");
	if (values.includes(parseFloat(current)) || current === "") sel.value = current;
}

function applyFilters() {
	const searchTerm = document.getElementById("player-search").value.toLowerCase();
	const handicapSel = document.getElementById("handicap-filter");
	const handicap = handicapSel ? handicapSel.value : "";

	const filtered = MASTER_DATA.filter(row => {
		const liveMain = liveNflMainMarket(row);
		const searchName = liveMain ? `${liveMain.player} ${row.game || ''}`.toLowerCase() : row.player;
		if (searchName && !searchName.includes(searchTerm)) return false;
		if (handicap !== "" && String(row.handicap) !== String(handicap)) return false;
		return true;
	});

	renderCards(filtered);
}

const debouncedApplyFilters = debounce(applyFilters, 400);
if (document.getElementById("player-search")) {
	document.getElementById("player-search").addEventListener("input", () => {
		debouncedApplyFilters();
	});
}

// Inject handicap dropdown next to player search
(function injectHandicapFilter() {
	const search = document.getElementById("player-search");
	if (!search || document.getElementById("handicap-filter")) return;
	const sel = document.createElement("select");
	sel.id = "handicap-filter";
	sel.innerHTML = `<option value="">All Lines</option>`;
	sel.addEventListener("change", applyFilters);
	search.parentNode.insertBefore(sel, search.nextSibling);
})();

function loadMoreCards() {
	if (IS_LOADING_CARDS) return;
	
	const container = document.getElementById("card-container");
	const data = ALL_CARD_DATA;
	
	const endIndex = Math.min(CURRENT_CARD_INDEX + CARDS_PER_LOAD, data.length);
	
	if (CURRENT_CARD_INDEX >= data.length) {
		return;
	}
	
	IS_LOADING_CARDS = true;
	
	const fragment = document.createDocumentFragment();
	
	for (let i = CURRENT_CARD_INDEX; i < endIndex; i++) {
		const rowData = data[i];
		const uniqueId = liveNflMainIdentity(rowData) || `${rowData.player}-${rowData.prop}-${rowData.line}-${rowData.ouIdx}`;
		
		// Use the existing function to create the card
		const newCard = createNewCard(rowData, uniqueId);
		fragment.appendChild(newCard);
	}
	
	container.appendChild(fragment);
	
	CURRENT_CARD_INDEX = endIndex;
	IS_LOADING_CARDS = false;
	
	// The grid grows with its cards, so its scrollHeight and clientHeight stay
	// equal even after thousands of cards. Measure the actual scrolling viewport
	// instead; hidden/zero-height views must never drain the entire feed either.
	const viewport = document.getElementById("table-container");
	if (viewport?.clientHeight > 0 && viewport.getClientRects().length
		&& viewport.scrollHeight <= viewport.clientHeight && CURRENT_CARD_INDEX < data.length) {
		loadMoreCards();
	}
}

function handleScroll() {
	const container = document.getElementById("table-container");
	
	const scrollTriggerDistance = 200;
	const scrolledNearBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - scrollTriggerDistance;

	//console.log(scrolledNearBottom, CURRENT_CARD_INDEX)

	if (scrolledNearBottom && !IS_LOADING_CARDS && CURRENT_CARD_INDEX < ALL_CARD_DATA.length) {
		loadMoreCards();
	}
}

function dMetricPill(label, value, color) {
	if (value === undefined || value === null || value === "") return "";
	const colorStyle = color ? `color:${color};` : "";
	return `<div class="metric-pill" style="min-width:48px;">
		<div style="font-weight:600;font-size:0.8rem;${colorStyle}">${value}</div>
		<div style="opacity:0.75;font-size:0.68rem;">${label}</div>
	</div>`;
}

function dPctPill(label, value, pct, invertPct) {
	if (value === undefined || value === null || value === "") return "";
	const p = invertPct ? (pct ? 100 - pct : null) : pct;
	const color = getPercentileColor(label, p);
	const display = typeof value === "number" && value < 1 && value > 0
		? String(value.toFixed(3)).replace(/^0/, "")
		: (typeof value === "number" ? value.toFixed(1) : value);
	return dMetricPill(label, display, color);
}

function renderDingersMetrics(r) {
	const pd = r.pitcherData || {};
	const sv = r.savant || {};
	const bp = r.batter_percs || {};
	const pc = r.percs || {};

	// ERA color: low is bad for HR (green ERA = bad for batter)
	function eraColor(v) {
		const n = parseFloat(v);
		if (!n) return "";
		if (n <= 3.5) return "#e53935";
		if (n >= 4.5) return "#33cc66";
		return "#aaaaaa";
	}

	// xwOBA/xBA: higher = better for batter
	function xwobaColor(v) {
		const n = parseFloat(v);
		if (!n) return "";
		if (n >= 0.370) return "#33cc66";
		if (n < 0.310) return "#e53935";
		return "#aaaaaa";
	}
	function xwobaColorInv(v) {
		const n = parseFloat(v);
		if (!n) return "";
		if (n >= 0.370) return "#e53935";
		if (n < 0.310) return "#33cc66";
		return "#aaaaaa";
	}
	function fmtWoba(v) {
		const n = parseFloat(v);
		return n ? String(n.toFixed(3)).replace(/^0/, "") : "";
	}

	const pitcherSection = r.pitcher ? `
		<div style="display:flex;flex-direction:column;gap:4px;">
			<div style="font-size:0.7rem;font-weight:600;opacity:0.6;text-transform:uppercase;letter-spacing:0.5px;">Pitcher: ${title(r.pitcher)} (${r.pitcherLR})</div>
			<div style="display:flex;gap:6px;flex-wrap:wrap;">
				${dMetricPill("ERA", pd.p_era || "", eraColor(pd.p_era))}
				${dPctPill("OPS", pd.on_base_plus_slg, 100 - pd.on_base_plus_slgPercentile, false)}
				${dMetricPill("xwOBA", fmtWoba(pd.xwoba), xwobaColor(pd.xwoba))}
				${dMetricPill("HR/PA%", pc.hr_pa !== undefined ? pc.hr_pa : "", getPercentileColor("percs.hr_pa", pc.hr_rate_percentile))}
				${dMetricPill("HRs", pc.home_run !== undefined ? pc.home_run : "", "")}
				${dMetricPill("BvP", r.bvp || "", "")}
				${dPctPill("Fly%", pd.flyballs_percent, pd.flyballs_percentPercentile, false)}
				${dPctPill("Pull%", pd.pull_percent, 100 - pd.pull_percentPercentile, false)}
				${dPctPill("Avg LA", pd.launch_angle_avg, pd.launch_angle_avgPercentile, false)}
				${dPctPill("SwSp%", pd.sweet_spot_percent, 100 - pd.sweet_spot_percentPercentile, false)}
				${dPctPill("EVelo", pd.exit_velocity_avg, pd.exit_velocity_avgPercentile, false)}
				${dPctPill("HH%", pd.hard_hit_percent, 100 - pd.hard_hit_percentPercentile, false)}
				${dPctPill("BRL%", pd.barrel_batted_rate, 100 - pd.barrel_batted_ratePercentile, false)}
			</div>
		</div>
	` : "";

	const batterSection = `
		<div style="display:flex;flex-direction:column;gap:4px;">
			<div style="font-size:0.7rem;font-weight:600;opacity:0.6;text-transform:uppercase;letter-spacing:0.5px;">Batter</div>
			<div style="display:flex;gap:6px;flex-wrap:wrap;">
				${dPctPill("OPS", sv.on_base_plus_slg, 100 - sv.on_base_plus_slgPercentile, false)}
				${dMetricPill("HR/PA%", bp.hr_pa !== undefined ? bp.hr_pa : "", getPercentileColor("batter_percs.hr_pa", bp.hr_rate_percentile))}
				${dMetricPill("HRs", bp.home_run !== undefined ? bp.home_run : "", "")}
				${dMetricPill("xwOBA", fmtWoba(sv.est_woba), xwobaColor(sv.est_woba))}
				${dPctPill("Fly%", sv.flyballs_percent, sv.flyballs_percentPercentile, false)}
				${dPctPill("Pull%", sv.pull_percent, 100 - sv.pull_percentPercentile, false)}
				${dPctPill("Avg LA", sv.launch_angle_avg, sv.launch_angle_avgPercentile, false)}
				${dPctPill("SwSp%", sv.sweet_spot_percent, sv.sweet_spot_percentPercentile, false)}
				${dPctPill("EVelo", sv.exit_velocity_avg, sv.exit_velocity_avgPercentile, false)}
				${dPctPill("HH%", sv.hard_hit_percent, sv.hard_hit_percentPercentile, false)}
				${dPctPill("BRL%", sv.barrels_per_bip, sv.barrels_per_bipPercentile, false)}
			</div>
		</div>
	`;

	return `<div style="display:flex;flex-direction:column;gap:8px;padding:4px 0;">${pitcherSection}${batterSection}</div>`;
}

function plusMinusCardFormatter(cell) {
	let value = cell.getValue();
	let colorClass = "negative";
	if (value >= 0) {
		colorClass = "positive";
		value = `+${value}`;
	}
	return `<span class="${colorClass}">${value}</span>`;
}

function evCardFormatter(row) {
	let value = row.ev;
	let colorClass = "negative";
	if (value >= 0) {
		colorClass = "positive";
		value = `+${value}`;
	}
	if (["outliers", "atgs2", "dingers2", "tds2"].includes(PAGE)) {
		const percentage = Number.isFinite(row.outlierPct) ? `${(row.outlierPct * 100).toFixed(2)}%` : "-";
		return `<span class="ev-value">${percentage}</span><span style=""> from devig</span>`;
	}
	return `<span class="ev-value ${colorClass}">${value}%</span><span style="">EV</span>`;
}

function bookContent(cell) {
	const value = cell.getValue();
	return `<span></span>`;
}



function sliceLogs(logs, interval) {
	const start = Math.max(0, logs.length - interval);
	const slicedLogs = logs.slice(start);
	const slicedIndices = Array.from({ length: slicedLogs.length }, (_, i) => i + 1);
	
	return { slicedLogs, slicedIndices };
}

function renderCardSnapShare(rowData) {
	const weekly = rowData.usage && typeof NflUsage !== "undefined";
	const value = weekly ? NflUsage.render(rowData, NflUsage.snapSpec)
		: renderSnapShare(rowData.snaps, rowData.blurred);
	return `<div class="metric-pill snap-share-pill">${value}<span>Snap %<br>${weekly ? "Latest week" : "Last game"}</span></div>`;
}

function cardHitRates(rowData) {
	const rates = { ...rowData.hitRates };
	if (!["nfl", "tds", "tds2", "ftd"].includes(PAGE)) return rates;
	const number = value => {
		if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "") return null;
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	};
	const hasRate = key => number(rates[key]?.p) != null;
	const logs = (Array.isArray(rowData.logs) ? rowData.logs : []).map(number).filter(value => value != null);
	const line = number(rowData.prop === "2+td" ? 1.5 : rowData.prop === "3+td" ? 2.5 : rowData.handicap);
	const under = rowData.ouIdx == null ? !!rowData.under : rowData.ouIdx == 1;
	// Older football feeds supply season logs and scalar rates instead of hitRates.
	if (logs.length && line != null) {
		for (const [key, count] of [["szn", logs.length], ["L5", 5], ["L10", 10], ["L20", 20]]) {
			if (hasRate(key)) continue;
			const recent = logs.slice(-count);
			const w = recent.filter(value => under ? value < line : value > line).length;
			rates[key] = { w, t: recent.length, p: Math.round(100 * w / recent.length) };
		}
	}
	for (const [key, value] of [["szn", rowData.hitRate], ["lyr", rowData.hitRateLYR]]) {
		const p = number(value);
		if (!hasRate(key) && p != null && p >= 0 && p <= 100) rates[key] = { p };
	}
	return rates;
}

function cardFairHitRate(fairVal) {
	if (!['number', 'string'].includes(typeof fairVal) || String(fairVal).trim() === '') return null;
	const odds = Number(fairVal);
	if (!Number.isFinite(odds) || Math.abs(odds) < 100) return null;
	return 100 * (odds > 0 ? 100 / (odds + 100) : -odds / (100 - odds));
}

function renderTrends(trends, prop, { fairVal, history = false, blurred = false } = {}) {
	const LABELS = {
		lyr: "Last Yr",
		szn: "Year",
		career: "Career",
		bvt: "vs Opp"
	};
	const ORDER = ["lyr", "szn", "L5", "L10", "L20", ...(history ? ["career", "bvt"] : [])];
	// Both fairVal and hitRates already describe the row's selected Over/Under side.
	const fairRate = blurred ? null : cardFairHitRate(fairVal);
	const pills = ORDER
		.filter(k => trends?.[k]?.p != null && trends[k].p !== "" && Number.isFinite(Number(trends[k].p))
			&& (trends[k].t == null || Number(trends[k].t) > 0))
		.map(k => {
			const { w, t } = trends[k];
			const p = Number(trends[k].p);
			const label = LABELS[k] ?? k;
			const counts = Number.isFinite(Number(w)) && Number(t) > 0 && w != null
				? `<div class="trend-frac">${Number(w)}/${Number(t)}</div>` : "";

			const gap = fairRate == null ? null : p - fairRate;
			const tone = gap == null ? '' : Math.abs(gap) < 1e-9 ? 'mid' : gap > 0 ? 'good' : 'bad';
			// Fade from a light tint near fair value to full color at a 20-point gap.
			const tint = tone === 'good' || tone === 'bad'
				? ` style="--trend-tint:${(0.12 + 0.63 * Math.min(Math.abs(gap) / 20, 1)).toFixed(3)}"` : '';
			const comparison = fairRate == null ? 'Fair value unavailable'
				: `${p}% hit rate vs ${Number(fairRate.toFixed(2))}% implied by fair value (${Number(fairVal) > 0 ? '+' : ''}${Number(fairVal)}): ${tone === 'mid' ? 'equal' : `${Number(Math.abs(gap).toFixed(2))} percentage points ${gap > 0 ? 'above' : 'below'}`}`;

			return `
				<div class="trend-pill">
				  <div class="trend-label">${label}</div>
				  <div class="trend-box ${tone}${blurred ? ' blurred' : ''}"${tint}${blurred ? '' : ` title="${comparison}" aria-label="${comparison}"`}>
					${counts}
					<div class="trend-pct">${p}%</div>
				  </div>
				</div>
			`;
		})
		.join("");

	return `<div class="trend-row${history ? ' trend-row-history' : ''}">${pills}</div>`;
}

function renderDue(pa) {
	if (!pa) return "";
	const { streak, avg, med, sd, z_median } = pa;
	const items = [
		{ label: "Streak", value: streak },
		{ label: "Avg", value: avg?.toFixed(1) },
		{ label: "Median", value: med },
		{ label: "SD", value: sd?.toFixed(2) },
		{ label: "Med Z", value: z_median?.toFixed(2) },
	];
	const zColor = z_median != null ? getZColor(z_median) : "";
	const pills = items.map(({ label, value }) => {
		const style = (label === "Med Z" && zColor) ? ` style="color:${zColor};font-weight:600;"` : "";
		return `
			<div class="trend-pill">
				<div class="trend-label">${label}</div>
				<div class="trend-box"${style}>${value ?? "-"}</div>
			</div>
		`;
	}).join("");
	return `
		<div class="expanded-trends" style="min-width:160px;">
			<div style="display:flex; justify-content:center; align-items:center;">
				<div style="opacity:0.9; font-size:0.78rem; font-weight:600;">Due (in Plate Appearances)</div>
			</div>
			<div class="trend-row">${pills}</div>
		</div>
	`;
}

// Store only control preferences here, never the large player history arrays.
const cardLogPreferences = new Map();
const cardLogViews = { logs: ['Game logs', 'logs'], home: ['Home', 'homeLogs'],
	away: ['Away', 'awayLogs'], bvt: ['vs Opp', 'bvtLogs'], career: ['Career', 'careerLogs'] };

function cardLogValues(raw) {
	const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
	return values.filter(value => (typeof value === 'number' || typeof value === 'string')
		&& String(value).trim() !== '' && Number.isFinite(Number(value))).map(Number);
}

function cardLogLine(row) {
	const raw = row.prop === '2+td' ? 1.5 : row.prop === '3+td' ? 2.5
		: row.historyLine ?? row.playerHandicap ?? row.handicap;
	return raw == null || String(raw).trim() === '' || !Number.isFinite(Number(raw)) ? null : Number(raw);
}

function drawCardLogChart(values, line, under) {
	const shown = values.slice(-100);
	const width = Math.max(300, shown.length * 30), height = 150;
	const top = 20, bottom = 128;
	const low = Math.min(0, line ?? 0, ...shown), high = Math.max(1, line ?? 0, ...shown);
	const y = value => top + (high - value) / (high - low) * (bottom - top);
	const baseline = y(0), step = width / shown.length;
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('class', 'card-log-chart');
	svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
	svg.setAttribute('width', width);
	svg.setAttribute('height', height);
	svg.setAttribute('role', 'img');
	svg.setAttribute('aria-label', `Game logs, oldest to latest: ${shown.join(', ')}.${line == null ? '' : ` ${under ? 'Under' : 'Over'} ${line}. Green is a hit, red a miss, gold a push.`}`);
	let content = `<rect class="game-log-latest" x="${width - step}" y="0" width="${step}" height="${bottom}" rx="3" />
		<line class="game-log-baseline" x1="0" x2="${width}" y1="${baseline}" y2="${baseline}" />`;
	if (line != null) content += `<line class="game-log-line" x1="0" x2="${width}" y1="${y(line)}" y2="${y(line)}" />`;
	shown.forEach((value, index) => {
		const center = step * (index + .5), barWidth = Math.min(22, step - 6);
		const barHeight = Math.max(2, Math.abs(baseline - y(value)));
		const barY = Math.min(Math.min(baseline, y(value)), bottom - barHeight);
		const result = line == null ? 'neutral' : value === line ? 'push' : (under ? value < line : value > line) ? 'hit' : 'miss';
		const latest = index === shown.length - 1;
		const ago = latest ? 'Latest' : `${shown.length - index - 1} ago`;
		content += `<g class="game-log-game${latest ? ' latest' : ''}"><title>${ago}: ${value} (${result})</title>
			<rect class="game-log-bar ${result}" data-value="${value}" x="${center - barWidth / 2}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="2" />
			<text class="game-log-value" x="${center}" y="${Math.max(10, barY - 4)}" text-anchor="middle">${value}</text>
			${index % 5 === 0 || latest ? `<text class="card-log-axis" x="${center}" y="145" text-anchor="middle">${latest ? 'Latest' : `-${shown.length - index - 1}`}</text>` : ''}</g>`;
	});
	svg.innerHTML = content;
	return svg;
}

function mountCardGameLogs(card) {
	card.renderGameLogs = null;
	const row = card.playerLinesData, expanded = card.querySelector('.card-expanded');
	if (!expanded || !row || (!row.player && PAGE !== 'ncaab') || row.blurred || PAGE === 'main' || liveNflMainMarket(row)
		|| ['separator', 'fb', '1st pts'].includes(row.prop)) return;
	if (PAGE === 'ncaab' && typeof NcaabHistoryUI !== 'undefined' && NcaabHistoryUI.paired(row)) {
		NcaabHistoryUI.mountCard(row, expanded);
		return;
	}
	const lazy = row.historyKey != null && typeof loadNbaPlayerHistory === 'function'
		&& (row.sport === 'nba' || ['nba', 'pts', 'threes', 'outliers'].includes(PAGE));
	const hasField = field => Array.isArray(row[field]) || typeof row[field] === 'string';
	if (!lazy && !Object.values(cardLogViews).some(([, field]) => hasField(field))) return;
	const key = JSON.stringify([row.sport || SPORT, row.game, row.playerId || row.player || row.teamId, row.prop]);
	const saved = cardLogPreferences.get(key);
	const settings = { view: saved?.view || 'logs', range: saved?.range || '20' };
	const available = view => (lazy && view !== 'logs') || hasField(cardLogViews[view][1]);
	if (!available(settings.view)) settings.view = Object.keys(cardLogViews).find(available) || 'logs';
	const remember = () => {
		cardLogPreferences.delete(key);
		cardLogPreferences.set(key, { ...settings });
		while (cardLogPreferences.size > 200) cardLogPreferences.delete(cardLogPreferences.keys().next().value);
	};
	const host = document.createElement('section');
	host.className = 'card-game-logs';
	host.setAttribute('aria-label', row.player ? 'Player game logs' : 'Team game logs');
	host.innerHTML = `<div class="card-log-controls">
		<label>Game logs <select class="card-log-view" aria-label="Game log split">${Object.entries(cardLogViews).map(([view, [label]]) =>
			`<option value="${view}"${available(view) ? '' : ' disabled'}>${label}${available(view) ? '' : ' (unavailable)'}</option>`).join('')}</select></label>
		<label>Games <select class="card-log-range" aria-label="Number of games"><option value="10">Last 10</option><option value="20">Last 20</option><option value="all">All available</option></select></label>
		</div><div class="card-log-summary" aria-live="polite"></div>
		<p class="card-log-note"></p><div class="card-log-scroll" tabindex="0" role="region" aria-label="Game log chart; scroll for earlier games"></div>
		<p class="card-log-empty" role="status" hidden></p>`;
	expanded.append(host);
	// These controls sit inside the clickable card header.
	host.addEventListener('click', event => event.stopPropagation());
	host.addEventListener('keydown', event => event.stopPropagation());
	const viewSelect = host.querySelector('.card-log-view'), rangeSelect = host.querySelector('.card-log-range');
	viewSelect.value = settings.view;
	rangeSelect.value = settings.range;
	viewSelect.addEventListener('change', () => { settings.view = viewSelect.value; remember(); render(); });
	rangeSelect.addEventListener('change', () => { settings.range = rangeSelect.value; remember(); render(); });
	const summary = host.querySelector('.card-log-summary'), note = host.querySelector('.card-log-note');
	const scroll = host.querySelector('.card-log-scroll'), empty = host.querySelector('.card-log-empty');
	const tokenOf = () => typeof ACCESS_TOKEN === 'string' ? ACCESS_TOKEN : '';
	let history, status, token = tokenOf(), generation = 0;
	function requestHistory() {
		status = 'loading';
		const request = ++generation, requestToken = token;
		loadNbaPlayerHistory(row.historyKey).then(data => {
			if (request !== generation || requestToken !== tokenOf() || !host.isConnected
				|| card.playerLinesData !== row || row.blurred) return;
			history = data;
			status = 'ready';
			render();
		}).catch(error => {
			if (request !== generation || requestToken !== tokenOf() || !host.isConnected || card.playerLinesData !== row) return;
			status = error?.code === 'history_not_found' ? 'expired' : 'error';
			render();
		});
	}
	function render() {
		if (!card.classList.contains('expanded')) return;
		if (row.blurred) { host.replaceChildren(); return; }
		if (token !== tokenOf()) { token = tokenOf(); history = null; status = null; generation++; }
		summary.replaceChildren(); scroll.replaceChildren(); empty.replaceChildren(); note.textContent = '';
		empty.hidden = true;
		if (lazy && settings.view !== 'logs' && status !== 'ready') {
			if (!status) requestHistory();
			empty.hidden = false;
			empty.textContent = status === 'loading' ? 'Loading player history...'
				: status === 'expired' ? 'History for this table is no longer available. Refresh the page and try again.'
				: 'Unable to load player history. Try again.';
			if (status !== 'loading') {
				const retry = document.createElement('button');
				retry.type = 'button'; retry.dataset.cardLogRetry = ''; retry.textContent = 'Retry';
				retry.addEventListener('click', () => { status = null; render(); });
				empty.append(' ', retry);
			}
			return;
		}
		const field = cardLogViews[settings.view][1];
		const logs = cardLogValues((lazy && settings.view !== 'logs' ? history : row)?.[field]);
		const values = settings.range === 'all' ? logs : logs.slice(-Number(settings.range));
		if (!values.length) {
			empty.hidden = false;
			empty.textContent = `No ${settings.view === 'logs' ? 'recent' : cardLogViews[settings.view][0].toLowerCase()} game logs available.`;
			return;
		}
		const line = cardLogLine(row), under = row.historyUnder ?? (row.ouIdx == null ? !!row.under : row.ouIdx == 1);
		const wins = values.filter(value => under ? value < line : value > line).length;
		const pushes = values.filter(value => value === line).length;
		const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
		const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
		const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
		const format = number => Number(number.toFixed(1)).toString();
		const rawPct = 100 * wins / values.length;
		const pct = row.sport === 'nba' || ['nba', 'pts', 'threes'].includes(PAGE)
			? (rawPct % 1 === .5 ? Math.round(rawPct / 2) * 2 : Math.round(rawPct)) : Math.round(rawPct);
		const stat = (label, value) => `<div><span>${label}</span><strong>${value}</strong></div>`;
		summary.innerHTML = (line == null ? '' : stat(`${under ? 'Under' : 'Over'} ${line}`, `${pct}% (${wins}/${values.length})`))
			+ stat('Average', format(mean)) + stat('Median', format(median))
			+ (pushes ? stat('Pushes', pushes) : '');
		const scope = settings.view === 'bvt' ? `vs ${String(row.opp || 'opponent').toUpperCase()}` : row.historyLabel || cardLogViews[settings.view][0];
		note.textContent = `${scope}: ${values.length} of ${logs.length} available games. Oldest to latest.${values.length > 100 ? ` Graph: latest 100; summary: all ${values.length}.` : ''}${line == null ? '' : ' Green: hit. Red: miss. Gold: push.'}`;
		scroll.append(drawCardLogChart(values, line, under));
		// The newest games stay in view, including after a previously closed card opens.
		scroll.scrollLeft = scroll.scrollWidth;
		requestAnimationFrame(() => { if (host.isConnected) scroll.scrollLeft = scroll.scrollWidth; });
	}
	card.renderGameLogs = render;
	render();
}


function showCardModal(rowData) {
	const overlay = document.getElementById('card-modal-overlay');
	const inner = document.getElementById('card-modal-inner');
	// Remove previous card if any
	inner.querySelectorAll('.data-card').forEach(el => el.remove());

	const uniqueId = `modal-${liveNflMainIdentity(rowData) || `${rowData.player}-${rowData.prop}-${rowData.handicap}-${rowData.under ? 1 : 0}`}`;
	const card = createNewCard(rowData, uniqueId);
	// Auto-expand the collapsed body so trends/ranks show immediately
	const body = card.querySelector('.card-body-collapsed');
	if (body) {
		body.classList.add('visible');
		card.classList.add('expanded');

	}
	inner.appendChild(card);
	overlay.classList.add('open');
	card.renderGameLogs?.();
}

let cardDetailsScript;
function loadCardDetails() {
	if (window.PlayerLines) return Promise.resolve(window.PlayerLines);
	if (!cardDetailsScript) cardDetailsScript = new Promise((resolve, reject) => {
		const script = document.createElement('script');
		script.src = 'player-lines.js';
		script.onload = () => window.PlayerLines ? resolve(window.PlayerLines) : reject(new Error('Player details unavailable'));
		script.onerror = () => { script.remove(); reject(new Error('Player details unavailable')); };
		document.head.append(script);
	}).catch(error => { cardDetailsScript = null; throw error; });
	return cardDetailsScript;
}

async function openCardDetails(card, view, button) {
	if (!['movement', 'depth'].includes(view) || button.disabled) return;
	button.disabled = true;
	button.setAttribute('aria-busy', 'true');
	const status = card.querySelector('.card-detail-status');
	status.hidden = true;
	try {
		const details = await loadCardDetails();
		if (!button.isConnected) return;
		const selected = card.playerLinesData;
		if (!selected?.player || selected.blurred) return;
		const getPayload = () => typeof RES !== 'undefined' && RES || {data: ALL_CARD_DATA};
		const getRows = () => Array.isArray(getPayload().data) ? getPayload().data : ALL_CARD_DATA;
		const rows = typeof goalComparisonInputRows === 'function' ? goalComparisonInputRows(selected, getPayload()) : getRows();
		details.open(selected, rows, {player: title(selected.player), formatProp: convertProp, formatOdds: oddsDisplay,
			initialView: view, getPayload, getRows});
	} catch (_) {
		if (button.isConnected) { status.textContent = 'Could not load player details. Try again.'; status.hidden = false; }
	} finally {
		button.disabled = false;
		button.removeAttribute('aria-busy');
	}
}

// Export only public card metrics. The page, account and personal stake never enter the canvas.
function drawShareCard(card) {
	const row = card.playerLinesData;
	const canvas = document.createElement('canvas');
	const logs = cardLogValues(row.logs).slice(-10);
	canvas.width = 1080;
	canvas.height = logs.length ? 1000 : 674;
	const ctx = canvas.getContext('2d');
	const white = '#f3f7ff', muted = '#a7bbd1', accent = '#60eac1';
	function text(value, x, y, size, color = white, weight = 650, width = 948, align = 'left') {
		ctx.fillStyle = color;
		ctx.font = weight + ' ' + size + 'px system-ui, sans-serif';
		ctx.textAlign = align;
		ctx.fillText(String(value), x, y, width);
	}
	const bg = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
	bg.addColorStop(0, '#172d45');
	bg.addColorStop(1, '#08111d');
	ctx.fillStyle = bg;
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.fillStyle = accent;
	ctx.fillRect(0, 0, canvas.width, 10);
	text('+EV Sharps', 60, 88, 42, accent, 800);
	text(String(row.sport || SPORT || '').toUpperCase(), 1020, 88, 30, muted, 700, 420, 'right');
	const player = row.player ? title(row.player) : card.querySelector('.player-name').textContent.trim();
	const market = ['fb', '1st pts'].includes(row.prop) && row.under ? 'No First Basket'
		: card.querySelector('.prop-content-stack').textContent.trim().replace(/\s+/g, ' ');
	text(player, 60, 202, 71, white, 800);
	text(market, 60, 272, 47, accent);
	text(String(row.game || row.gameId || '').toUpperCase(), 60, 337, 32, muted);
	const valid = n => n != null && n !== '' && Number.isFinite(Number(n));
	const price = n => valid(n) && Math.abs(n) >= 100 ? oddsDisplay(plusFormatter(n)) : '—';
	const metrics = [[row.book ? parseBook(row.book) : 'Odds', price(row.line)],
		['Expected value', valid(row.ev) ? (Number(row.ev) > 0 ? '+' : '') + Number(row.ev).toFixed(1) + '%' : '—'],
		['Fair value', price(row.fairVal)]];
	metrics.forEach(([label, value], i) => {
		const x = 60 + i * 325;
		ctx.fillStyle = '#20374d';
		ctx.beginPath();
		ctx.roundRect(x, 388, 310, 167, 18);
		ctx.fill();
		text(label, x + 24, 443, 27, muted, 550, 262);
		text(value, x + 24, 516, 52, i === 1 && Number(row.ev) > 0 ? accent : white, 750, 262);
	});
	if (logs.length) {
		text('Last ' + logs.length + (logs.length === 1 ? ' game' : ' games'), 60, 642, 32);
		text('Oldest to newest', 1020, 642, 25, muted, 500, 390, 'right');
		const line = cardLogLine(row), under = row.historyUnder ?? row.under ?? (Number(row.ouIdx) === 1);
		const high = Math.max(1, ...logs), low = Math.min(0, ...logs), step = 960 / logs.length;
		const y = n => 851 - 137 * (n - low) / (high - low);
		ctx.fillStyle = '#61748b';
		ctx.fillRect(60, y(0), 960, 2);
		logs.forEach((n, i) => {
			const x = 60 + step * (i + 0.5), width = Math.min(67, step - 13);
			ctx.fillStyle = line == null ? '#8fbef5' : n === line ? '#efc26a' : (under ? n < line : n > line) ? accent : '#f38a90';
			ctx.fillRect(x - width / 2, Math.min(y(0), y(n)), width, Math.max(3, Math.abs(y(0) - y(n))));
			text(n, x, n < 0 ? y(n) + 36 : y(n) - 13, 25, white, 600, width + 8, 'center');
		});
	}
	text('EVSHARPS.COM', 60, canvas.height - 49, 25, accent, 800, 300);
	text('Snapshot · ' + new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric',
		hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }), 1020, canvas.height - 49, 25, muted, 500, 650, 'right');
	canvas.setAttribute('aria-label', [player, market, ...metrics.map(item => item.join(' '))].join(', '));
	return canvas;
}

function openCardShare(card) {
	if (!card.playerLinesData || card.playerLinesData.blurred) return;
	const dialog = document.createElement('dialog');
	dialog.className = 'share-card-dialog';
	dialog.setAttribute('aria-label', 'Share card');
	dialog.innerHTML = `<form method="dialog"><strong>Share card</strong><button aria-label="Close preview">×</button></form>
		<div class="share-card-actions"><a download="ev-sharps-card.png" hidden>Download PNG</a><button type="button" hidden>Share…</button></div>
		<p role="status">Preparing image…</p>`;
	const canvas = drawShareCard(card);
	dialog.querySelector('form').after(canvas);
	document.body.append(dialog);
	const link = dialog.querySelector('a'), share = dialog.querySelector('button[type="button"]'), status = dialog.querySelector('p');
	dialog.addEventListener('close', () => {
		if (link.href) URL.revokeObjectURL(link.href);
		dialog.remove();
	}, { once: true });
	dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
	dialog.showModal();
	canvas.toBlob(blob => {
		if (!dialog.open) return;
		if (!blob) { status.textContent = 'Could not create the image. Reopen the card and try again.'; return; }
		link.href = URL.createObjectURL(blob);
		link.hidden = false;
		status.hidden = true;
		const files = [new File([blob], link.download, { type: 'image/png' })];
		if (!navigator.share || !navigator.canShare?.({ files })) return;
		share.hidden = false;
		share.onclick = async () => {
			try { await navigator.share({ files }); }
			catch (error) {
				if (error.name === 'AbortError') return;
				status.hidden = false;
				status.textContent = 'Sharing unavailable. Download the PNG instead.';
			}
		};
	}, 'image/png');
}

function createNewCard(rowData, uniqueId) {
	const card = document.createElement('div');
	card.className = 'data-card';
	card.dataset.uniqueId = uniqueId;

	const header = document.createElement('div');
	header.className = 'card-header';
	card.appendChild(header);
	
	header.addEventListener('click', (e) => {
		const rowData = card.playerLinesData;
		if (e.target.closest('.watchlist-star')) return;
		if (e.target.closest('[data-card-share]')) {
			e.stopPropagation();
			openCardShare(card);
			return;
		}
		const detailButton = e.target.closest('[data-card-detail]');
		if (detailButton) {
			e.preventDefault(); e.stopPropagation();
			openCardDetails(card, detailButton.dataset.cardDetail, detailButton);
			return;
		}
		if (e.target.closest('.player-lines-trigger')) {
			e.stopPropagation();
			openPlayerLines(card.playerLinesData);
			return;
		}
		const collapsedBody = header.querySelector('.card-body-collapsed');
		if (e.target.closest('.all-books-row')) {
			//return;
		}

		const isVisible = collapsedBody.classList.toggle("visible");
		card.classList.toggle("expanded", isVisible);

		const key = cardStateKey(rowData);
		localStorage.setItem(key, isVisible ? "1" : "0");
		if (isVisible) card.renderGameLogs?.();
	});

	// Run the update logic to populate the content
	updateExistingCard(card, rowData);

	return card;
}

const cardBookOrderTables = new WeakSet();
let cardBookOrderOverride = null;

function cardBookKeys(fields) {
	return fields.filter(field => typeof field === 'string' && /^bookOdds[._]/.test(field))
		.map(field => field.replace(/^bookOdds[._]/, ''));
}

function savedCardBookOrder() {
	const order = CURR_USER?.metadata?.[`${PAGE === 'preseason' ? 'main' : PAGE}-order`];
	return cardBookKeys(Array.isArray(order) ? order : []);
}

function tableCardBookOrder(table = TABLE) {
	return cardBookKeys((table?.getColumns?.() || []).map(column => column.getField()));
}

function cardBookOrder(bookOdds) {
	const defaults = [
		'circa', 'fd', 'dk', 'mgm', 'espn', 'pn', 'br', 'b365',
		'cz', 'fn', 'hr', 'bv', 'kambi', 'bol', 're', 'fl',
		'nv', 'kal', 'px', 'poly'
	];
	const saved = savedCardBookOrder();
	// A header drag takes effect immediately, until a different saved order arrives.
	const moved = cardBookOrderOverride;
	const preferred = moved && moved.table === TABLE && moved.saved === JSON.stringify(saved) ? moved.books : saved;
	return [...new Set([...preferred, ...tableCardBookOrder(), ...defaults, ...Object.keys(bookOdds)])]
		.filter(book => /^[a-z][a-z0-9_]*$/.test(book) && Object.hasOwn(bookOdds, book));
}

function refreshCardBookRows() {
	document.querySelectorAll('.data-card').forEach(card => {
		const row = card.playerLinesData;
		const books = card.querySelector('.all-books-row');
		if (!row || !books) return;
		const scrollLeft = books.scrollLeft;
		books.innerHTML = renderAllBooks(row.bookOdds, row.book, row.links, row.liquidity, row.under);
		books.scrollLeft = scrollLeft;
	});
}

function initializeCardBookOrder(table) {
	if (!table || cardBookOrderTables.has(table)) return;
	cardBookOrderTables.add(table);
	table.on('columnMoved', () => {
		cardBookOrderOverride = { table, saved: JSON.stringify(savedCardBookOrder()), books: tableCardBookOrder(table) };
		refreshCardBookRows();
	});
	table.on('columnsLoaded', () => {
		if (cardBookOrderOverride?.table === table) cardBookOrderOverride = null;
		refreshCardBookRows();
	});
}

function renderAllBooks(bookOdds, bestBook, links, liquidity, under) {

	let html = '';

	if (!bookOdds || typeof bookOdds !== 'object') {
		return '';
	}

	const devigBooks = (typeof DEVIG === 'string' && DEVIG)
		? DEVIG.split(";")[0].split("+").filter(book => book && !DEVIG_EXCLUDED.includes(book))
		: [];

	for (const bookKey of cardBookOrder(bookOdds)) {
		const odds = bookOdds[bookKey];
		if (odds !== null && odds !== undefined && odds !== "") {
			const isBest = bookKey === bestBook ? 'is-best-book' : '';
			const isDevig = devigBooks.includes(bookKey) ? 'is-devig-book' : '';
			const liq = liquidity?.[bookKey];
			const fmtLiq = n => numFrom(n)?.toLocaleString('en-US', { maximumFractionDigits: 0 }) ?? n;
			const liqHtml = Array.isArray(liq) && liq.length >= 2
				? `<span class="book-odd-liq">$${fmtLiq(liq[0])}/$${fmtLiq(liq[1])}</span>`
				: '';
			const link = typeof resolveLink === 'function' ? resolveLink(links?.[bookKey], under) : null;
			const betslipLink = link
				? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" class="book-betslip-card" title="Add to betslip">+</a>`
				: '';
			html += `
				<div class="book-odd-item ${isBest} ${isDevig}">
					<div class="book-odd-heading"><img class="book-logo-small" src='logos/${['hr_oh', 'hr_az'].includes(bookKey) ? 'hr' : bookKey}.png' alt='${bookKey}' title='${bookKey}' /></div>
					<span style="display:flex;align-items:center;gap:2px;"><span class='book-odd-value ${isBest}'>${plusFormatter(odds)}</span>${betslipLink}</span>
					${liqHtml}
				</div>
			`;
		}
	}

	return html;
}

function renderCardRecord(rowData) {
	try {
		if (DEVIG_EXCLUDED.length) return '';
		if (typeof RECORD === 'undefined' || !RECORD || !DEVIG) return '';
		const method = (typeof METHOD !== 'undefined' && METHOD) || "worst";
		const book = rowData.book;
		const prop = rowData.prop;
		if (!book || !prop) return '';
		const key = `${prop}-vs-${DEVIG}`;
		const rec = RECORD[method]?.[book]?.[key];
		if (!rec) return '';

		const WINDOWS = [
			{ key: "All", label: "All-time" },
			{ key: "SZN", label: "SZN" },
			{ key: "L7", label: "L7" },
			{ key: "L14", label: "L14" },
			{ key: "L30", label: "L30" },
			{ key: "L60", label: "L60" },
		];

		const pills = WINDOWS.map(({ key: wk, label }) => {
			const s = rec[wk];
			if (!s) return '';
			const w = s.wins ?? 0, l = s.losses ?? 0;
			if (w + l === 0) return '';
			const roi = typeof s.roi === 'number' ? s.roi : null;
			const roiStr = roi !== null ? `${roi > 0 ? '+' : ''}${roi}%` : '';
			const tone = roi > 0 ? 'good' : roi >= -5 ? 'mid' : 'bad';
			return `
				<div class="trend-pill">
					<div class="trend-label">${label}</div>
					<div class="trend-box ${tone}">
						<div class="trend-frac">${w}-${l}</div>
						<div class="trend-pct">${roiStr}</div>
					</div>
				</div>
			`;
		}).filter(Boolean).join('');

		if (!pills) return '';

		return `
			<div class="expanded-trends" style="min-width:160px;">
				<div style="display:flex; justify-content:center; align-items:center;">
					<div style="opacity:0.9; font-size:0.78rem; font-weight:600;">Record (${book.toUpperCase()} vs ${DEVIG.toUpperCase()})</div>
				</div>
				<div class="trend-row">${pills}</div>
			</div>
		`;
	} catch (e) { return ''; }
}

// Most game keys use school names, but some feeds use short forms even in row.game.
const collegeCardNames = {
	"app state": "Appalachian State", byu: "Brigham Young", fiu: "Florida International",
	liu: "Long Island University", lsu: "Louisiana State", "miami oh": "Miami (OH)",
	"nc central": "North Carolina Central", "nc state": "North Carolina State",
	"st josephs": "Saint Joseph's", "saint peters": "Saint Peter's", "saint johns": "Saint John's",
	"saint marys": "Saint Mary's", "mount st marys": "Mount St. Mary's",
	smu: "Southern Methodist", tcu: "Texas Christian", ucf: "Central Florida",
	uic: "Illinois Chicago", "ul monroe": "Louisiana Monroe", unc: "North Carolina",
	"ut martin": "Tennessee Martin", utep: "UT El Paso", utsa: "UT San Antonio",
};

function collegeCardName(team) {
	const name = team.trim().replace(/-gm2$/i, "").toLowerCase();
	return collegeCardNames[name] || title(name).replace(/\b(a&m|a&t|csu|nc|njit|sfa|uab|uc|ucla|umbc|umkc|unc|unlv|usc|ut|vcu|vmi)\b/gi, word => word.toUpperCase());
}

function collegeCardMatchup(row, images) {
	const schools = row.game.split(" @ ").map(collegeCardName);
	let side = -1;
	if (row.player) {
		side = schools.indexOf(collegeCardName(row.team || ""));
		if (side < 0 && row.teamId) side = [row.awayTeamId, row.homeTeamId].indexOf(row.teamId);
	} else if (/(?:^|_)(ml|spread)$/.test(row.prop)) {
		side = row.under ? 1 : 0;
	} else if (row.prop.endsWith("home_total")) {
		side = 1;
	} else if (row.prop.endsWith("away_total")) {
		side = 0;
	}
	const teams = schools.map((school, i) => {
		const name = escapeHtml(school);
		return `<span class="college-card-team"><span aria-hidden="true">${images[i]}</span>${i === side ? `<strong>${name}</strong>` : `<span>${name}</span>`}</span>`;
	});
	const { gameStart } = watchTiming({ game: row.game, gameId: row.gameId, gameStart: row.gameStart, start: row.start });
	const start = gameStart ? new Date(gameStart) : null;
	const time = start ? `<time datetime="${start.toISOString()}">${start.toLocaleTimeString('en-US', {
		timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit'
	})} ET</time>` : '';
	return `<div class="card-row college-card-matchup"><span class="college-card-schools">${teams[0]} <span>@</span> ${teams[1]}</span>${time}</div>`;
}

function updateExistingCard(card, rowData) {
	card.playerLinesData = rowData;
	const uniqueId = card.dataset.uniqueId;
	const header = card.querySelector('.card-header');

	const book = rowData.book;
	let pre = rowData.ouIdx == 1 ? "u" : "o";
	if (rowData.ouIdx == undefined) {
		pre = rowData.under ? "u" : "o";
	}

	const evContent = evCardFormatter(rowData);
	const sport = rowData.sport || SPORT || "nba";
	const nhlPlayer = ["nhl", "atgs", "atgs2", "fgs"].includes(PAGE);
	const avgMin = nhlPlayer ? rowData.avgTOI : rowData.avgMin;
	const ppUnit = nhlPlayer && /^(?:pp\s*)?([12])$/i.exec(String(rowData.ppLine ?? "").trim())?.[1];
	let team = rowData.teamId || rowData.team;
	let teamImg = getTeamImg(sport, team);
	let player = title(rowData.player);
	const gameImages = getGameImgs(rowData, {});
	const gameImg = gameImages ? gameImages.join(" @ ") : "";
	const isCollege = sport.includes("ncaa") && !!gameImages;
	const firstBasket = ["fb", "1st pts"].includes(rowData.prop);
	let propDisplay = firstBasket ? "" : rowData.prop.toUpperCase();

	const isTeamTotal = rowData.prop === "home_total" || rowData.prop === "away_total";
	const shortGame = isCollege && typeof rowData.gameId === "string" && rowData.gameId.includes(" @ ") ? rowData.gameId : "";
	if (isTeamTotal) {
		const game = shortGame || rowData.game || rowData.gameId || "";
		const [awayTeam, homeTeam] = game.split(" @ ");
		const teamTotalTeam = rowData.prop === "away_total" ? awayTeam : homeTeam;
		if (teamTotalTeam) {
			team = teamTotalTeam.trim().toLowerCase();
			teamImg = getTeamImg(sport, team);
			player = teamTotalTeam.trim().toUpperCase();
		}
		propDisplay = "TEAM TOTAL";
	} else if (rowData.prop.includes("total")) {
		teamImg = gameImg;
	}
	const gameMarket = PAGE === 'main' || (PAGE === 'ncaab' && !rowData.player);
	if (gameMarket && typeof PlayerLines !== 'undefined') {
		player = PlayerLines.mainMarketLabel(rowData.prop, shortGame ? { game: shortGame } : rowData);
		if (/(?:^|_)(?:ml|spread)$/.test(rowData.prop)) {
			player = `${String(team || '').toUpperCase()} ${player}`;
		}
		if (isCollege) propDisplay = "";
	}
	const liveMain = liveNflMainMarket(rowData);
	if (liveMain) {
		player = liveMain.player;
		if (liveMain.team) {
			team = liveMain.team;
			teamImg = getTeamImg(sport, team);
		}
	}
	const lineDisplay = firstBasket ? "First Basket" : liveMain ? liveMain.line
		: gameMarket && /(?:^|_)ml$/.test(rowData.prop) ? 'ML'
		: gameMarket && /(?:^|_)spread$/.test(rowData.prop) ? addPlus(rowData.handicap)
		: `${pre}${rowData.handicap}`;
	const _starSpan = createWatchlistStar({ ...rowData, under: pre === "u" },
		{ quotePage: "", applyFees: false })?.outerHTML || "";
	const snapsPill = ["tds", "tds2", "ftd", "nfl"].includes(PAGE)
		? renderCardSnapShare(rowData) : "";

	const playerRowContent = `
		<div class="player-content-stack">
			${isCollege ? gameImg : teamImg}
			<div style="font-size: 0.7rem;display:flex;flex-direction:column;text-align:center;">
				<span class="pos">${rowData.pos || ""}</span>
				${ppUnit ? `<span class="card-pp-line" title="Power play unit ${ppUnit}">PP${ppUnit}</span>` : ""}
				<span class="bats">${(PAGE === "dingers") ? rowData.bats : avgMin || ""}</span>
			</div>
			<span class="player-name">${playerLinesName(rowData, player)}${typeof nbaLineupBadge === "function" ? nbaLineupBadge(rowData, sport) : ""}</span>
			${_starSpan}
		</div>
		<div class="prop-content-stack">
			<span class="prop-line">${lineDisplay}</span>
			<span class="prop-type">${propDisplay}</span>
		</div>
	`;
	
	const evBookRowContent = `
		<div class="ev-section">${evContent}</div>
		<div class="best-book-section">
			<img class="book-img-large" src='logos/${book}.png' alt='${book}' title='${book}' />
			<span class='evbook-odds-large'>${plusFormatter(rowData.line)}</span>
		</div>
	`;

	const allBooksHtml = renderAllBooks(rowData.bookOdds, book, rowData.links, rowData.liquidity, rowData.under);

	// Devig pill content: book logos so it reads at a glance instead of a "FD/DK/CIRCA
	// 20%/20%/60%" string the reader has to line up by position. Per-book % only shows up
	// when weights actually differ - equal weights collapse to a single "Equal" caption.
	let devigPillHtml = "";
	if (typeof DEVIG !== 'undefined' && DEVIG) {
		const configuredWeights = (WEIGHT || "").split("+").map(Number);
		const references = DEVIG.replace("only+", "").split("+")
			.map((book, index) => [book, configuredWeights[index]])
			.filter(([book]) => !DEVIG_EXCLUDED.includes(book));
		const devigBooks = references.map(([book]) => book);
		const weights = references.map(([, weight]) => weight);
		const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
		const percs = weights.map(w => Math.round(w * 100 / totalWeight));
		const isEqual = new Set(weights).size <= 1;

		const logosHtml = devigBooks.map((b, i) => `
			<div style="display:flex;flex-direction:column;align-items:center;">
				<img class="book-img" src="logos/${b.replace("hr_az", "hr").replace("hr_oh", "hr")}.png" style="width:14px;height:14px;" alt="${b}" title="${b}" />
				${isEqual ? "" : `<span style="font-size:0.55rem;opacity:0.8;">${percs[i]}%</span>`}
			</div>
		`).join("");

		devigPillHtml = devigBooks.length ? `<div class="metric-pill">
			<div style="display:flex;align-items:flex-end;justify-content:center;gap:3px;">${logosHtml}</div>
			<div style="opacity:0.85; font-size:0.72rem;">${isEqual ? "Equal" : "Devig"}</div>
		</div>` : "";
	}

	const nhlTeamTotal = sport === 'nhl' ? `<div class="metric-pill nhl-team-total" title="Estimated full-game team goals from devigged team-total prices fitted to a Poisson model; median across books.">
		<strong style="font-size:0.85rem;">${rowData.teamTotal == null || rowData.teamTotal === "" || !Number.isFinite(Number(rowData.teamTotal)) ? "-" : Number(rowData.teamTotal).toFixed(2)}</strong>
		<span style="opacity:0.85; font-size:0.72rem; white-space:nowrap;">Est. Team Goals</span>
	</div>` : '';
	const detailActions = !rowData.blurred ? `<div class="card-detail-actions" role="group" aria-label="Card tools">
		${rowData.player ? `
		<button type="button" data-card-detail="movement" aria-haspopup="dialog"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 3v14h16M4 12l4-4 4 3 5-6"/></svg>Movement</button>
		<button type="button" data-card-detail="depth" aria-haspopup="dialog"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M3 8h9M3 12h12M3 16h6"/></svg>Order books</button>` : ''}
		<button type="button" data-card-share aria-haspopup="dialog"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 13V2m-4 4 4-4 4 4M3 10v7h14v-7"/></svg>Share</button>
	</div><p class="card-detail-status" role="status" hidden></p>` : '';
	const teamPoints = rowData.teamTotal;
	const nbaTeamTotal = ["nba", "pts", "threes", "fb"].includes(PAGE)
		? `<div class="metric-pill nba-team-total" title="Estimated full-game team points from the game total and spread; median across books.">
			<strong style="font-size:0.85rem;">${teamPoints == null || teamPoints === "" || !Number.isFinite(Number(teamPoints)) ? "-" : Number(teamPoints).toFixed(2)}</strong>
			<span style="opacity:0.85; font-size:0.72rem; white-space:nowrap;">Est. Team Pts</span>
		</div>` : "";
	header.innerHTML = `
		<div class="card-row player-prop-row">${playerRowContent}</div>
		<div class="card-row ev-book-row">${evBookRowContent}</div>
		<div class="card-row all-books-row">${allBooksHtml}</div>

		<!-- Top metrics -->
		<div class="expanded-metrics" style="display:flex; gap:8px; justify-content:space-between;">
				${devigPillHtml}
				${snapsPill}
				<div class="metric-pill">
					<div style="font-weight:700; font-size:0.8rem;">${rowData.fairVal > 0 ? "+"+rowData.fairVal : rowData.fairVal}</div>
					<div style="opacity:0.85; font-size:0.72rem;">Fair Value</div>
				</div>
				<div class="metric-pill">
					<div style="font-weight:700; font-size:0.8rem;">${Math.round(rowData.implied)}%</div>
					<div style="opacity:0.85; font-size:0.72rem;">Implied</div>
				</div>
				<div class="metric-pill">
					<div style="font-weight:700; font-size:0.8rem;">${rowData.ev < 0 ? "-" : formatKellyValue(rowData.kelly || 0)}</div>
					<button type="button" class="kelly-fraction-button" onclick="openKellySettings(event)" title="Change Kelly fraction for this page">${kellyFractionLabel()} Kelly</button>
				</div>
			</div>
		<div class="card-body-collapsed"></div>
		<div class="card-arrow-container">
			<svg class="toggle-arrow" viewBox="0 0 24 24" width="18" height="18">
				<path d="M7 10l5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
		</div>
	`;
	
	const collapsedBody = card.querySelector('.card-body-collapsed');
	const dvp = rowData.dvpRank === undefined ? rowData.oppPosRank : rowData.dvpRank;
	const nbaDvp = rowData.sport === "nba" || ["nba", "pts", "threes", "fb", "kotc"].includes(PAGE);
	const per36Dvp = rowData.dvpRankBasis === "per_36";
	const fallbackDvp = nbaDvp && (rowData.blurred || !per36Dvp || !Number.isFinite(rowData.dvpMinutes) || rowData.dvpMinutes <= 0) ? null : dvp;
	const dvpPill = window.NbaDefense?.pages.includes(PAGE)
		? NbaDefense.renderCard(rowData, NbaDefense.keys.filter(key => TABLE?.getColumn(key)?.isVisible()))
		: fallbackDvp ? `<div class="metric-pill" style="color:${getTDsOppRankColor(fallbackDvp)}; font-weight:600; font-size:0.85rem;">
					${addSuffix(fallbackDvp)} <span style="opacity:0.85; font-weight:500;">${per36Dvp ? "DvP Rank (per-36 rate)" : "DvP Rank"}</span>
				</div>`: "";
	const stadiumPill = (PAGE === "dingers") ? `<div class="metric-pill">L:${rowData.stadiumRankLeft} R:${rowData.stadiumRankRight} B:${rowData.stadiumRank}<span style="opacity:0.85; font-weight:500;">Stadium</span></div>` : "";
	const bppPill = (PAGE === "dingers" && rowData.bpp) ? `<div class="metric-pill" style="color:${getHRFactorColor(parseInt(rowData.bpp))}; font-weight:600; font-size:0.85rem;">
					${rowData.bpp} <span style="opacity:0.85; font-weight:500;">BPP</span>
				</div>` : "";
	const _w = (typeof RES !== "undefined" && RES?.weather?.[rowData.game]) || rowData.weather;
	const weatherPill = (PAGE === "dingers" && _w) ? (
		_w.wind === "roof"
			? `<div class="metric-pill" style="font-size:0.85rem;">Roof</div>`
			: `<div class="metric-pill" style="font-weight:600; font-size:0.85rem;"><img class="wind" src="logos/${_w.windLogo}" style="height:14px;vertical-align:middle;"> ${_w.wind} mph ${_w.temp}</div>`
	) : "";
	const oppRankValue = resolveOppRankValue(rowData);
	const gamePill = isCollege ? "" : `<div class="metric-pill card-game-pill">
		<div style="font-weight:700; font-size:0.95rem;display:flex;">${gameImg}</div>
		<div style="opacity:0.85; font-size:0.72rem;">Game</div>
	</div>`;
	collapsedBody.innerHTML = liveMain || firstBasket ? `
		<div class="card-expanded" style="display:flex; flex-direction:column; gap:10px;">
			${firstBasket ? `<div class="expanded-ranks" style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">${gamePill}${nbaTeamTotal}</div>`
				: `<div style="font-weight:700;display:flex;justify-content:center;">${gameImg}</div>`}
			<div style="text-align:center;">${String(rowData.game || rowData.gameId || '').toUpperCase()}</div>
		</div>
	` : `
		<div class="card-expanded" style="display:flex; flex-direction:column; gap:10px;">

			<!-- Matchup ranks -->
			<div class="expanded-ranks" style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
				${gamePill}
				${nhlTeamTotal}
				${nbaTeamTotal}
				${PAGE === 'ncaab' && !(Number(oppRankValue) > 0) ? '' : `<div class="metric-pill" style="color:${getTDsOppRankColor(oppRankValue)}; font-weight:600; font-size:0.85rem;">
					${addSuffix(oppRankValue)} <span style="opacity:0.85; font-weight:500;">Opp Rank</span>
				</div>`}
				${dvpPill}
				${stadiumPill}
				${bppPill}
				${weatherPill}
			</div>

			${PAGE === "dingers" ? renderDingersMetrics(rowData) : ""}

			<div class="expanded-trends-chart" style="display:flex; flex-direction:column; gap:10px;">
				<div class="expanded-trends" style="min-width:160px;">
					<div style="display:flex; justify-content:center; align-items:center;">
						<div style="opacity:0.9; font-size:0.78rem; font-weight:600;">Trends</div>
					</div>
					${renderTrends(cardHitRates(rowData), rowData.prop, { fairVal: rowData.fairVal, history: ["nba", "pts", "threes", "outliers"].includes(PAGE), blurred: rowData.blurred })}
				</div>
				${renderCardRecord(rowData)}
				${PAGE === "dingers" ? renderDue(rowData.homerLogs?.pa) : ""}
			</div>
		</div>
	`;

	const key = cardStateKey(rowData);
	const shouldOpen = localStorage.getItem(key) === "1";

	collapsedBody.classList.toggle("visible", shouldOpen);
	card.classList.toggle("expanded", shouldOpen);

	mountCardGameLogs(card);
	const expanded = collapsedBody.querySelector('.card-expanded');
	if (isCollege) {
		// Paired team history replaces Trends. Standard game logs follow it.
		const history = expanded.querySelector('.nch-card, .card-game-logs') || expanded.querySelector('.expanded-trends');
		history?.insertAdjacentHTML('beforebegin', collegeCardMatchup(rowData, gameImages));
		const ranks = expanded.querySelector('.expanded-ranks');
		if (ranks && !ranks.childElementCount) ranks.remove();
	}
	expanded.insertAdjacentHTML('beforeend', detailActions);

}

function renderCards(data) {
	if (["outliers", "atgs2", "dingers2", "tds2"].includes(PAGE)) {
		// Cards bypass Tabulator's outlier mutators. Recalculate from the current
		// filtered rows so the percentage, selected quote, and order stay in sync.
		data = data.map(row => {
			const { book, value, pct } = computeOutlierFromBookOdds(row);
			return { ...row, outlier: pct, outlierPct: pct, outlierBook: book,
				outlierLine: value, book, line: value };
		}).filter(row => row.book != null && Number.isFinite(row.outlierPct))
			.sort((a, b) => b.outlierPct - a.outlierPct);
	} else {
		data = data.filter(r => r.ev != "" && r.ev != null).sort((a,b) => {
			return parseFloat(b.ev) - parseFloat(a.ev);
		});
	}

	const container = document.getElementById("card-container");
	container.innerHTML = "";

	ALL_CARD_DATA = data;
	CURRENT_CARD_INDEX = 0;

	loadMoreCards();

	const c = document.querySelector("#table-container");
	if (!c.dataset.scrollListenerAdded) {
		c.addEventListener('scroll', handleScroll);
		c.dataset.scrollListenerAdded = 'true';
	}
}
