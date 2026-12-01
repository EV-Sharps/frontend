const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const shared = fs.readFileSync(path.join(__dirname, '../shared.js'), 'utf8');
const cards = fs.readFileSync(path.join(__dirname, '../card.js'), 'utf8');
const context = vm.createContext({ PAGE: 'nfl' });
vm.runInContext(shared.slice(shared.indexOf('let FB_CONFIG = {};'), shared.indexOf('function getSavedFilterBuilders()')), context);
vm.runInContext(cards.slice(cards.indexOf('function cardHitRates('), cards.indexOf('function cardFairHitRate(')), context);

test('legacy football recent rates match the cards, including unders and TD thresholds', () => {
    for (const page of ['nfl', 'tds', 'tds2', 'ftd']) {
        context.PAGE = page;
        for (const prop of ['rec', '2+td', '3+td']) {
            for (const under of [false, true]) {
                const row = { prop, under, ouIdx: +under, handicap: 1, logs: [0, 1, 2, 3, 0, 1, 2, 3] };
                const rates = context.cardHitRates(row);
                for (const period of ['L5', 'L10', 'L20']) {
                    assert.equal(context.filterHitRate(row, period), rates[period].p, `${page} ${prop} ${under} ${period}`);
                }
            }
        }
    }
    context.PAGE = 'nfl';
    assert.equal(context.filterHitRate({ logs: [0, 1, 2], handicap: 1, under: true }, 'L10'), 33,
        'Pushes are not Under hits');
});

test('explicit football history takes priority, and empty samples stay missing', () => {
    context.PAGE = 'nfl';
    const row = { logs: [1, 1, 1, 1, 1], handicap: 0.5 };
    assert.equal(context.filterHitRate({ ...row, hitRates: { L5: { p: 0, t: 5 } } }, 'L5'), 0);
    assert.equal(context.filterHitRate({ ...row, hitRates: { L5: { p: 0, t: 0 } } }, 'L5'), null);
    assert.equal(context.filterHitRate({ logs: [], handicap: 0.5 }, 'L5'), null);
    assert.equal(context.filterHitRate({ ...row, handicap: '' }, 'L5'), null);
    assert.equal(context.filterHitRate({ ...row, hitRate: 40 }, 'szn'), 40);
    for (const page of ['nba', 'mlb', 'nhl', 'outliers']) {
        context.PAGE = page;
        assert.equal(context.filterHitRate(row, 'L5'), null, 'Do not infer another sport\'s history from recent logs');
    }
});

test('career and opponent rules use the line-specific, side-adjusted history displayed on new pages', () => {
    for (const page of ['nba', 'pts', 'threes', 'outliers']) {
        context.PAGE = page;
        assert.equal(context.filterHitRate({ hitRateCareer: 99 }, 'career'), null);
        assert.equal(context.filterHitRate({ hitRateCareer: 99, hitRates: { career: { p: 0, t: 0 } } }, 'career'), null);
        const row = { under: true, hitRateCareer: 99, hitRates: { career: { p: 80, t: 10 }, bvt: { p: 75, t: 4 } } };
        assert.equal(context.filterHitRate(row, 'career'), 80);
        assert.equal(context.filterHitRate(row, 'bvt'), 75);
        assert.equal(context.filterHitRate({ hitRates: { bvt: { w: 0, t: 4 } } }, 'bvt'), 0);
    }
});
