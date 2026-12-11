const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const shared = fs.readFileSync(path.join(__dirname, '../shared.js'), 'utf8');
const weights = fs.readFileSync(path.join(__dirname, '../weights.js'), 'utf8');
const implied = price => price > 0 ? 100 / (100 + price) : -price / (100 - price);
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

function load(options = {}) {
    const context = vm.createContext({
        PAGE: 'nba', SPORT: 'nba', DEVIG: '', DEVIG_EXCLUDED: [], WEIGHT: '',
        METHOD: 'mult', VIG: '7', RES: undefined, ...options,
    });
    vm.runInContext(shared.match(/^const ALL_WEIGHTABLE_BOOKS = .*;$/m)[0], context);
    vm.runInContext(shared.slice(shared.indexOf('function getDevigReferenceBooks('), shared.indexOf('function getAverageImplied(')), context);
    vm.runInContext(weights.slice(weights.indexOf('function getDefaultWeights('), weights.indexOf('function renderWeightSettings(')), context);
    vm.runInContext(shared.slice(shared.indexOf('let FB_CONFIG = {};'), shared.indexOf('function getSavedFilterBuilders()')), context);
    vm.runInContext('globalThis.setConfig = config => { FB_CONFIG = config; };', context);
    return context;
}

const longshot = (bookOdds = {}, extra = {}) => ({
    player: 'Example Player', prop: '3ptm', handicap: 5.5, sport: 'nba', under: false,
    book: 'fd', line: 3000,
    bookOdds: { fd: '3000/-10000', dk: '2000/-5000', b365: '1000/-3000', nv: '-153/125', ...bookOdds },
    ...extra,
});

test('the screenshot pattern is hidden by default without changing quotes or calculated values', () => {
    const context = load();
    const row = longshot({}, { ev: 350.25, fairVal: 120, kelly: 0.3 });
    Object.freeze(row.bookOdds);
    Object.freeze(row);
    const before = JSON.stringify(row);
    const result = context.getExtremeMarketDisagreement(row);
    assert.equal(result.book, 'nv');
    close(result.probability, implied(-153));
    close(result.medianProbability, implied(2000));
    assert.equal(result.peerCount, 3);
    assert.equal(context.passesFilterBuilder(row), false);
    assert.equal(JSON.stringify(row), before, 'Filtering must not rewrite prices or the devig result');
});

test('a genuine better longshot price is retained instead of being filtered for low probability', () => {
    const context = load();
    const row = longshot({ fd: '1300/-2500', dk: '680/-1000', b365: '700/-1100', nv: '710/-1000' });
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    assert.equal(context.passesFilterBuilder(row), true);
    const extraLong = longshot({ fd: '10000/-50000', dk: '1000/-2000', b365: '1100/-2200', nv: '1200/-2300' });
    assert.equal(context.getExtremeMarketDisagreement(extraLong), null, 'Low implied probability alone is not a disagreement');
});

test('both a threefold probability difference and a 15-point gap are required', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    const smallGap = longshot({ fd: '3000', dk: '3000', b365: '3000', nv: '500' });
    assert.equal(context.getExtremeMarketDisagreement(smallGap), null, 'Large ratio with a 13-point gap is insufficient');
    const smallRatio = longshot({ fd: '300', dk: '300', b365: '300', nv: '-200' });
    assert.equal(context.getExtremeMarketDisagreement(smallRatio), null, 'Large gap with less than a threefold ratio is insufficient');
    assert.equal(context.getExtremeMarketDisagreement(longshot()).book, 'nv');
});

test('selected positive finite reference weights determine eligibility', () => {
    const row = longshot();
    assert.equal(load({ DEVIG: 'nv', WEIGHT: '1' }).getExtremeMarketDisagreement(row).book, 'nv');
    assert.equal(load({ DEVIG: 'nv', WEIGHT: '0.001' }).getExtremeMarketDisagreement(row).book, 'nv');
    for (const weight of ['0', '-1', 'NaN', 'Infinity', '']) {
        assert.equal(load({ DEVIG: 'nv', WEIGHT: weight }).getExtremeMarketDisagreement(row), null, weight);
    }
    assert.equal(load({ DEVIG: 'fd+dk', WEIGHT: '1+1' }).getExtremeMarketDisagreement(row), null);
    assert.equal(load({ DEVIG: 'fd+nv', WEIGHT: '2+0' }).getExtremeMarketDisagreement(row), null);
    assert.equal(load({ DEVIG: 'fd+nv', WEIGHT: '2+1' }).getExtremeMarketDisagreement(row).book, 'nv');
    assert.equal(load({ DEVIG: 'only+fd+nv;2+1' }).getExtremeMarketDisagreement(row).book, 'nv');
});

