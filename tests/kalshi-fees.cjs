// Run with Node: node tests/kalshi-fees.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../shared.js'), 'utf8');
function load(page = 'nfl', sport) {
	const context = vm.createContext({ PAGE: page, SPORT: sport });
	vm.runInContext(source.slice(source.indexOf('function americanToDecimal('), source.indexOf('function rowClick(')), context);
	vm.runInContext(source.slice(source.indexOf('function watchlistQuoteNumber('), source.indexOf('function watchlistQuoteFromStar(')), context);
	return context;
}
const plain = value => JSON.parse(JSON.stringify(value));

function loadOddsFormatter(format = 'american', page = 'nfl') {
	const context = load(page);
	context.CURR_USER = { metadata: { odds_format: format } };
	context.isStackedOddsCell = () => false;
	context.resolveLink = link => link;
	vm.runInContext(source.slice(source.indexOf('function liveNflMainMarket('), source.indexOf('function liveNflMainIdentity(')), context);
	vm.runInContext(source.slice(source.indexOf('function oddsAmericanToDecimal('), source.indexOf('function supportsOddsViews(')), context);
	vm.runInContext(source.slice(source.indexOf('function numFrom('), source.indexOf('const LIQUIDITY_BOOKS =')), context);
	vm.runInContext(source.slice(source.indexOf('const evOddsFormatter ='), source.indexOf('const oddsFormatter =')) + '\nglobalThis.formatOdds = evOddsFormatter;', context);
	return context;
}

function formatOdds(context, options = {}) {
	const { book, odds, under, fairVal, stackedOdds, ...extra } = {
		book: 'kal', odds: '+456/-567', under: false, fairVal: 440, stackedOdds: false, ...options,
	};
	const row = Object.freeze({ prop: 'rec', sport: 'nfl', ev: 5, under, fairVal,
		bookOdds: Object.freeze({ [book]: odds }), ...extra });
	const original = JSON.stringify(row);
	const output = context.formatOdds({
		getRow: () => ({ getData: () => row }),
		getValue: () => row.bookOdds[book],
		getField: () => `bookOdds.${book}`,
	}, { stackedOdds });
	assert.equal(JSON.stringify(row), original, 'Rendering preserves the raw row and frozen bookOdds');
	return output;
}

