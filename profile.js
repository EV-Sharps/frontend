PAGE = 'profile';
ENABLE_AUTH = true;

const profileParams = new URLSearchParams(window.location.search);
SAVE_DISCORD = profileParams.get('saveDiscord');
const profileForm = document.getElementById('profile-preferences-form');
const profileFields = document.getElementById('profile-settings-fields');
const profileSave = document.getElementById('profile-save');
const profileReset = document.getElementById('profile-reset');
const profileSaveStatus = document.getElementById('profile-save-status');
const startPage = document.getElementById('profile-start-page');
let savedPreferenceValues = '';
let savingPreferences = false;

function profileStatus(element, message, tone = '') {
	element.textContent = message;
	element.dataset.tone = tone;
}

function showProfileState(state) {
	document.body.dataset.profileState = state;
	for (const [id, visible] of Object.entries({
		'profile-loading': state === 'loading', 'profile-guest': state === 'guest',
		'profile-dashboard': state === 'ready', 'profile-load-error': state === 'error'
	})) document.getElementById(id).hidden = !visible;
}

const profileBookList = document.getElementById('profile-book-list');
const bookNames = { fd: 'FanDuel', dk: 'DraftKings', espn: 'theScore Bet', hr: 'Hard Rock', hr_az: 'Hard Rock AZ',
	hr_oh: 'Hard Rock OH', mb: 'Matchbook', myb: 'MyBookie', bs: 'Betsson', bw: 'Betway' };
const profileBooks = [...ALL_WEIGHTABLE_BOOKS.filter(book => !['pn', 'circa'].includes(book)), 'mb', 'myb', 'bs', 'bw'];
for (const book of profileBooks) {
	const label = document.createElement('label');
	const input = document.createElement('input');
	input.type = 'checkbox';
	input.value = book;
	label.append(input, bookNames[book] || parseBook(book));
	profileBookList.append(label);
}
function selectedProfileBooks() {
	return Array.from(profileBookList.querySelectorAll('input:checked'), input => input.value);
}
for (const id of ['books-all', 'books-clear']) {
	document.getElementById(id).onclick = () => {
		for (const input of profileBookList.querySelectorAll('input')) input.checked = id === 'books-all';
		profileBookList.dispatchEvent(new Event('change', { bubbles: true }));
	};
}

function preferenceValues() {
	return JSON.stringify(['profile-start-page', 'state-select', 'odds-format-select', 'profile-palette', 'profile-table-scale', 'mobile-dropdown-alignment-select', 'unit-size-input', 'profile-kelly-display', 'profile-kelly-fraction', 'profile-kelly-custom'].map(id => document.getElementById(id).value).concat(selectedProfileBooks()));
}

function updatePreferenceState() {
	const dirty = preferenceValues() !== savedPreferenceValues;
	const count = selectedProfileBooks().length;
	document.getElementById('profile-books-count').textContent = count === profileBooks.length ? 'All books' : count + ' selected';
	profileSave.disabled = savingPreferences || !dirty;
	profileReset.disabled = savingPreferences || !dirty;
	document.getElementById('odds-preview').textContent = document.getElementById('odds-format-select').value === 'decimal'
		? 'Example: 1.91 / 2.50' : 'Example: -110 / +150';
	return dirty;
}