test('reference exclusions retain the quote while removing it from disagreement eligibility', () => {
    const context = load({ DEVIG_EXCLUDED: ['nv'] });
    const row = longshot();
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    assert.equal(context.passesFilterBuilder(row), true);
    assert.equal(row.bookOdds.nv, '-153/125');
    context.DEVIG_EXCLUDED = [];
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'nv');
    context.DEVIG = 'nv';
    context.WEIGHT = '1';
    context.DEVIG_EXCLUDED = ['nv'];
    assert.equal(context.getExtremeMarketDisagreement(row), null);
});

test('raw probability comparison uses all present references regardless of normal EV default weights', () => {
    const context = load({ VIG: '0' });
    const row = longshot({}, { bookOdds: { fd: '3000', dk: '2000', b365: '1000', bol: '-153' } });
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'bol');
    context.VIG = '7';
    assert.equal(context.getExtremeMarketDisagreement(row), null, 'BOL is not part of the existing default EV weights');
    context.VIG = '0';
    context.DEVIG_EXCLUDED = ['bol'];
    assert.equal(context.getExtremeMarketDisagreement(row), null);
});

test('raw selected comparisons use their actual equally weighted reference set', () => {
    const context = load({ VIG: '0', DEVIG: 'fd+nv', WEIGHT: '1+0' });
    const row = longshot();
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'nv', 'Raw comparisons still use zero-weight selected books');
    context.DEVIG = 'fd+dk';
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    context.DEVIG = 'nv';
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'nv');
    context.DEVIG = 'fd';
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    context.DEVIG = 'nv';
    context.DEVIG_EXCLUDED = ['nv'];
    assert.equal(context.getExtremeMarketDisagreement(row), null);
});

test('displayed calculation mode, rather than page name, determines the contributing references', () => {
    const row = longshot({}, { bookOdds: { fd: '3000', dk: '2000', b365: '1000', bol: '-153' } });
    for (const PAGE of ['nba', 'outliers', 'atgs', 'atgs2', 'dingers2']) {
        assert.equal(load({ PAGE, VIG: '0' }).getExtremeMarketDisagreement(row).book, 'bol', PAGE);
        assert.equal(load({ PAGE, VIG: '7' }).getExtremeMarketDisagreement(row), null, PAGE);
    }
});

test('a sportsbook candidate is left out of its own independent comparison', () => {
    const context = load({ DEVIG: 'circa', WEIGHT: '1' });
    const insufficient = longshot({}, { bookOdds: { fd: '3000', dk: '2000', circa: '-153' } });
    assert.equal(context.getExtremeMarketDisagreement(insufficient), null, 'Candidate cannot serve as the third peer');
    const enough = { ...insufficient, bookOdds: { ...insufficient.bookOdds, b365: '1000' } };
    const result = context.getExtremeMarketDisagreement(enough);
    assert.equal(result.book, 'circa');
    assert.equal(result.peerCount, 3);
    close(result.medianProbability, implied(2000));
});

test('exchange quotes alone cannot supply a sportsbook comparison', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    for (const bookOdds of [
        { nv: '-153' },
        { nv: '-153', px: '3000', kal: '3000', poly: '3000' },
    ]) {
        assert.equal(context.getExtremeMarketDisagreement(longshot({}, { bookOdds })), null, JSON.stringify(bookOdds));
    }
});

test('Hard Rock regional quotes count as one independent peer', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    const row = longshot({}, { bookOdds: { hr: '2000', hr_az: '2200', hr_oh: '2400', nv: '200' } });
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    row.bookOdds.fd = '3000';
    assert.equal(context.getExtremeMarketDisagreement(row), null, 'Three HR variants plus FD are only two peers');
    row.bookOdds.dk = '1000';
    const result = context.getExtremeMarketDisagreement(row);
    assert.equal(result.book, 'nv');
    assert.equal(result.peerCount, 3);
});

test('the candidate Hard Rock group cannot count its regional variants as independent peers', () => {
    const context = load({ DEVIG: 'hr', WEIGHT: '1' });
    const row = longshot({}, { bookOdds: { hr: '-153', hr_az: '2000', hr_oh: '2200', fd: '3000', dk: '1000' } });
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    row.bookOdds.b365 = '2000';
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'hr');
});