const greenPrices = html => html.match(/#00ff66|\bodds-positive\b/g)?.length || 0;
const touchdown = {
	player: 'saquon barkley', prop: 'attd', sport: 'nfl', book: 'kal', line: 104,
	handicap: 0.5, under: false, game: 'phi @ dal', bookOdds: { kal: '+104/-108' },
	links: { kal: 'https://kalshi.com/markets/kxnfltd/nfl-touchdowns/kxnfltd-26sep28phidal' },
};
const receptions = {
	player: 'dandre swift', prop: 'rec', book: 'kal', line: 456,
	handicap: 3.5, under: false, game: 'phi @ chi', bookOdds: { kal: '+456/-567' },
	links: { kal: 'https://kalshi.com/markets/kxnflrec/kxnflrec/kxnflrec-26sep28phichi' },
};

test('Swift receptions use the full NFL fee rather than the homer discount', () => {
	assert.equal(load('main').addKalshiFee('+456'), '425', 'The full fee is the default without row context');
	assert.equal(load('nfl').addKalshiFee('+456', receptions), '425');
	assert.equal(load('main').addKalshiFee('+456', { prop: 'rec', sport: 'nfl' }), '425');
	assert.equal(load('main', 'nfl').addKalshiFee('+456', { prop: 'rec' }), '425');
	assert.equal(load('main').addKalshiFee('+456', { prop: 'rec' }, 'nfl'), '425');
	assert.equal(load('nfl').addKalshiFee('+456', { prop: 'rec' }), '425', 'NFL rows without sport or links use their page context');
	assert.equal(load('main', 'nfl').addKalshiFee('+456', { prop: 'hr', sport: 'mlb' }), '425',
		'A homer row does not change the default fee outside the two homer pages');
	assert.equal(load('nfl', 'nfl').addKalshiFee('+456', {
		links: { kal: 'https://kalshi.com/markets/kxmlbhr/mlb-home-runs/kxmlbhr-26sep28' },
	}), '425', 'A homer market link does not select a reduced fee on other pages');
});

test('Every NFL prop series in the current feed carries its fee onto mixed pages', () => {
	const context = load('main', 'mlb');
	for (const series of ['KXNFLPASSYDS', 'KXNFLRSHYDS', 'KXNFLRECYDS', 'KXNFLREC', 'KXNFLPASSATT', 'KXNFLPASSCOMP']) {
		const links = { kal: `https://kalshi.com/markets/${series}/${series}-26SEP28PHICHI` };
		assert.equal(context.addKalshiFee('+456', { links }), '425', series);
	}
});

test('NFL prop Best Book and watchlist use the adjusted quote while raw prices remain intact', () => {
	const context = load('nfl');
	const original = JSON.stringify(receptions);
	const prices = Object.freeze({ kal: '+456/-567', fd: '+430/-550' });
	assert.deepEqual(plain(context.highestOver(prices, [], 0, '', false, receptions)),
		{ book: 'fd', value: 430, raw: '+430' }, 'FanDuel beats Kalshi after its full fee');
	assert.deepEqual(plain(context.highestOver(prices, [], 0, 'kal', false, receptions)),
		{ book: 'kal', value: 425, raw: '425' });
	assert.deepEqual(plain(context.displayedBestBookQuote(receptions)), { book: 'kal', line: 425 });
	assert.deepEqual(plain(context.watchlistQuote(receptions)),
		{ book: 'kal', odds: 425, under: false, handicap: 3.5, game: 'phi @ chi' });
	assert.equal(context.displayedBestBookQuote({ ...receptions, line: 425 }).line, 425,
		'Render an already-adjusted quote from the raw price without charging twice');
	assert.equal(context.watchlistQuote({ ...receptions, line: 425 }, 'nfl', false).odds, 425,
		'Mobile cards retain their displayed adjusted price');
	assert.deepEqual(prices, { kal: '+456/-567', fd: '+430/-550' });
	assert.equal(JSON.stringify(receptions), original);
});

test('Barkley touchdown quotes charge the full fee on both sides', () => {
	const context = load('tds');
	assert.equal(context.addKalshiFee('+104/-108', touchdown), '-104/-116');
	assert.equal(context.addKalshiFee('+104', touchdown), '-104');
	assert.equal(context.addKalshiFee('-108', touchdown), '-116');
});

test('Touchdown fees follow the market on other pages and page fallback on TDs', () => {
	const context = load('main');
	for (const prop of ['attd', 'ftd']) {
		assert.equal(context.addKalshiFee('+104/-108', { prop }), '-104/-116');
	}
	for (const kal of [touchdown.links.kal, 'https://kalshi.com/markets/KXNFLTD-26SEP28PHIDAL']) {
		assert.equal(context.addKalshiFee('+104/-108', { links: { kal } }), '-104/-116');
	}
	for (const page of ['tds', 'tds2']) {
		assert.equal(context.addKalshiFee('+104/-108', {}, page), '-104/-116');
		assert.equal(load(page).addKalshiFee('+104/-108'), '-104/-116');
	}
});

test('Only Dingers and Dingers 2 retain the reduced homer fee', () => {
	for (const page of ['dingers', 'dingers2']) {
		const context = load(page);
		assert.equal(context.addKalshiFee('+567', { prop: 'hr', sport: 'mlb' }), '547',
			'The 15-cent Tatis home-run quote stays approximately +547 after fees');
		assert.equal(context.addKalshiFee('+104/-108', { prop: 'hr', sport: 'mlb' }), '100/-112');
	}
	assert.equal(load('mlb').addKalshiFee('+104/-108', { prop: 'hr', sport: 'mlb' }), '-104/-116');
	assert.equal(load('main').addKalshiFee('+104/-108'), '-104/-116');
});

test('NHL scorer and prop pages use the full fee on both sides, including missing row context', () => {
	for (const page of ['atgs', 'atgs2', 'nhl', 'fgs']) {
		assert.equal(load(page).addKalshiFee('+104/-108'), '-104/-116', page);
		assert.equal(load('main').addKalshiFee('+456', {}, page), '425', page);
	}
	assert.equal(load('main', 'nhl').addKalshiFee('+456', { prop: 'sog' }), '425');
	assert.equal(load('main', 'mlb').addKalshiFee('+456', { sport: 'NHL', prop: 'pts' }), '425');
	for (const prop of ['atgs', 'fgs', 'lgs']) {
		assert.equal(load('main').addKalshiFee('+456', { prop }), '425', prop);
	}
	assert.equal(load('main', 'nhl').addKalshiFee('+456', { sport: 'mlb', prop: 'hr' }), '425',
		'Explicit MLB row context retains the default fee on a mixed page');
});

test('NHL and homer market links both retain the default full fee on mixed pages', () => {
	for (const kal of [
		'https://kalshi.com/markets/kxnhlanygoal/nhl-goals/kxnhlanygoal-26oct01',
		'https://kalshi.com/markets/KXNHLGOAL-26OCT01',
	]) {
		assert.equal(load('main', 'mlb').addKalshiFee('+104/-108', { links: { kal } }), '-104/-116');
	}
	assert.equal(load('nhl', 'nhl').addKalshiFee('+456', {
		links: { kal: 'https://kalshi.com/markets/kxmlbhr/mlb-home-runs/kxmlbhr-26sep30' },
	}), '425');
});

test('Hockey best-book and saved quotes use full fees without altering raw prices or charging twice', () => {
	for (const page of ['atgs', 'atgs2', 'nhl']) {
		const context = load(page, 'nhl');
		const row = {
			prop: page === 'nhl' ? 'sog' : 'atgs', handicap: 1.5, under: false,
			book: 'kal', line: 456, outlierBook: 'kal', outlierLine: 456,
			bookOdds: Object.freeze({ kal: '+456/-567', fd: '+430/-550' }),
		};
		const original = JSON.stringify(row);
		assert.deepEqual(plain(context.highestOver(row.bookOdds, [], 0, '', false, row)),
			{ book: 'fd', value: 430, raw: '+430' }, page);
		assert.deepEqual(plain(context.highestOver(row.bookOdds, [], 0, 'kal', false, row)),
			{ book: 'kal', value: 425, raw: '425' }, page);
		assert.equal(context.displayedBestBookQuote(row).line, 425, page);
		assert.equal(context.watchlistQuote(row).odds, 425, page);
		assert.equal(context.displayedBestBookQuote({ ...row, line: 425, outlierLine: 425 }).line, 425, page);
		assert.equal(context.watchlistQuote({ ...row, line: 425, outlierLine: 425 }, page, false).odds, 425, page);
		assert.equal(JSON.stringify(row), original, page);
	}
});

test('The full fee defaults across sports and shared pages without market metadata', () => {
	for (const page of ['nba', 'pts', 'threes', 'main', 'live', 'tracker', 'outliers', 'mlb',
		'strikeouts', 'nfl', 'nhl', 'wnba', 'ncaab', 'soccer', 'ufc', 'unknown', '']) {
		const context = load(page);
		assert.equal(context.kalshiFeeRate(), 0.07, page);
		assert.equal(context.addKalshiFee('+104/-108'), '-104/-116', page);
		assert.equal(context.addKalshiFee('+456'), '425', page);
	}
});

test('Page context alone controls the homer discount, regardless of row sport or links', () => {
	const rows = [
		{}, { prop: 'hr', sport: 'mlb' }, { prop: 'pts', sport: 'nba' },
		{ prop: 'atgs', sport: 'nhl' }, { prop: 'attd', sport: 'nfl' },
		{ links: { kal: 'https://kalshi.com/markets/kxmlbhr/mlb-home-runs/kxmlbhr-26oct17' } },
		{ links: { kal: 'https://kalshi.com/markets/KXNBAPTS/KXNBAPTS-26OCT17' } },
		{ links: { kal: 'https://kalshi.com/markets/kxnfltd/nfl-touchdowns/kxnfltd-26oct17' } },
	];
	for (const page of ['dingers', 'dingers2', 'main', 'nba', 'tracker', 'mlb']) {
		const discounted = ['dingers', 'dingers2'].includes(page);
		const context = load(page, 'nfl');
		const mixed = load('tracker', 'mlb');
		for (const row of rows) {
			assert.equal(context.addKalshiFee('+104/-108', row), discounted ? '100/-112' : '-104/-116', `${page}: ${JSON.stringify(row)}`);
			assert.equal(mixed.addKalshiFee('+456', row, page), discounted ? '440' : '425', `Explicit quote page ${page}`);
		}
	}
});

test('NBA best-book and saved quotes use full fees on both sides without mutation or double charging', () => {
	for (const page of ['nba', 'pts', 'threes']) {
		const context = load(page);
		const prices = Object.freeze({ kal: '+104/-108', fd: '+100/-110' });
		for (const under of [false, true]) {
			const effective = under ? -116 : -104;
			const row = Object.freeze({ player: 'nba example', prop: page === 'threes' ? '3ptm' : 'pts',
				handicap: 2.5, under, game: 'bos @ ny', book: 'kal', line: under ? -108 : 104, bookOdds: prices });
			const before = JSON.stringify(row);
			assert.deepEqual(plain(context.highestOver(prices, [], 0, '', under, row)),
				{ book: 'fd', value: under ? -110 : 100, raw: under ? '-110' : '+100' }, page);
			assert.deepEqual(plain(context.highestOver(prices, [], 0, 'kal', under, row)),
				{ book: 'kal', value: effective, raw: String(effective) }, page);
			assert.equal(context.displayedBestBookQuote(row).line, effective);
			assert.equal(context.watchlistQuote(row).odds, effective);
			assert.equal(context.displayedBestBookQuote({ ...row, line: effective }).line, effective);
			assert.equal(context.watchlistQuote({ ...row, line: effective }, page, false).odds, effective);
			assert.equal(JSON.stringify(row), before);
		}
	}
});

test('Empty and missing sides remain missing instead of manufacturing prices', () => {
	const context = load('tds');
	for (const [input, expected] of [['', ''], ['-', '-'], ['+104/', '-104/'], ['/-108', '/-116'], ['-/0', '-/0']]) {
		assert.equal(context.addKalshiFee(input, touchdown), expected);
	}
});

test('Best book selection compares after-fee prices before choosing a winner', () => {
	const context = load('tds');
	const prices = Object.freeze({ kal: '+104/-108', fd: '+100/-110' });
	assert.deepEqual(plain(context.highestOver(prices, [], 0, '', false, touchdown)),
		{ book: 'fd', value: 100, raw: '+100' });
	assert.deepEqual(plain(context.highestOver(prices, [], 0, '', true, touchdown)),
		{ book: 'fd', value: -110, raw: '-110' });
	assert.deepEqual(plain(load('nfl').highestOver(prices, [], 0, '', false, touchdown)),
		{ book: 'fd', value: 100, raw: '+100' }, 'The row market selects its fee outside the TD page');
	assert.equal(context.highestOver({ kal: '+130/-150', fd: '+100/-110' }, [], 0, '', false, touchdown).book, 'kal',
		'Kalshi still wins when its after-fee quote is higher');
	assert.deepEqual(prices, { kal: '+104/-108', fd: '+100/-110' }, 'Raw prices stay available for comparison and devigging');
});

test('Fee-aware best book selection respects exclusions, specific books, boosts, and unavailable unders', () => {
	const context = load('tds');
	const prices = { kal: '+104/-108', fd: '+100/-110' };
	assert.deepEqual(plain(context.highestOver(prices, ['fd'], 0, '', false, touchdown)),
		{ book: 'kal', value: -104, raw: '-104' });
	assert.deepEqual(plain(context.highestOver(prices, [], 0, 'kal', true, touchdown)),
		{ book: 'kal', value: -116, raw: '-116' });
	assert.deepEqual(plain(context.highestOver(prices, [], 20, '', false, touchdown)),
		{ book: 'fd', value: 120, raw: '+100' });
	assert.equal(context.highestOver(prices, [], 20, 'kal', false, touchdown).value,
		context.applyProfitBoost(-104, 20));
	assert.equal(context.highestOver({ kal: '+104', fd: '+100/-110' }, [], 0, '', true, touchdown).book, 'fd');
	assert.equal(context.highestOver({ kal: '+104' }, [], 0, '', true, touchdown).book, null);
});

test('Best Book and watchlist quotes use the same TD fee without changing the raw row', () => {
	const context = load('nfl');
	const original = JSON.stringify(touchdown);
	assert.deepEqual(plain(context.displayedBestBookQuote(touchdown)), { book: 'kal', line: -104 });
	assert.equal(context.displayedBestBookQuote({ ...touchdown, under: true }).line, -116);
	assert.deepEqual(plain(context.watchlistQuote(touchdown)),
		{ book: 'kal', odds: -104, under: false, handicap: 0.5, game: 'phi @ dal' });
	assert.equal(context.watchlistQuote({ ...touchdown, under: true }).odds, -116);
	assert.equal(context.displayedBestBookQuote({ ...touchdown, line: -104 }).line, -104,
		'An already-adjusted row is recomputed from its raw price, never charged twice');
	assert.equal(context.watchlistQuote({ ...touchdown, line: -104 }, 'nfl', false).odds, -104,
		'Mobile cards capture their displayed price without another fee');
	assert.equal(JSON.stringify(touchdown), original);
});

test('Explicit quote page and outlier book selection preserve their fee context', () => {
	const context = load('dingers');
	const outlier = { book: 'fd', line: 100, outlierBook: 'kal', outlierLine: 104,
		bookOdds: { fd: '+100/-110', kal: '+104/-108' } };
	assert.deepEqual(plain(context.displayedBestBookQuote(outlier, 'tds2')), { book: 'kal', line: -104 });
	assert.equal(context.watchlistQuote(outlier, 'tds2').odds, -104);
	assert.equal(context.displayedBestBookQuote({ book: 'kal', line: 567, prop: 'hr', bookOdds: { kal: '+567' } }, 'dingers').line, 547);
	const homer = { book: 'kal', line: 567, prop: 'hr', sport: 'mlb', bookOdds: { kal: '+567' },
		links: { kal: 'https://kalshi.com/markets/kxmlbhr/kxmlbhr-26oct17' } };
	const tracker = load('tracker');
	for (const page of ['dingers', 'dingers2']) {
		assert.equal(tracker.displayedBestBookQuote(homer, page).line, 547);
		assert.equal(tracker.watchlistQuote(homer, page).odds, 547);
	}
	assert.equal(tracker.displayedBestBookQuote(homer).line, Number(tracker.addKalshiFee('+567')));
	assert.notEqual(tracker.watchlistQuote(homer).odds, 547, 'Tracker defaults to the full fee without an explicit homer quote page');
});

test('NBA compact and stacked highlights use full fees while displaying raw market prices', () => {
	for (const page of ['nba', 'pts', 'threes']) {
		const context = loadOddsFormatter('american', page);
		for (const stackedOdds of [false, true]) {
			for (const under of [false, true]) {
				const options = { prop: page === 'threes' ? '3ptm' : 'pts', sport: undefined,
					odds: under ? '-567/+456' : '+456/-567', under, stackedOdds };
				assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: 440 })), 0,
					`${page}: raw +456 becomes +425, below fair +440`);
				const winning = formatOdds(context, { ...options, fairVal: 400 });
				assert.equal(greenPrices(winning), 1, `${page}: only the selected side is highlighted`);
				assert.match(winning, /\+456/);
				assert.doesNotMatch(winning, /425/);
			}
		}
	}
});

