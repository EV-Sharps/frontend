
let CURR_USER, CURR_SESSION;
let ENABLE_AUTH = true;
let SAVE_DISCORD;
let SB;

const AUTH_RETURN_KEY = 'ev_auth_return_v1';
const AUTH_RETURN_MAX_AGE = 30 * 60 * 1000;
const AUTH_URL_FIELDS = ['access_token', 'refresh_token', 'provider_token', 'provider_refresh_token',
	'token_type', 'expires_in', 'expires_at', 'code', 'sb_flow_id', 'error', 'error_code', 'error_description'];
// Capture the callback before Supabase consumes its tokens and cleans the URL.
const AUTH_RETURN_CALLBACK = (() => {
	if (window.EV_APP_CONFIG?.packaged || !/^\/profile(?:\.html)?\/?$/.test(window.location?.pathname || '')) return false;
	const query = new URLSearchParams(window.location.search);
	const hash = new URLSearchParams(window.location.hash?.slice(1));
	const failed = ['error', 'error_code', 'error_description'].some(key => query.has(key) || hash.has(key));
	return !failed && (query.has('code') || hash.has('access_token'));
})();

function authReturnPath(value) {
	if (typeof value !== 'string' || !value || value.length > 8192 || /[\\\u0000-\u001f\u007f]/.test(value)) return '';
	try {
		const url = new URL(value, window.location.origin);
		if (!['http:', 'https:'].includes(url.protocol) || url.origin !== window.location.origin ||
			url.username || url.password || url.pathname.startsWith('//')) return '';
		for (const key of AUTH_URL_FIELDS) if (url.searchParams.has(key)) url.searchParams.delete(key);
		const fragment = new URLSearchParams(url.hash.slice(1));
		if (AUTH_URL_FIELDS.some(key => fragment.has(key))) url.hash = '';
		return `${url.pathname}${url.search}${url.hash}`;
	} catch (_) { return ''; }
}

function clearAuthReturn() {
	try { sessionStorage.removeItem(AUTH_RETURN_KEY); } catch (_) {}
}

function rememberAuthReturn(returnTo) {
	clearAuthReturn();
	const path = authReturnPath(typeof returnTo === 'string' ? returnTo : window.location.href);
	if (!path) return;
	try { sessionStorage.setItem(AUTH_RETURN_KEY, JSON.stringify({ path, created: Date.now() })); } catch (_) {}
}

function finishAuthReturn(session) {
	if (IS_PACKAGED_APP || !AUTH_RETURN_CALLBACK || !session?.user?.id) return false;
	let saved;
	try { saved = JSON.parse(sessionStorage.getItem(AUTH_RETURN_KEY)); } catch (_) {}
	clearAuthReturn();
	const age = Date.now() - saved?.created;
	if (!Number.isFinite(saved?.created) || age < 0 || age > AUTH_RETURN_MAX_AGE) return false;
	let path = authReturnPath(saved.path);
	if (path === '/profile?from=home' || path === '/profile.html?from=home') {
		const page = memberStartPage(CURR_USER);
		if (!page) return false;
		path = authReturnPath(getPageUrl(page));
	}
	if (!path || path === authReturnPath(window.location.href)) return false;
	window.location.replace(path);
	return true;
}

function getSupabaseClientConfig() {
	const config = {
		url: 'https://nkdhryqpiulrepmphwmt.supabase.co',
		publishableKey: 'sb_publishable_mMniM5v3auOHfF72hlVL_w_LUNlh3yt'
	};
	if (window.EV_APP_CONFIG?.packaged === true || !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) return config;
	let saved;
	try { saved = localStorage.getItem('ev_dev_supabase'); } catch (_) { return config; }
	if (!saved) return config;
	const override = JSON.parse(saved);
	const url = new URL(override.url);
	const key = String(override.publishableKey || '').trim();
	let publicKey = key.startsWith('sb_publishable_');
	try { publicKey ||= JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role === 'anon'; } catch (_) {}
	if (!publicKey || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
		throw new Error('Local Supabase configuration needs a test project URL and its publishable/anon key.');
	}
	return { url: url.href.replace(/\/$/, ''), publishableKey: key };
}

try {
	const config = getSupabaseClientConfig();
	SB = supabase.createClient(
		config.url,
		config.publishableKey,
		{ auth: {
			persistSession: true, autoRefreshToken: true,
			...(window.EV_APP_CONFIG?.packaged === true ? { flowType: "pkce", detectSessionInUrl: false } : {})
		} }
	);
	if (window.EV_APP_CONFIG?.packaged === true) window.EVNative?.setAuthClient(SB);
} catch (e) {
	console.error('Sign-in initialization failed:', e.message);
}