function loadProfilePreferences() {
	const metadata = CURR_USER?.metadata || {};
	startPage.replaceChildren(new Option('Homepage (default)', ''));
	for (const section of memberPageGroups(CURR_USER.tier)) {
		const group = document.createElement('optgroup');
		group.label = section.key === 'account' ? 'Account' : section.label;
		for (const page of section.pages) {
			const label = page.label.replace(/^[^a-z0-9]+/i, '');
			const sport = ['account', 'other'].includes(section.key) || /^(WNBA|CBB|CFB|College)\b/.test(label)
				? '' : section.key.toUpperCase();
			group.append(new Option(sport && !label.startsWith(sport) ? `${sport} · ${label}` : label, page.value));
		}
		startPage.append(group);
	}
	startPage.value = memberStartPage(CURR_USER);
	for (const input of profileBookList.querySelectorAll('input')) {
		input.checked = !Array.isArray(metadata.sportsbooks) || metadata.sportsbooks.includes(input.value);
	}
	document.getElementById('profile-palette').value = EVPalette.normalize(metadata.palette);
	EVPalette.reset(CURR_USER);
	document.getElementById('state-select').value = (metadata.state || '').toUpperCase();
	document.getElementById('unit-size-input').value = metadata.unit_size || 100;
	document.getElementById('profile-kelly-display').value = getProfileKellyDisplay();
	document.getElementById('odds-format-select').value = metadata.odds_format === 'decimal' ? 'decimal' : 'american';
	const tableScale = document.getElementById('profile-table-scale');
	tableScale.replaceChildren(...ODDS_TABLE_SCALES.map(value => {
		const option = document.createElement('option');
		option.value = String(value);
		option.textContent = `${value}%`;
		return option;
	}));
	tableScale.value = String(getProfileTableScale());
	document.getElementById('mobile-dropdown-alignment-select').value = getMobileDropdownAlignment();
	const select = document.getElementById('profile-kelly-fraction');
	select.innerHTML = kellyFractionOptions();
	initKellyFractionFields(select, document.getElementById('profile-kelly-custom'), getProfileKellyFraction());
	savedPreferenceValues = preferenceValues();
	updatePreferenceState();
}

function renderProfileAccount() {
	const tier = ['analyst', 'sharp'].includes(CURR_USER.tier) ? CURR_USER.tier : 'free';
	const paid = tier !== 'free';
	const canceled = paid && !!CURR_USER.metadata?.canceled;
	const email = CURR_SESSION.user.email || 'Your account';
	document.getElementById('profile-username').textContent = email;
	document.getElementById('profile-avatar').textContent = email.split('@')[0].replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || 'EV';
	document.getElementById('profile-tier-badge').textContent = `${title(tier)} member`;
	document.getElementById('profile-plan').textContent = title(tier);
	const plans = {
		free: ['A place to start exploring.', ['Selected free pages', 'Basic stats and research previews', 'Free Discord channels']],
		analyst: ['Your core player-prop toolkit.', ['Core props and odds comparison', 'Custom devig and saved layouts', 'Analyst Discord channels']],
		sharp: ['The full slate, before and during the game.', ['Expanded props and alternate lines', 'Main markets and live pages', 'All Discord channels']]
	};
	document.getElementById('profile-plan-description').textContent = plans[tier][0];
	document.getElementById('profile-plan-benefits').replaceChildren(...plans[tier][1].map(text => {
		const li = document.createElement('li'); li.textContent = text; return li;
	}));
	const status = document.getElementById('profile-plan-status');
	profileStatus(status, canceled ? 'Ending' : paid ? 'Member' : 'Free plan', canceled ? 'warning' : paid ? 'success' : 'muted');
	const date = CURR_USER.next_renewal ? new Date(CURR_USER.next_renewal) : null;
	document.getElementById('next-renewal-label').textContent = !paid ? 'Billing' : canceled ? 'Access ends' : 'Next renewal';
	document.getElementById('next-renewal').textContent = !paid ? 'No subscription' : date && !Number.isNaN(date.getTime())
		? date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : 'Not available';
	const billing = document.getElementById('profile-billing');
	billing.textContent = paid && !canceled ? 'Manage billing' : 'Explore plans';
	billing.dataset.action = paid && !canceled ? 'billing' : 'plans';
	const identity = CURR_SESSION.user.identities?.find(identity => identity.provider === 'discord');
	const connected = !!(CURR_USER.discord_id || identity);
	document.getElementById('discord-username').textContent = CURR_USER.discord_username || identity?.identity_data?.user_name || (connected ? 'Discord account linked' : 'Not connected yet');
	profileStatus(document.getElementById('profile-discord-status'), connected ? 'Connected' : 'Not linked', connected ? 'success' : 'muted');
	document.querySelector('#link-discord-btn .btn-text').textContent = connected ? 'Reconnect Discord' : 'Connect Discord';
	loadBetRoles();
	loadProfilePreferences();
}