test('Compact and stacked EV highlights compare each selected Kalshi side after fees', () => {
	const context = loadOddsFormatter('american', 'main');
	assert.equal(context.addKalshiFee('+456', { prop: 'rec', sport: 'nfl' }), '425');
	for (const stackedOdds of [false, true]) {
		for (const under of [false, true]) {
			const odds = under ? '-567/+456' : '+456/-567';
			const options = { odds, under, stackedOdds };
			const losing = formatOdds(context, { ...options, fairVal: 440 });
			assert.equal(greenPrices(losing), 0, `Raw +456 is below +440 after fees: ${JSON.stringify(options)}`);
			const winning = formatOdds(context, { ...options, fairVal: 400 });
			assert.equal(greenPrices(winning), 1, 'Only the selected side turns green when +425 beats fair value');
			assert.match(winning, /\+456/, 'The visible market price stays raw');
			assert.doesNotMatch(winning, /425/, 'The effective quote is used only for the comparison');
			if (stackedOdds) {
				assert.match(winning, new RegExp(`class="stacked-odds-line odds-positive" title="${under ? 'Under' : 'Over'}"`));
			} else {
				assert.match(winning, /style='color:#00ff66'>\+456<\/span>/);
			}
		}
	}
});

test('Kalshi highlights handle fee adjustments crossing from positive to negative American odds', () => {
	const context = loadOddsFormatter();
	for (const stackedOdds of [false, true]) {
		for (const under of [false, true]) {
			const options = { odds: under ? '-108/+104' : '+104/-108', under, stackedOdds, prop: 'attd' };
			assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: 100 })), 0,
				'+104 becomes -104 after fees and cannot beat +100');
			assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: -110 })), 1,
				'-104 still beats -110');
		}
	}
});