// Seed CURR_USER synchronously from the last successful profile fetch so page-init
// code that reads CURR_USER.metadata (saved column order, excluded books, devig/sort
// prefs) has something correct to use on first paint, instead of waiting on a live
// `profiles` round-trip that can be slow. upsertProfile() refreshes this in the background.
try {
	const cachedProfile = localStorage.getItem('cached_profile');
	if (cachedProfile) CURR_USER = JSON.parse(cachedProfile);
} catch (e) {}

function cacheProfile(data) {
	try {
		if (data) localStorage.setItem('cached_profile', JSON.stringify(data));
	} catch (e) {}
	window.EVPalette?.syncProfile(data);
}

let authSessionRead = null;
let authSessionRevision = 0;
let authSessionListening = false;
let authPageStarted = false;
let authChangeTimer = null;

function syncPageSession(session) {
	const previousToken = ACCESS_TOKEN;
	const previousUser = CURR_SESSION?.user?.id;
	CURR_SESSION = session || null;
	ACCESS_TOKEN = session?.access_token || '';
	if (previousToken !== ACCESS_TOKEN || previousUser !== session?.user?.id) authSessionRevision++;
	if (!session || (CURR_USER && CURR_USER.id !== session.user?.id)) {
		CURR_USER = null;
		try { localStorage.removeItem('cached_profile'); } catch (_) {}
		window.EVPalette?.reset(null);
	}
	if (!authPageStarted || previousUser !== session?.user?.id) {
		for (const el of document.querySelectorAll('.loggedIn')) el.style.display = session ? '' : 'none';
		for (const el of document.querySelectorAll('.loggedOut')) el.style.display = session ? 'none' : '';
		if (!session) {
			const upgradeButton = document.querySelector('#upgrade');
			if (upgradeButton) upgradeButton.style.display = 'none';
		}
	}
	if (authPageStarted && previousToken !== ACCESS_TOKEN) {
		// Supabase invokes auth callbacks while coordinating its session lock.
		// Update the token synchronously; do not call its APIs inside that callback.
		clearTimeout(authChangeTimer);
		authChangeTimer = setTimeout(() => {
			authChangeTimer = null;
			window.dispatchEvent(new Event('ev-auth-changed'));
			const current = CURR_SESSION;
			if (PAGE !== 'profile' && current && CURR_USER?.id !== current.user.id) {
				upsertProfile(current).then(() => {
					if (CURR_SESSION?.user?.id === current.user.id) hydrateAfterProfileLoad();
				}).catch(() => {});
			}
		}, 0);
	}
}

// getSession reads Supabase's current session and renews expired access tokens.
// Share that work across visibility, polling, SSE and manual refresh requests.
async function getFreshAccessToken({ forceRefresh = false, rejectedToken = ACCESS_TOKEN } = {}) {
	if (!ENABLE_AUTH) return ACCESS_TOKEN;
	if (!SB?.auth) throw new Error('Sign-in is unavailable. Reload the page to reconnect.');
	if (authSessionRead) {
		const token = await authSessionRead;
		if (!forceRefresh || token !== rejectedToken) return token;
		if (authSessionRead) return getFreshAccessToken({ forceRefresh, rejectedToken });
	}
	const revision = authSessionRevision;
	let timer;
	let expired = false;
	const read = (async () => {
		let result = await SB.auth.getSession();
		if (result.error) throw result.error;
		let session = result.data?.session || null;
		if (expired || (authSessionRevision !== revision && session?.access_token !== CURR_SESSION?.access_token)) return ACCESS_TOKEN;
		const nearExpiry = session?.expires_at && session.expires_at * 1000 <= Date.now() + 60000;
		if (session && (nearExpiry || (forceRefresh && session.access_token === rejectedToken))) {
			result = await SB.auth.refreshSession();
			if (result.error) throw result.error;
			session = result.data?.session || null;
		}
		// A late response must not restore a session after another tab signs out
		// or switches accounts, nor overwrite a newer TOKEN_REFRESHED event.
		if (expired || (authSessionRevision !== revision && session?.access_token !== CURR_SESSION?.access_token)) return ACCESS_TOKEN;
		syncPageSession(session);
		return ACCESS_TOKEN;
	})();
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => { expired = true; reject(new Error('Session refresh timed out')); }, 12000);
	});
	authSessionRead = Promise.race([read, timeout]).catch(() => {
		const error = new Error('Unable to refresh your sign-in. Retry to reload your member data.');
		error.code = 'AUTH_REFRESH_FAILED';
		throw error;
	}).finally(() => { clearTimeout(timer); authSessionRead = null; });
	return authSessionRead;
}