let displayedAccount;
async function loadProfilePage() {
	showProfileState('loading');
	try {
		const result = await handleSession();
		if (result?.redirected) return;
		if (!ACCESS_TOKEN) { displayedAccount = null; showProfileState('guest'); return; }
		if (!CURR_USER || !CURR_SESSION) throw new Error('Profile unavailable');
		displayedAccount = CURR_SESSION.user.id;
		renderProfileAccount();
		showProfileState('ready');
	} catch (error) {
		showProfileState('error');
	}
}

window.addEventListener('ev-auth-changed', () => {
	// Another tab can sign in or switch accounts while a shortcut is suspended.
	if (document.body.dataset.profileState === 'loading') return;
	const id = CURR_SESSION?.user?.id || null;
	if (id !== displayedAccount && (id || displayedAccount)) {
		betRevision++;
		loadProfilePage();
	}
});

profileForm.addEventListener('input', () => {
	if (!savingPreferences) profileStatus(profileSaveStatus, updatePreferenceState() ? 'You have unsaved changes.' : 'Your preferences are up to date.');
});
profileForm.addEventListener('change', () => {
	if (!savingPreferences) profileStatus(profileSaveStatus, updatePreferenceState() ? 'You have unsaved changes.' : 'Your preferences are up to date.');
});
document.getElementById('profile-palette').addEventListener('change', event => {
	if (!savingPreferences) EVPalette.preview(event.target.value);
});
profileReset.addEventListener('click', () => {
	loadProfilePreferences();
	profileStatus(profileSaveStatus, 'Changes reset. Your saved preferences are restored.');
});

profileForm.addEventListener('submit', async event => {
	event.preventDefault();
	if (savingPreferences || !CURR_USER || !CURR_SESSION || !profileForm.reportValidity()) return;
	try {
		const unitSize = Number(document.getElementById('unit-size-input').value);
		if (!Number.isSafeInteger(unitSize) || unitSize < 1) throw new Error('Enter a whole-dollar unit size of at least $1.');
		const sportsbooks = selectedProfileBooks();
		if (!sportsbooks.length) {
			document.getElementById('my-sportsbooks').open = true;
			profileBookList.querySelector('input').focus();
			throw new Error('Select at least one sportsbook.');
		}
		const kellyDisplay = document.getElementById('profile-kelly-display').value;
		if (!['units', 'dollars'].includes(kellyDisplay)) throw new Error('Choose units or dollars for Kelly amounts.');
		const fraction = readKellyFractionFields(document.getElementById('profile-kelly-fraction'), document.getElementById('profile-kelly-custom'));
		const tableScale = document.getElementById('profile-table-scale').value;
		if (!validOddsTableScale(tableScale)) throw new Error('Choose a valid default table scale.');
		const palette = document.getElementById('profile-palette').value;
		if (!EVPalette.valid(palette)) throw new Error('Choose a valid site palette.');
		const metadata = {
			...CURR_USER.metadata,
			state: document.getElementById('state-select').value,
			odds_format: document.getElementById('odds-format-select').value,
			table_scale: Number(tableScale),
			palette,
			mobile_dropdown_alignment: document.getElementById('mobile-dropdown-alignment-select').value === 'left' ? 'left' : 'right',
			unit_size: unitSize, kelly_fraction: fraction, kelly_display: kellyDisplay
		};
		if (sportsbooks.length === profileBooks.length) delete metadata.sportsbooks;
		else metadata.sportsbooks = sportsbooks;
		if (startPage.value) {
			metadata.start_page = startPage.value;
			if (!memberStartPage({ tier: CURR_USER.tier, metadata })) throw new Error('Choose a valid start page.');
		} else delete metadata.start_page;
		savingPreferences = true;
		profileFields.disabled = true;
		updatePreferenceState();
		profileSave.setAttribute('aria-busy', 'true');
		profileSave.textContent = 'Saving...';
		profileStatus(profileSaveStatus, 'Saving your preferences...');
		const { error } = await SB.from('profiles').update({ metadata }).eq('id', CURR_SESSION.user.id);
		if (error) throw new Error('Could not save your preferences. Please try again.');
		CURR_USER.metadata = metadata;
		cacheProfile(CURR_USER);
		EVPalette.reset(CURR_USER);
		savedPreferenceValues = preferenceValues();
		profileStatus(profileSaveStatus, 'All preferences saved.', 'success');
	} catch (error) {
		profileStatus(profileSaveStatus, error.message || 'Could not save. Please try again.', 'error');
	} finally {
		savingPreferences = false;
		profileFields.disabled = false;
		profileSave.removeAttribute('aria-busy');
		profileSave.textContent = 'Save preferences';
		updatePreferenceState();
	}
});