test('Ordinary books retain EV highlighting and missing selections or fair values never turn green', () => {
	const context = loadOddsFormatter();
	for (const stackedOdds of [false, true]) {
		for (const under of [false, true]) {
			const options = { book: 'fd', odds: under ? '-567/+456' : '+456/-567', under, stackedOdds };
			assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: 440 })), 1);
			assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: 470 })), 0);
			assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: 440, ev: -1 })), 0);
			for (const fairVal of [undefined, null, '', '-', 'not a price', 0, NaN, Infinity]) {
				assert.equal(greenPrices(formatOdds(context, { ...options, fairVal })), 0, `Invalid FV ${String(fairVal)}`);
			}
		}
		for (const odds of ['+456', '+456/', '+456/-']) {
			assert.equal(greenPrices(formatOdds(context, { odds, under: true, fairVal: 400, stackedOdds })), 0,
				`Missing under cannot be highlighted: ${odds}`);
		}
		for (const odds of ['', '-', '/+456', '-/+456']) {
			assert.equal(greenPrices(formatOdds(context, { odds, under: false, fairVal: 400, stackedOdds })), 0,
				`Missing over cannot be highlighted: ${odds}`);
		}
		assert.equal(greenPrices(formatOdds(context, { book: 'fd', odds: '-100', fairVal: 100, stackedOdds })), 1,
			'Both signs of even money have the same payout');
	}
});