function listenForPageSession() {
	if (authSessionListening || !ENABLE_AUTH || !SB?.auth) return;
	authSessionListening = true;
	SB.auth.onAuthStateChange?.((_event, session) => syncPageSession(session));
	const resume = () => {
		if (document.visibilityState !== 'hidden') getFreshAccessToken().then(() => {
			// A token event may have arrived while this tab was hidden. Reconcile
			// it on return even if the user has paused automatic table refresh.
			if (authPageStarted) window.dispatchEvent(new Event('ev-auth-changed'));
		}).catch(() => {});
	};
	document.addEventListener?.('visibilitychange', resume);
	window.addEventListener?.('pageshow', resume);
	window.addEventListener?.('online', resume);
}

async function logout() {
	await SB.auth.signOut();
	try { localStorage.removeItem('cached_profile'); } catch (e) {}
	location.reload();
}

async function upsertProfile(session) {
	let { data, error } = await SB.from('profiles')
		.select('*')
		.eq('id', session.user.id)
		.maybeSingle();

	if (CURR_SESSION?.user?.id !== session.user.id) return;
	CURR_USER = data;
	cacheProfile(data);
	// Sync page favorites from Supabase into localStorage
	if (data?.metadata?.page_favorites?.length) {
		localStorage.setItem("page_favorites", JSON.stringify(data.metadata.page_favorites));
	}
	if (error) {
		console.error("Error fetching profile: ", error);
		return;
	}

	// default tier
	let tier = "free";
	let discordId = null;
	let discordUsername = null;
	// check identities array for discord
	const discordIdentity = session.user.identities?.find(
		(id) => id.provider === "discord"
	);
	if (discordIdentity) {
		discordId = discordIdentity.identity_data?.provider_id;
		discordUsername = discordIdentity.identity_data?.user_name || discordIdentity.identity_data?.full_name;
	}
	if (!data) {
		const { data: createdProfile, error: insertError } = await SB.from('profiles').insert([{
				id: session.user.id,
				tier: tier,
				discord_id: discordId,
				discord_username: discordUsername
			}])
			.select()
			.single();
		if (CURR_SESSION?.user?.id !== session.user.id) return;
		if (insertError) {
			console.error("Insert profile error: ", insertError);
			return;
		}
		data = createdProfile;
		CURR_USER = data;
		cacheProfile(data);
	} else {
		tier = data.tier;
		// if discord not yet saved but now available
		if (!data.discord_username && discordUsername) {
			const { error: updateError } = await SB.from('profiles')
				.update({ discord_id: discordId, discord_username: discordUsername })
				.eq('id', session.user.id);
			if (updateError) console.error('Update profile error:', updateError);
		}
	}

	// Signed in and logged in DB
	let t = "🆓";
	if (tier == "analyst") {
		t = "💻";
	} else if (tier == "sharp") {
		t = "🎯";
	}

	if (tier != "sharp" && document.querySelector("#upgrade")) {
		document.querySelector("#upgrade").style.display = "initial";
	}

	if (tier == "sharp" && document.querySelector("#customize")) {
		document.querySelector("#customize").style.display = "initial";
	}
	
	if (document.querySelector(".profile-badge")) {
		for (el of document.querySelectorAll(".profile-badge")) {
			el.innerText = t;
		}
	}
	// maybe make logo separate and larger
	if (document.getElementById("username")) {
		document.getElementById("username").innerText = `${t} ${session.user.email.split("@")[0]}`;
	}
	if (window.location.pathname.includes("/profile")) {
		fillProfile(data, CURR_USER.discord_username, tier, session);
	} else if (window.location.pathname.includes("/pricing")) {
		fillPricing(tier);
	}
	if (typeof loadReferralClient === 'function') {
		loadReferralClient().then(async client => {
			await client?.claimPending(session);
			if (CURR_SESSION?.user?.id === session.user.id) document.dispatchEvent(new Event('affiliate-session-ready'));
		}).catch(() => {});
	}
}

const tierOrder = {
	free: 0,
	analyst: 1,
	sharp: 2
};

// Only destinations offered by the site navigation can be saved or opened.
function memberPageGroups(tier) {
	const rank = tierOrder[tier] ?? 0;
	return PAGE_SECTIONS.map(section => ({
		...section, pages: section.pages.filter(page => (tierOrder[page.tier] ?? 0) <= rank)
	})).filter(section => section.pages.length);
}

function memberStartPage(profile) {
	const value = profile?.metadata?.start_page;
	return value && memberPageGroups(profile.tier).some(group => group.pages.some(page => page.value === value))
		? value : '';
}