test('the comparison uses the row side, including explicit under quotes', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    const row = longshot({}, { under: true, bookOdds: { fd: '-10000/3000', dk: '-5000/2000', b365: '-3000/1000', nv: '125/-153' } });
    const result = context.getExtremeMarketDisagreement(row);
    assert.equal(result.book, 'nv');
    close(result.probability, implied(-153));
    close(result.medianProbability, implied(2000));
    assert.equal(context.getExtremeMarketDisagreement({ ...row, under: false }), null);
    assert.equal(context.getExtremeMarketDisagreement({ ...longshot(), under: true }), null);
});

test('missing under quotes are never inferred from their over side', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    const row = longshot({}, { under: true, bookOdds: { fd: '-10000/3000', dk: '-5000/2000', b365: '-3000/1000', nv: '125' } });
    assert.equal(context.getExtremeMarketDisagreement(row), null, 'Missing candidate under must not be complemented');
    row.bookOdds.nv = '125/200';
    row.bookOdds.b365 = '-3000';
    assert.equal(context.getExtremeMarketDisagreement(row), null, 'Missing peer under must not supply the third quote');
});

test('malformed and non-American quote tokens cannot flag a row', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    for (const price of [null, undefined, '', ' ', '-', 0, 99, -99, true, {}, [], 'NaN', 'Infinity', '-153foo', '-153 ($100)', '$-153']) {
        assert.equal(context.getExtremeMarketDisagreement(longshot({ nv: price })), null, String(price));
    }
    for (const price of ['-153', ' -153 ', -153]) {
        assert.equal(context.getExtremeMarketDisagreement(longshot({ nv: price })).book, 'nv', String(price));
    }
    for (const price of ['-', '', '1000oops', 99, null]) {
        assert.equal(context.getExtremeMarketDisagreement(longshot({ b365: price, nv: '200' })), null, `Invalid peer ${price}`);
    }
});

test('comparison is isolated to the exact row and does not pool different thresholds or props', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    const good = longshot({ nv: '2200/-5000' }, { handicap: 6.5 });
    const sparse = longshot({}, { bookOdds: { fd: '3000', dk: '2000', nv: '200' } });
    context.RES = { data: [longshot(), good, { ...good, prop: 'pts', handicap: 35.5, bookOdds: { b365: '2000' } }] };
    assert.equal(context.getExtremeMarketDisagreement(sparse), null);
    assert.equal(context.getExtremeMarketDisagreement(good), null);
    assert.equal(context.getExtremeMarketDisagreement(longshot()).book, 'nv');
});

test('missing price data remains visible under the default filter', () => {
    const context = load();
    for (const row of [{}, { bookOdds: undefined }, { bookOdds: null }, { bookOdds: {} }]) {
        assert.equal(context.getExtremeMarketDisagreement(row), null);
        assert.equal(context.passesFilterBuilder(row), true);
    }
});

test('Show extreme market disagreements reveals affected rows and combines with other filters', () => {
    const context = load();
    const row = longshot({}, { pos: 'SG', lineupStatus: 'confirmed' });
    for (const config of [{}, { marketDisagreements: { enabled: false } }]) {
        context.setConfig(config);
        assert.equal(context.passesFilterBuilder(row), false);
    }
    context.setConfig({ marketDisagreements: { enabled: true } });
    assert.equal(context.passesFilterBuilder(row), true);
    context.setConfig({ marketDisagreements: { enabled: true }, position: { enabled: true, value: 'PG' } });
    assert.equal(context.passesFilterBuilder(row), false);
    context.setConfig({ marketDisagreements: { enabled: true }, line: { enabled: true, min: '1000', max: '2000' } });
    assert.equal(context.passesFilterBuilder(row), false);
    context.setConfig({ marketDisagreements: { enabled: true }, position: { enabled: true, value: 'G' }, lineup: { enabled: true, value: 'confirmed' } });
    assert.equal(context.passesFilterBuilder(row), true);
    context.setConfig({});
    assert.equal(context.passesFilterBuilder(row), false, 'Resetting filters restores hidden-by-default behavior');
});