test('ProphetX odds highlighting includes its registered fee', () => {
	const context = loadOddsFormatter();
	for (const stackedOdds of [false, true]) {
		assert.equal(greenPrices(formatOdds(context, { book: 'px', fairVal: 450, stackedOdds })), 0,
			'A registered PX fee reduces the offered +456 below +450');
		assert.equal(greenPrices(formatOdds(context, { book: 'px', fairVal: 440, stackedOdds })), 1);
	}
});

test('Decimal display keeps raw odds while EV highlighting still uses effective American prices', () => {
	const context = loadOddsFormatter('decimal');
	for (const stackedOdds of [false, true]) {
		for (const fairVal of [440, 400]) {
			const output = formatOdds(context, { fairVal, stackedOdds });
			assert.match(output, /5\.56/);
			assert.match(output, /1\.18/);
			assert.doesNotMatch(output, /5\.25|\+456/);
			assert.equal(greenPrices(output), fairVal === 400 ? 1 : 0);
		}
	}
});

test('Novig pregame fees add entry cost and conservatively round effective odds', () => {
	for (const page of ['nba', 'nfl', 'nhl', 'atgs', 'tds', 'dingers', 'main', 'parlays']) {
		const context = load(page);
		// 100 $1-payout contracts at 50 cents cost $50.75 and still pay $100.
		assert.equal(context.addNovigFee('+100'), '-104', page);
		assert.equal(context.addNovigFee('+200/-200'), '194/-207', page);
		assert.equal(context.addNovigFee('+300'), '291', page);
		assert.equal(context.addNovigFee('+102'), '-102', page);
		assert.equal(context.addNovigFee('+104'), '100', page);
	}
	const context = load('live');
	assert.equal(context.addNovigFee('+100'), '-107', 'Live uses the 0.06 coefficient');
	assert.equal(context.addNovigFee('+100', {}, 'nba'), '-104', 'Explicit quote page controls the fee');
	for (const raw of ['', '-', '/', '-/-', '0', 'NaN', 'Infinity', '100abc']) {
		assert.equal(context.addNovigFee(raw), raw, `Unavailable or invalid price: ${raw}`);
	}
	assert.equal(load().addNovigFee('+200/-'), '194/-');
	assert.equal(load().addNovigFee('-/-200'), '-/-207');
});