function fillPricing(tier) {
	const currentLevel = tierOrder[tier];
	const referralForm = document.getElementById('affiliate-code-form');
	if (referralForm) referralForm.hidden = currentLevel > 0;

	document.querySelectorAll('.pricing-card').forEach(card => {
		const btn = card.querySelector('.select-btn');
		const btnText = btn.querySelector(".btn-text");
		if (!btn) return;
		const cardTier = card.dataset.tier;
		const cardLevel = tierOrder[cardTier];

		if (cardTier === tier) {
			btnText.textContent = 'Current';
			btn.disabled = true;
			btn.classList.add('current-btn');
		} else if (cardLevel < currentLevel) {
			btnText.textContent = 'Downgrade';
			btn.disabled = false;
			btn.classList.remove('current-btn');
		} else {
			//btnText.textContent = 'Upgrade';
			btn.disabled = false;
			btn.classList.remove('current-btn');
		}
	});
}

let pageFavoritesSave = Promise.resolve();
function savePageFavorites(favs) {
	if (!CURR_USER || !CURR_SESSION) return Promise.resolve();
	const userId = CURR_SESSION.user.id;
	const favorites = [...favs];
	// Serialize rapid drops so an earlier request cannot overwrite a later order.
	pageFavoritesSave = pageFavoritesSave.catch(() => {}).then(async () => {
		if (!CURR_USER || CURR_SESSION?.user.id !== userId) return;
		const metadata = { ...CURR_USER.metadata, page_favorites: favorites };
		const { error } = await SB.from('profiles').update({ metadata }).eq('id', userId);
		if (error) console.error('savePageFavorites error:', error);
		else if (CURR_SESSION?.user.id === userId && CURR_USER && JSON.stringify(CURR_USER.metadata?.page_favorites) === JSON.stringify(favorites)) cacheProfile(CURR_USER);
	}).catch(error => console.error('savePageFavorites error:', error));
	return pageFavoritesSave;
}

async function saveCustomDevigs() {
	if (!CURR_USER) {
		return;
	}
	const metadata = CURR_USER?.metadata || {};
	if (!metadata["custom_devigs"]) {
		metadata["custom_devigs"] = [];
	}
	if (!metadata["custom_devigs"].includes(DEVIG)) {
		metadata["custom_devigs"].push(DEVIG);
	}
	const { error: updateError } = await SB.from('profiles')
		.update({
			metadata: metadata
		})
		.eq('id', CURR_SESSION.user.id);
}

async function saveTableSettings() {
	const saveBtn = document.querySelector("#save-table");
	const saveStatus = document.querySelector("#save-status");

	if (!CURR_USER) {
		return;
	}

	saveStatus.textContent = "Saving...";
	saveBtn.disabled = true;

	if (typeof oddsTableScaleSave !== 'undefined') await oddsTableScaleSave;

	const fields = {};
	fields[PAGE] = [];
	if (document.getElementById('custom_handicap')) fields[`${PAGE}-line-column-version`] = 1;
	if (["nhl", "atgs", "fgs", "nfl", "tds", "tds2", "ftd", "ncaaf", "ncaafprops", "nba", "pts", "threes", "fb"].includes(PAGE)) fields[`${PAGE}-team-total-version`] = 1;
	if (document.getElementById('custom_roiRecord')) fields[`${PAGE}-record-column-version`] = 1;
	if (document.getElementById('custom_openingPrice')) fields[`${PAGE}-opening-column-version`] = 1;
	if (["ncaaf", "ncaab", "main"].includes(PAGE)) fields[`${PAGE}-columns-version`] = 1;
	if (PAGE === "ncaaf") fields['ncaaf-carries-version'] = 1;
	if (PAGE === "ncaab") fields['ncaab-history-version'] = 1;
	if (["mlb", "nfl"].includes(PAGE)) fields[`${PAGE}-hit-rates-version`] = 1;
	if (document.getElementById('custom_hitRates_bvt')) fields[`${PAGE}-bvt-hit-rate-version`] = 1;
	if (["nba", "pts", "threes"].includes(PAGE)) fields[`${PAGE}-nba-history-hit-rates-version`] = 1;
	if (document.querySelector("#sort-select")) {
		fields[`${PAGE}-sort`] = document.querySelector("#sort-select").value;
	}
	if (document.querySelector("#filter-select")) {
		fields[`${PAGE}-filter`] = document.querySelector("#filter-select").value;
	}
	fields[`${PAGE}-devig`] = document.querySelector("#custom-devig-select").value;
	document.querySelectorAll('#items input[type="checkbox"]:checked').forEach((input) => {
		const key = input.id.replace(/^custom_/, '');
		fields[PAGE].push(key);
	});
	const newData = { ...CURR_USER.metadata, ...fields };
	const { error: updateError } = await SB.from('profiles')
		.update({
			metadata: newData
		})
		.eq('id', CURR_SESSION.user.id);
	if (updateError) {
		console.error('Update profile error:', updateError);
		saveStatus.textContent = "Error Saving";
	} else {
		saveStatus.textContent = "✅ Saved!";
	}

	CURR_USER.metadata = newData;
	cacheProfile(CURR_USER);

  setTimeout(() => {
    saveStatus.textContent = '';
    saveBtn.disabled = false;
  }, 3000);
}