document.getElementById('profile-billing').addEventListener('click', async event => {
	const button = event.currentTarget;
	if (button.dataset.action === 'plans') { changePage('pricing'); return; }
	if (!ACCESS_TOKEN || !CURR_USER) return;
	const status = document.getElementById('profile-billing-status');
	button.disabled = true;
	button.setAttribute('aria-busy', 'true');
	button.textContent = 'Opening billing...';
	profileStatus(status, '');
	try {
		const response = await fetch(`${API_BASE}/api/stripe-portal`, { method: 'POST', headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, Tier: CURR_USER.tier } });
		if (!response.ok) throw new Error();
		const data = await response.json();
		if (!data.url) throw new Error();
		if (IS_PACKAGED_APP && window.EVNative) await window.EVNative.openExternal(data.url);
		else window.location.href = data.url;
	} catch (error) {
		profileStatus(status, 'Billing could not be opened. Please try again.', 'error');
	} finally {
		button.disabled = false;
		button.removeAttribute('aria-busy');
		button.textContent = 'Manage billing';
	}
});

const betPanel = document.getElementById('discord-bets');
const betOptions = document.getElementById('discord-bet-options');
const betStatus = document.getElementById('discord-bet-status');
const betRetry = document.getElementById('discord-bet-retry');
let betRevision = 0;
const betNames = { mlb: 'MLB', nfl: 'NFL', nba: 'NBA', nhl: 'NHL', college: 'College' };

async function discordRequest(path, method, body) {
	const id = CURR_SESSION?.user?.id;
	const send = async options => {
		const token = await getFreshAccessToken(options);
		if (!token || CURR_SESSION?.user?.id !== id || CURR_USER?.id !== id || displayedAccount !== id) throw new Error('unauthorized');
		const response = await fetch(`${API_BASE}/api/discord/${path}`, {
			method, cache: 'no-store', signal: AbortSignal.timeout(15000),
			headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
			body: body ? JSON.stringify(body) : undefined
		});
		if (response.status === 401 && !options) return send({ forceRefresh: true, rejectedToken: token });
		const data = await response.json();
		if (!response.ok) throw new Error(data.error);
		return data;
	};
	return send();
}

function betRoleError(error) {
	const messages = {
		reconnect: 'Reconnect Discord above to verify your account and see your notifications.',
		not_in_guild: 'Join the Discord server, then reload notifications.',
		unauthorized: 'Sign in again to manage Discord notifications.',
		sharp_required: 'Bet notifications require a Sharp membership.',
		rate_limited: 'Discord is busy. Wait a moment, then try again.',
		permissions: 'The bot needs permission to manage these roles. Please contact support.'
	};
	profileStatus(betStatus, messages[error.message] || 'Could not confirm your Discord settings. Reload to check your roles.', 'error');
	betRetry.hidden = ['reconnect', 'sharp_required', 'unauthorized'].includes(error.message);
}