test('Novig pregame fee respects archived dates and the midnight Eastern cutoff', () => {
	const context = load('analysis');
	for (const date of ['2026-11-30', '2026-12-01T04:59:59Z']) {
		assert.equal(context.addNovigFee('+200/-200', { date }), '+200/-200', date);
		assert.equal(context.addNovigFee('+200/-200', { dt: date }), '+200/-200', date);
	}
	for (const date of ['2026-12-01', '2026-12-01T05:00:00Z', '2026-12-02']) {
		assert.equal(context.addNovigFee('+200/-200', { date }), '194/-207', date);
	}
	context.DATE = '2026-11-30';
	assert.equal(context.addNovigFee('+100'), '+100', 'Historical page date is the fallback');
	assert.equal(context.addNovigFee('+100', { dt: '2026-12-01' }), '-104', 'Row date takes priority');
	assert.equal(context.addNovigFee('+100', { date: '2026-11-30' }, 'live'), '-107',
		'The new pregame cutoff does not turn off existing live fees');
});

test('Novig best-book selection and saved quotes use fees exactly once', () => {
	const context = load('nba');
	const prices = Object.freeze({ nv: '+200/-200', fd: '+195/-205' });
	const row = Object.freeze({ book: 'nv', line: 200, bookOdds: prices,
		date: '2026-12-01', prop: 'pts', handicap: 25.5, game: 'bos @ ny', under: false });
	const original = JSON.stringify(row);
	assert.equal(context.highestOver(prices, [], 0, '', false, row).book, 'fd');
	assert.equal(context.highestOver(prices, [], 0, '', true, row).book, 'fd');
	assert.equal(context.highestOver(prices, [], 0, 'nv', false, row).value, 194);
	assert.equal(context.highestOver(prices, ['fd'], 0, '', true, row).value, -207);
	assert.equal(context.highestOver(prices, [], 0, '', false, { date: '2026-11-30' }).book, 'nv');
	assert.equal(context.highestOver({ nv: '+200' }, [], 0, '', true, row).book, null);
	assert.deepEqual(plain(context.displayedBestBookQuote(row)), { book: 'nv', line: 194 });
	assert.equal(context.watchlistQuote(row).odds, 194);
	assert.equal(context.watchlistQuote({ ...row, under: true }).odds, -207);
	assert.equal(context.displayedBestBookQuote({ ...row, line: 194 }).line, 194);
	assert.equal(JSON.stringify(row), original, 'Reference prices remain raw and unchanged');
});