function initExcluded() {
	if (!CURR_USER) return;

	const excluded = CURR_USER.metadata?.[`${PAGE}-exclude`];
	const preferred = CURR_USER.metadata?.sportsbooks;
	const checkboxes = document.querySelectorAll('#exclude-options input[type="checkbox"], #exclude-dd input[type="checkbox"]');
	checkboxes.forEach(checkbox => {
		checkbox.checked = Array.isArray(excluded) ? excluded.includes(checkbox.value)
			: Array.isArray(preferred) && !preferred.includes(checkbox.value.toLowerCase());
	});
	if (typeof syncExcludePicker === 'function') syncExcludePicker();
}

async function saveExcludeHelper(key) {
	if (!CURR_USER) {
		return;
	}

	const saveBtn = document.querySelector("#save-exclude");
	const saveStatus = document.querySelector("#exclude-status");

	saveStatus.textContent = "Saving...";
	saveBtn.disabled = true;

	const data = {};
	const excluded = getExcludedBooks();

	if (key == "all") {
		for (k of ["atgs", "atgs2", "fgs", "ftd", "fb", "dingers2", "dingers", "live", "main", "mlb", "nba", "wnba", "ncaaf", "ncaafprops", "nhl", "pts", "threes", "outliers", "soccer", "tds"]) {
			data[`${k}-exclude`] = excluded;
		}
	} else {
		data[`${key}-exclude`] = excluded;
	}
	const newData = { ...CURR_USER.metadata, ...data };
	if (key === PAGE && document.getElementById('exclude-options')?.dataset.followProfile === 'true') {
		delete newData[`${PAGE}-exclude`];
	}
	const { error: updateError } = await SB.from('profiles')
		.update({
			metadata: newData
		})
		.eq('id', CURR_SESSION.user.id);
	if (updateError) {
		console.error('Update profile error:', updateError);
		saveStatus.textContent = "Error Saving";
	} else {
		saveStatus.textContent = "✅ Saved!";
		CURR_USER.metadata = newData;
		cacheProfile(CURR_USER);
	}

  setTimeout(() => {
    saveStatus.textContent = '';
    saveBtn.disabled = false;
  }, 3000);
}

async function saveState() {
	if (!CURR_USER) return;
	const state = document.querySelector("#state-select").value;
	const status = document.querySelector("#state-save-status");
	status.textContent = "Saving...";
	const newData = { ...CURR_USER.metadata, state };
	const { error } = await SB.from('profiles')
		.update({ metadata: newData })
		.eq('id', CURR_SESSION.user.id);
	if (error) {
		status.textContent = "Error saving";
	} else {
		CURR_USER.metadata = newData;
		cacheProfile(CURR_USER);
		status.textContent = "✅ Saved!";
		setTimeout(() => status.textContent = "", 3000);
	}
}

async function saveOddsFormat() {
	const odds_format = document.querySelector("#odds-format-select").value;
	const status = document.querySelector("#odds-format-save-status");
	if (!CURR_USER) {
		// Not signed in - for local testing only, since there's no profile row to persist to.
		try { localStorage.setItem("odds_format", odds_format); } catch (e) {}
		status.textContent = "✅ Saved locally (not signed in)";
		setTimeout(() => status.textContent = "", 3000);
		return;
	}
	status.textContent = "Saving...";
	const newData = { ...CURR_USER.metadata, odds_format };
	const { error } = await SB.from('profiles')
		.update({ metadata: newData })
		.eq('id', CURR_SESSION.user.id);
	if (error) {
		status.textContent = "Error saving";
	} else {
		CURR_USER.metadata = newData;
		cacheProfile(CURR_USER);
		status.textContent = "✅ Saved!";
		setTimeout(() => status.textContent = "", 3000);
	}
}

async function saveAllExcludeBooks() {
	saveExcludeHelper("all");
}

async function saveExcludeBooks() {
	saveExcludeHelper(PAGE);
}