async function loadBetRoles() {
	const revision = ++betRevision;
	betOptions.replaceChildren();
	betRetry.hidden = true;
	betPanel.hidden = CURR_USER?.tier !== 'sharp';
	if (betPanel.hidden) return;
	if (!CURR_USER.discord_id && !CURR_SESSION.user.identities?.some(item => item.provider === 'discord')) {
		profileStatus(betStatus, 'Connect Discord above to choose your sports.');
		return;
	}
	profileStatus(betStatus, 'Checking Discord roles…');
	try {
		const { roles } = await discordRequest('bet-roles', 'GET');
		if (revision !== betRevision) return;
		const labels = Object.entries(betNames).map(([sport, name]) => {
			if (typeof roles?.[sport] !== 'boolean') throw new Error('invalid_response');
			const label = document.createElement('label');
			const input = document.createElement('input');
			input.type = 'checkbox';
			input.value = sport;
			input.checked = roles[sport];
			label.append(input, name);
			return label;
		});
		betOptions.replaceChildren(...labels);
		profileStatus(betStatus, '');
	} catch (error) {
		if (revision === betRevision) betRoleError(error);
	}
}
betRetry.addEventListener('click', loadBetRoles);
betOptions.addEventListener('change', async event => {
	const input = event.target;
	const sport = input.value, enabled = input.checked, revision = betRevision;
	for (const box of betOptions.querySelectorAll('input')) box.disabled = true;
	profileStatus(betStatus, 'Updating Discord…');
	try {
		const saved = await discordRequest('bet-roles', 'PUT', { sport, enabled });
		if (revision !== betRevision) return;
		if (saved.sport !== sport || saved.enabled !== enabled) throw new Error('invalid_response');
		profileStatus(betStatus, `${betNames[sport]} notifications ${enabled ? 'on' : 'off'}.`, 'success');
		for (const box of betOptions.querySelectorAll('input')) box.disabled = false;
	} catch (error) {
		if (revision !== betRevision) return;
		input.checked = !enabled;
		betRoleError(error);
	}
});

document.getElementById('link-discord-btn').addEventListener('click', async event => {
	const button = event.currentTarget;
	const text = button.querySelector('.btn-text');
	const originalText = text.textContent;
	const spinner = button.querySelector('.spinner');
	const status = document.getElementById('discord-action-status');
	button.disabled = true;
	button.setAttribute('aria-busy', 'true');
	text.textContent = 'Connecting...';
	spinner.hidden = false;
	profileStatus(status, '');
	try {
		const { url } = await discordRequest('login', 'POST');
		if (!url) throw new Error();
		if (IS_PACKAGED_APP && window.EVNative) {
			await window.EVNative.openExternal(url);
			button.disabled = false;
			button.removeAttribute('aria-busy');
			text.textContent = originalText;
			spinner.hidden = true;
		} else window.location.href = url;
	} catch (error) {
		profileStatus(status, 'Could not connect. Sign in again and retry.', 'error');
		button.disabled = false;
		button.removeAttribute('aria-busy');
		text.textContent = originalText;
		spinner.hidden = true;
	}
});

const discordError = profileParams.get('discordError');
if (profileParams.has('discordSuccess') || discordError) {
	const notice = document.getElementById('profile-notice');
	const messages = {
		not_in_guild: 'Your Discord account is linked. Join our server using the link below, then reconnect Discord to refresh your membership roles.',
		cancelled: 'Discord connection was canceled. You can try again below.',
		expired: 'Your Discord connection expired. Please reconnect below.',
		missing_code: 'Discord could not be connected. Please try again below.'
	};
	profileStatus(notice, discordError ? messages[discordError] || 'Discord could not be connected. Please try again.' : 'Your Discord account is now connected.', discordError ? 'error' : 'success');
	notice.hidden = false;
	const url = new URL(window.location.href);
	url.searchParams.delete('discordError'); url.searchParams.delete('discordSuccess');
	history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

document.getElementById('profile-retry').addEventListener('click', loadProfilePage);
loadProfilePage();