test('Novig highlights use after-fee EV on both sides while displaying raw prices', () => {
	const context = loadOddsFormatter();
	for (const stackedOdds of [false, true]) {
		for (const under of [false, true]) {
			const options = { book: 'nv', odds: under ? '-200/+200' : '+200/-200', under,
				stackedOdds, date: '2026-12-01' };
			const output = formatOdds(context, { ...options, fairVal: 195 });
			assert.match(output, /\+200/);
			assert.equal(greenPrices(output), 0, 'Raw +200 is below fair +195 after the fee');
			assert.equal(greenPrices(formatOdds(context, { ...options, fairVal: 190 })), 1);
			assert.equal(greenPrices(formatOdds(context, { ...options, date: '2026-11-30', fairVal: 195 })), 1);
		}
	}
});

test('Parlay straight-leg offers replace stale fee-free server estimates without double charging', () => {
	const context = load('parlays');
	context.market = 'nba';
	context.validPrice = price => Number.isFinite(Number(price)) && Math.abs(Number(price)) >= 100;
	context.currentPrice = (quote, side) => context.validPrice(quote?.[side]) ? Number(quote[side]) : null;
	const parlays = fs.readFileSync(path.join(__dirname, '../parlays.js'), 'utf8');
	vm.runInContext(parlays.slice(parlays.indexOf('  function currentOfferPrice('), parlays.indexOf('  function liquidityAmount(')), context);
	const quote = Object.freeze({ over: 200, under: -200, bet_over: 200, bet_under: -200,
		updated_at: '2026-12-01T12:00:00Z' });
	assert.equal(context.currentOfferPrice(quote, 'nv'), 194);
	assert.equal(context.currentOfferPrice(quote, 'nv', 'under'), -207);
	assert.equal(context.currentOfferPrice({ ...quote, bet_over: 194 }, 'nv'), 194);
	assert.equal(context.currentOfferPrice({ ...quote, updated_at: '2026-11-30T12:00:00Z' }, 'nv'), 200);
	assert.equal(context.currentOfferPrice(quote, 'fd'), 200);
	assert.equal(context.currentOfferPrice({ under: -200 }, 'nv'), null);
});