function fillProfile(data, discordUsername, tier, session) {
	if (document.querySelector("#profile-username")) {
		document.querySelector("#profile-username").innerText = `${session.user.email}`;
	}
	if (document.querySelector("#profile-plan")) {
		document.querySelector("#profile-plan").innerText = `${title(tier)}`;
	}
	if (document.querySelector("#discord-username") && discordUsername) {
		document.querySelector("#discord-username").innerText = discordUsername;
	}
	if (data.next_renewal) {
		let d = new Date(data.next_renewal);
		const options = {year: 'numeric', month: 'short', day: 'numeric'};
		document.querySelector("#next-renewal").innerText = d.toLocaleDateString("en-US", options);

	}

	if (data.metadata && data.metadata?.canceled) {
		document.querySelector("#next-renewal-label").innerText = "Canceling:";
	} else {
		document.querySelector("#next-renewal-label").innerText = "Next Renewal:";
	}
}

async function preserveReferralBeforeSignIn() {
	if (!new URLSearchParams(location.search).has('ref') && !document.getElementById('affiliate-code')?.value.trim()) return;
	try { await (await loadReferralClient())?.beforeSignIn(); } catch (_) {}
}

async function loginWithProvider(provider, returnTo) {
	await preserveReferralBeforeSignIn();
	if (IS_PACKAGED_APP && window.EVNative) return window.EVNative.signIn(provider);
	rememberAuthReturn(returnTo);
	try {
		const { error } = await SB.auth.signInWithOAuth({
			provider,
			options: {
				redirectTo: window.location.origin + `/profile${HTML}`,
				...(provider === 'google' ? { queryParams: { prompt: 'select_account' } } : {})
			}
		});
		if (error) throw error;
	} catch (error) {
		clearAuthReturn();
		console.error(`${provider} OAuth error`, error);
	}
}

async function loginWithGoogle(returnTo) {
	return loginWithProvider('google', returnTo);
}

async function loginWithDiscord(returnTo) {
	return loginWithProvider('discord', returnTo);
}

async function saveDiscordToProfile() {
	const { data: { user } } = await SB.auth.getUser();

	console.log(user);
	if (user && user.app_metadata?.provider === 'discord') {
		const discordId = user.user_metadata.provider_id;
		const discordName = user.user_metadata.full_name;

		console.log(discordId, discordName);
		const { data, error } = await SB.from('profiles')
			.update({
				discord_id: discordId,
				discord_username: discordName
			})
			.eq('id', user.id);

		if (error) {
			console.error('❌ Failed to save Discord info', error);
		} else {
			console.log('✅ Discord info saved to profile', data);
		}
	}
}