test('the pipeline counting bypass skips only market disagreements and still respects other filters', () => {
    const context = load();
    const row = longshot({}, { pos: 'SG' });
    assert.equal(context.passesFilterBuilder(row, { skipMarketDisagreements: true }), true);
    context.setConfig({ position: { enabled: true, value: 'PG' } });
    assert.equal(context.passesFilterBuilder(row, { skipMarketDisagreements: true }), false);
    context.setConfig({ position: { enabled: true, value: 'SG' } });
    assert.equal(context.passesFilterBuilder(row, { skipMarketDisagreements: true }), true);
    assert.equal(context.passesFilterBuilder(row), false);
});

test('screenshot alternate lines are hidden even with only one or two sportsbooks', () => {
    for (const [player, bookOdds, book] of [
        ['Tari Eason Novig', { fd: '4000', nv: '-104', px: '-25000' }, 'nv'],
        ['Tari Eason ProphetX', { fd: '4000', nv: '-104', px: '-25000' }, 'px'],
        ['Aaron Nesmith', { hr: '6000', px: '130' }, 'px'],
        ['Scottie Barnes', { fn: '2500', hr: '4000', px: '-25000' }, 'px'],
        ['Kevin Durant', { fd: '5000', dk: '2400', px: '-190' }, 'px'],
    ]) {
        const context = load({ DEVIG: book, WEIGHT: '1' });
        const row = longshot({}, { player, bookOdds, ev: 1908.4 });
        const before = JSON.stringify(row);
        const result = context.getExtremeMarketDisagreement(row);
        assert.equal(result.book, book, player);
        assert.ok(result.peerCount >= 1 && result.peerCount <= 2, player);
        assert.equal(context.passesFilterBuilder(row), false, player);
        context.setConfig({ marketDisagreements: { enabled: true } });
        assert.equal(context.passesFilterBuilder(row), true, 'The existing override reveals sparse disagreements');
        assert.equal(JSON.stringify(row), before, 'Prices and EV remain intact for inspection');
    }
});

test('Jarrett Allen +6000/+4500 versus ProphetX +300 is hidden by default on the same points line', () => {
    const row = longshot({}, { player: 'Jarrett Allen', prop: 'pts', handicap: 34.5, book: 'hr',
        line: 6000, ev: 590.2, bookOdds: { hr: '6000', bv: '4500', px: '300' } });
    const before = JSON.stringify(row);
    for (const options of [{}, { DEVIG: 'px', WEIGHT: '1' }]) {
        const context = load(options);
        const result = context.getExtremeMarketDisagreement(row);
        assert.ok(result, 'The 23-point prediction-market gap must not pass through the sparse rule');
        assert.equal(result.book, 'px');
        assert.equal(result.peerCount, 2);
        close(result.probability, .25);
        close(result.medianProbability, (implied(6000) + implied(4500)) / 2);
        assert.equal(context.passesFilterBuilder(row), false);
        context.setConfig({ marketDisagreements: { enabled: true } });
        assert.equal(context.passesFilterBuilder(row), true);
        context.DEVIG_EXCLUDED = ['px'];
        context.setConfig({});
        assert.equal(context.passesFilterBuilder(row), true, 'Excluding the reference removes its disagreement');
    }
    assert.equal(JSON.stringify(row), before);
});

test('the sparse rule requires both a tenfold ratio and a 20-point gap, only for prediction markets', () => {
    for (const book of ['nv', 'px', 'kal', 'poly']) {
        const context = load({ DEVIG: book, WEIGHT: '1' });
        for (const [sportsbook, prediction, hidden] of [
            ['1900', '-100', true], // Exactly 10x.
            ['1900', '101', false], // Below 10x despite a large absolute gap.
            ['9900', '300', true], // 25x with a 24-point gap.
            ['9900', '375', true], // Just over the 20-point gap.
            ['9900', '377', false], // Just below the gap, despite a >20x ratio.
            ['9900', '280', true],
            ['4000', '3000', false], // Ordinary longshot differences.
            ['4000', '6000', false], // A better exchange offer is not a short reference outlier.
            ['150', '-120', false],
        ]) {
            const row = longshot({}, { bookOdds: { fd: sportsbook, [book]: prediction } });
            assert.equal(!!context.getExtremeMarketDisagreement(row), hidden, `${book}: ${sportsbook} vs ${prediction}`);
        }
    }
    const context = load({ DEVIG: 'circa', WEIGHT: '1' });
    assert.equal(context.getExtremeMarketDisagreement(longshot({}, { bookOdds: { fd: '4000', circa: '-25000' } })), null,
        'Sportsbook disagreements still need three independent peers');
});