test('ProphetX current taker entry fee and legacy archives stay separate', () => {
    const ctx=load('nhl');
    for(const [raw,net] of [['100','-103'],['200','195'],['500','487'],['-200','-206']]) {
        assert.equal(ctx.addPXFee(raw),net);
        assert.equal(ctx.addPXFee(raw,{dt:'2026-12-09'}),net);
    }
    assert.equal(ctx.addPXFee('200/-250',{dt:'2026-12-08'}),'196/-256');
    assert.equal(ctx.addPXFee('200',{dt:'2026-12-09T04:59:59Z'}),'196');
    assert.equal(ctx.addPXFee('200',{dt:'2026-12-09T05:00:00Z'}),'195');
    assert.equal(ctx.addPXFee('/200'),'/195');
    assert.equal(ctx.addPXFee('200/'),'195/');
    const quotes=Object.freeze({px:'200/-250',fd:'196/-240'});
    assert.equal(ctx.highestOver(quotes,[],0,'',false,{dt:'2026-12-09'}).book,'fd');
    assert.equal(quotes.px,'200/-250');
    const row={prop:'atgs',dt:'2026-12-09',book:'px',line:200,handicap:.5,bookOdds:quotes};
    assert.equal(ctx.watchlistQuote(row).odds,195);
    assert.equal(ctx.watchlistQuote({...row,line:195}).odds,195);
});