async function upgrade(tier) {
	let referral = {};
	if (!['analyst', 'sharp'].includes(CURR_USER?.tier)) {
		let referrals;
		try { referrals = await loadReferralClient(); }
		catch (error) {
			let saved = false;
			try { saved = !!localStorage.getItem('ev_affiliate_referral_v1'); } catch (_) {}
			if (saved || document.getElementById('affiliate-code')?.value.trim() || new URLSearchParams(location.search).has('ref')) {
				throw new Error('Your partner code could not be checked. Refresh and try again before checking out.');
			}
		}
		if (referrals) referral = await referrals.prepareCheckout(ACCESS_TOKEN);
	}
	const response = await fetch(`${API_BASE}/api/stripe-portal`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${ACCESS_TOKEN}`,
			Tier: tier,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(referral)
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(data.error || 'Checkout could not be opened. Please try again.');
	if (data.url) {
		if (IS_PACKAGED_APP && window.EVNative) await window.EVNative.openExternal(data.url);
		else window.location.href = data.url;
	} else {
		throw new Error('Checkout could not be opened. Please try again.');
	}
}

// Auth + the page's own data fetch used to run strictly sequentially: getSession()
// then await upsertProfile() (a `profiles` SELECT/INSERT round-trip that can be slow
// under Supabase load) and only then would the page's actual content start loading.
// Now the content fetch (initPageData) starts as soon as we have ACCESS_TOKEN, in
// parallel with the profile fetch. CURR_USER is pre-seeded from a localStorage cache
// (see top of file) so init code that reads CURR_USER.metadata still has last-known
// values on first paint; hydrateAfterProfileLoad() reconciles once the live profile
// fetch actually resolves.
async function handleSession() {
	let session = null;
	if (ENABLE_AUTH) {
		const authButtons = document.querySelector("#auth-buttons");
		if (authButtons) authButtons.style.display = "flex";
		if (IS_PACKAGED_APP) await window.EVNative?.authReady;
		listenForPageSession();
		try { await getFreshAccessToken(); } catch (error) {
			// An offline launch is not a sign-out. Profile has its own retry panel.
			if (PAGE === 'profile') throw error;
		}
		session = CURR_SESSION;
		if (session) {
			if (session.access_token) {
				ACCESS_TOKEN = session.access_token;
			}
			// Discard a cached profile that belongs to a different account (e.g. a
			// shared browser, or switching accounts) so we never render someone
			// else's saved settings/tier while the real profile fetch is in flight.
			if (CURR_USER && CURR_USER.id !== session.user.id) {
				CURR_USER = null;
			}
			Array.from(document.querySelectorAll(".loggedOut")).map(x => x.style.display = "none");
		} else {
			// No Session
			CURR_USER = null;
			Array.from(document.querySelectorAll(".loggedIn")).map(x => x.style.display = "none");
		}
	}	else {
		// TEST. No Auth
		Array.from(document.querySelectorAll(".loggedIn")).map(x => x.style.display = "none");
		Array.from(document.querySelectorAll(".loggedOut")).map(x => x.style.display = "none");
		if (document.querySelector("#pricing")) {
			document.querySelector("#pricing").style.display = "none";
		}
	}

	if (typeof initOddsTableScale === 'function') initOddsTableScale();
	if (typeof applyDevigWindowSize === 'function') applyDevigWindowSize();
	authPageStarted = true;
	initPageData();

	if (ENABLE_AUTH && session) {
		// make sure row exists in profile; runs in the background, doesn't block content above
		await upsertProfile(session);
		if (CURR_SESSION?.user?.id !== session.user.id) return;
		if (finishAuthReturn(session)) return { redirected: true };
		await hydrateAfterProfileLoad();
	}
}

// Keep the entire slate while a late game is still in progress. Most odds feeds
// only publish starts, so allow at least six hours from the latest saved start.
async function pruneSavedPlays() {
	const user = CURR_USER, metadata = user?.metadata, userId = CURR_SESSION?.user?.id;
	if (!metadata || !userId || typeof slateDay !== 'function') return false;
	const all = [...(metadata.watchlist || []), ...(metadata.bets || [])];
	const today = slateDay();
	const dayOf = entry => entry.gameDay || entry.keepThrough || (['nfl','ncaaf'].includes(entry.sport) && /^\d{4}-\d\d-\d\d$/.test(entry.dt)
		? new Date(Date.parse(entry.dt) + 7 * 86400000).toISOString().slice(0, 10) : entry.dt || entry);
	const expired = new Set(all.map(dayOf).filter(day => typeof day === 'string' && day < today));
	for (const entry of all) if (entry.gameStart > Date.now() - 6 * 3600000) expired.delete(dayOf(entry));
	if (!expired.size) return false;
	const leagues = new Set(all.filter(entry => expired.has(dayOf(entry))).map(entry => entry.sport)
		.filter(sport => ['nfl','ncaaf','nba','nhl'].includes(sport)));
	await Promise.all([...leagues].map(async sport => {
		try {
			const response = await fetch(API_BASE + '/api/' + sport + '-tracker', { signal: AbortSignal.timeout(4000), cache: 'no-store' });
			if (!response.ok) return;
			const board = await response.json();
			for (const game of board.data || []) {
				if (game.status?.state !== 'in') continue;
				if (game.date) expired.delete(game.date);
				if (game.start) expired.delete(slateDay(new Date(game.start)));
			}
		} catch (_) { /* Fall back to the overnight cutoff when the scoreboard is unavailable. */ }
	}));
	if (!expired.size || CURR_USER !== user || user.metadata !== metadata || CURR_SESSION?.user?.id !== userId) return false;
	const keep = entry => !expired.has(dayOf(entry));
	const next = { ...metadata, watchlist: (metadata.watchlist || []).filter(keep), bets: (metadata.bets || []).filter(keep) };
	try {
		const { error } = await SB.from('profiles').update({ metadata: next }).eq('id', userId);
		if (error || CURR_USER !== user || user.metadata !== metadata || CURR_SESSION?.user?.id !== userId) return false;
		user.metadata = next;
		cacheProfile(user);
		return true;
	} catch (_) { return false; }
}

// Tabs can remain open past rollover. Read the latest profile before pruning
// so a stale tab cannot discard a pick just saved on another device.
let rolloverTimer;
function schedulePlayRollover() {
	if (rolloverTimer || typeof slateDay !== 'function' || !CURR_SESSION?.user?.id) return;
	if (typeof renderCards !== 'function' && !['bets', 'tracker', 'dashboard'].includes(PAGE)) return;
	const check = async () => {
		const user = CURR_USER, saved = user?.metadata;
		if (document.hidden || !saved || user.id !== CURR_SESSION?.user?.id) return;
		const today = slateDay();
		if (![...(saved.watchlist || []), ...(saved.bets || [])].some(e => (e.gameDay || e.keepThrough || e.dt) < today)) return;
		if (PAGE === 'tracker') return fetchTrackerData({ refreshProfile: true });
		try {
			const { data, error } = await SB.from('profiles').select('metadata').eq('id', user.id).maybeSingle();
			if (error || !data?.metadata || user !== CURR_USER || saved !== user.metadata) return;
			user.metadata = data.metadata;
			cacheProfile(user);
			if (PAGE === 'dashboard') return renderDashboard();
			await pruneSavedPlays();
			refreshWatchlistStars();
		} catch (_) { /* Retry when the tab is online again. */ }
	};
	rolloverTimer = setInterval(check, 5 * 60000);
	document.addEventListener('visibilitychange', check);
}

// Re-applies anything that depends on a live (not cached) CURR_USER, once upsertProfile()
// resolves. Safe/idempotent to call again after initPageData() already rendered defaults.
function hydrateAfterProfileLoad() {
	schedulePlayRollover();
	if (typeof initOddsTableScale === 'function') initOddsTableScale();
	if (typeof applyDevigWindowSize === 'function') applyDevigWindowSize();
	if (typeof renderCards === "function" || PAGE === "bets") {
		pruneSavedPlays().then(changed => { if (changed) refreshWatchlistStars(); });
	}
	if (typeof initExcluded === "function") initExcluded();
	// Refresh available presets without changing filters selected during this visit.
	if (typeof populateSavedFilterBuilderSelect === "function") populateSavedFilterBuilderSelect();
	if (typeof refreshWatchlistStars === "function") refreshWatchlistStars();
	if (typeof refreshTrackerFromProfile === "function") refreshTrackerFromProfile();
	if (typeof restoreSavedColumnOrder === "function") restoreSavedColumnOrder();
	if (typeof restoreSharedColumnOrder === "function") restoreSharedColumnOrder();
	if (typeof changeFilter === "function") changeFilter();
	if (typeof restoreDashboardShortcut === 'function') restoreDashboardShortcut();
	if (PAGE === 'best-plays' && typeof BestPlays !== 'undefined') BestPlays.connect();
	if (PAGE === 'dashboard' && typeof renderDashboard === 'function') return renderDashboard();
}

function initPageData() {
	if (PAGE === "barrels") {
		fetchBarrelsData();
	} else if (PAGE == "bvp") {
		fetchBVPData();
	} else if (PAGE == "stats") {
		fetchStatsData();
	} else if (PAGE == "pitcher_mix") {
		fetchMixData();
	} else if (["preview", "preview_k", "ranks"].includes(PAGE)) {
		fetchPreviewData();
	} else if (PAGE == "pricing") {
		document.querySelector("#pricing").style.display = "none";
	} else if (PAGE === "props") {
		fetchPropsData();
	} else if (PAGE == "bases") {
		renderTable([]);
		fetchBasesData();
	} else if (PAGE == "feed") {
		runFeed();
	} else if (PAGE == "sb") {
		renderTable([]);
		fetchSBData();
	} else if (["recap", "main_recap", "nfl_recap"].includes(PAGE)) {
		initChkddActions();
		fetchProps();
		renderFilters();
		initExcluded();
		renderTable([]);
	} else if (PAGE == "tracker") {
		fetchTrackerData();
		renderTable([]);
	} else if (PAGE == "bets" || PAGE == "movement") {
		fetchPlays();
		renderTable([]);
		setInterval(() => {
			if (document.hasFocus()) {
				fetchPlays();
			}
		}, 30 * 1000);
	} else if (["mlb", "outliers", "nhl", "atgs", "atgs2", "fgs", "ftd", "fb", "kotc", "nba", "wnba", "pts", "threes", "analysis", "ncaab", "baseball_ncaa", "tds", "tds2", "live", "nfl", "ncaaf", "ncaafprops", "strikeouts", "futures", "ufc", "wbc", "cup"].includes(PAGE)) {
		initChkddActions();
		if (PAGE === "analysis") fetchProps();
		else startTableRefresh(fetchProps);
		renderFilters();
		initExcluded();
		renderTable([]);
	} else if (PAGE == "main" || PAGE == "soccer" || PAGE == "preseason") {
		initChkddActions();
		startTableRefresh(fetchMain);
		renderFilters();
		initExcluded();
		renderTable([]);
	} else if (["dingers", "dingers2", "charts"].includes(PAGE)) {
		initChkddActions();
		startTableRefresh(fetchDingersData);
		//countdown();
		renderFilters();
		initExcluded();
		renderTable([]);
	}
}