test('sparse comparisons respect references, exclusions, weights and explicit sides', () => {
    const context = load({ DEVIG: 'nv', WEIGHT: '1' });
    const row = longshot({}, { bookOdds: { fd: '4000', nv: '-104' } });
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'nv');
    context.DEVIG_EXCLUDED = ['nv'];
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    context.DEVIG_EXCLUDED = [];
    context.WEIGHT = '0';
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    context.WEIGHT = '1';
    context.DEVIG = 'fd';
    assert.equal(context.getExtremeMarketDisagreement(row), null);
    context.DEVIG = 'nv';
    assert.equal(context.getExtremeMarketDisagreement({ ...row, under: true }), null);
    const under = { ...row, under: true, bookOdds: { fd: '-10000/4000', nv: '3000/-104' } };
    assert.equal(context.getExtremeMarketDisagreement(under).book, 'nv');
    assert.equal(context.getExtremeMarketDisagreement({ ...under, under: false }), null);
    assert.equal(context.getExtremeMarketDisagreement({ ...under, bookOdds: { fd: '-10000', nv: '3000/-104' } }), null);
    context.VIG = '0';
    assert.equal(context.getExtremeMarketDisagreement(row).book, 'nv', 'Raw comparisons use the same guard');
});

test('the sparse rule uses the sportsbook median and cannot count exchange agreement as confirmation', () => {
    const context = load({ DEVIG: 'px', WEIGHT: '1' });
    const row = longshot({}, { bookOdds: { fd: '4000', dk: '-110', px: '-104', nv: '-104', kal: '-104' } });
    assert.equal(context.getExtremeMarketDisagreement(row), null, 'Conflicting sportsbook prices do not establish the extreme ratio');
    row.bookOdds.dk = '3500';
    assert.equal(context.getExtremeMarketDisagreement(row).peerCount, 2);
    delete row.bookOdds.fd;
    delete row.bookOdds.dk;
    assert.equal(context.getExtremeMarketDisagreement(row), null);
});


test('sparse NHL scorer screenshots with near-certain ProphetX asks are hidden', () => {
    for (const [player, bookOdds] of [
        ['Nicolas Deslauriers', {bv:'700', px:'-25000', nv:'441/-99900'}],
        ['Oliver Bonk', {hr:'800', bv:'800', px:'-25000', nv:'506/-9900'}],
    ]) {
        const row = longshot({}, {player, sport:'nhl', prop:'atgs', handicap:0.5,
            book:'bv', line:Number(bookOdds.bv), bookOdds});
        const before = JSON.stringify(row);
        const context = load({PAGE:'atgs', SPORT:'nhl'});
        assert.equal(context.getExtremeMarketDisagreement(row).book, 'px');
        assert.equal(context.passesFilterBuilder(row), false);
        context.setConfig({marketDisagreements:{enabled:true}});
        assert.equal(context.passesFilterBuilder(row), true);
        assert.equal(JSON.stringify(row), before);
        context.setConfig({});
        context.DEVIG_EXCLUDED = ['px'];
        assert.equal(context.getExtremeMarketDisagreement(row), null);
        context.DEVIG_EXCLUDED = [];
        context.DEVIG = 'px'; context.WEIGHT = '0';
        assert.equal(context.getExtremeMarketDisagreement(row), null);
        context.WEIGHT = '1';
        assert.equal(context.getExtremeMarketDisagreement({...row, under:true}), null);
    }
});

test('near-certain sparse rule keeps normal favorites and requires a real sportsbook peer', () => {
    for (const book of ['nv','px','kal','poly']) {
        const context = load({DEVIG:book,WEIGHT:'1'});
        for (const [peer, quote, hidden] of [
            ['700','-1900',true], ['700','-1899',false],
            ['200','-25000',false], ['300','-25000',true],
            ['-1000','-25000',false], ['700','600',false],
        ]) {
            const row = longshot({}, {bookOdds:{bv:peer,[book]:quote}});
            assert.equal(!!context.getExtremeMarketDisagreement(row),hidden,`${book}: ${peer} / ${quote}`);
        }
        assert.equal(context.getExtremeMarketDisagreement(longshot({}, {bookOdds:{[book]:'-25000'}})),null);
    }
    const context=load({DEVIG:'circa',WEIGHT:'1'});
    assert.equal(context.getExtremeMarketDisagreement(longshot({}, {bookOdds:{bv:'700',circa:'-25000'}})),null);
});
