"""Offline fallback checks for executable prices, exact market identity and USD."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import unittest

from kalshi_attd import align_depth_games, merge_depth_quotes, quote_sides
from kalshi_atgs_depth import build_depth_map
from kalshi_depth import buy_levels


NOW = datetime(2026, 11, 16, 17, tzinfo=timezone.utc)
START = NOW + timedelta(hours=2)
GAME, PLAYER = 'was @ dal', 'test player'
EVENT = 'KXNFLTD-26NOV16WASDAL'
MARKET = EVENT + '-TESTPLAYER1-1'


def depth_map():
    book = {'orderbook_fp': {'yes_dollars': [['.12', '100.5'], ['.10', '10000']],
                             'no_dollars': [['.86', '200'], ['.80', '10000']]}}
    raw = {'sport': 'nfl', 'source': 'kalshi', 'times': {GAME: START.isoformat()},
           'depth': {GAME: {'attd': {PLAYER: {'0.5': {
               'market_id': MARKET, 'event_id': EVENT,
               'outcome_ids': [MARKET + ':yes', MARKET + ':no'],
               'observed_at': (NOW - timedelta(seconds=30)).isoformat(),
               'sides': [buy_levels(book, 'yes'), buy_levels(book, 'no')],
           }}}}}}
    return build_depth_map(raw, {GAME: START}, now=NOW, sport='nfl')


def tree(value, game=GAME):
    return {game: {'attd': {PLAYER: {'0.5': value}}}}


class KalshiATTDTests(unittest.TestCase):
    def merge(self, *, prices=None, amounts=None, source=None, updated=None, game=GAME, times=None):
        data = tree({'dk': '225', **(prices or {})}, game)
        liquidity = tree({'dk': [20, 30], **(amounts or {})}, game)
        links = tree({'dk': 'existing'}, game)
        stamps = {'dk': NOW.isoformat(), **(updated or {})}
        times = {GAME: START} if times is None else times
        source = depth_map() if source is None else source
        original = deepcopy(source)
        changed = merge_depth_quotes(data, stamps, links, liquidity, source, times, now=NOW)
        self.assertEqual(source, original)
        return changed, data, stamps, links, liquidity, times

    def test_prices_and_stake_are_opposite_best_bids_not_last_trade_or_total_depth(self):
        source = depth_map()
        for side in source[GAME][PLAYER]['sides']:
            for order in side['orders']:
                order.update(odds='1', stake_usd='99999', opposite_odds='2', opposite_stake_usd='99999')
        changed, data, stamps, links, liquidity, _ = self.merge(source=source)
        self.assertTrue(changed)
        self.assertEqual(data[GAME]['attd'][PLAYER]['0.5'], {'dk': '225', 'kal': '614/-733'})
        self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5'], {'dk': [20, 30], 'kal': [28, 88.44]})
        self.assertEqual(stamps['kal'], (NOW - timedelta(seconds=30)).isoformat())
        self.assertEqual(links[GAME]['attd'][PLAYER]['0.5']['kal'],
                         'https://kalshi.com/markets_by_ticker/' + MARKET.lower())

    def test_complete_prices_and_positive_liquidity_are_unchanged(self):
        stamp = (NOW - timedelta(minutes=2)).isoformat()
        changed, data, stamps, links, liquidity, _ = self.merge(
            prices={'kal': '+500/-600'}, amounts={'kal': [123, 456]}, updated={'kal': stamp})
        self.assertFalse(changed)
        self.assertEqual(data[GAME]['attd'][PLAYER]['0.5']['kal'], '+500/-600')
        self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5']['kal'], [123, 456])
        self.assertEqual(stamps['kal'], stamp)
        self.assertNotIn('kal', links[GAME]['attd'][PLAYER]['0.5'])

    def test_liquidity_only_fills_matching_prices_and_keeps_the_other_amount(self):
        _, data, _, _, liquidity, _ = self.merge(prices={'kal': '+614/-733'}, amounts={'kal': [99, 0]})
        self.assertEqual(data[GAME]['attd'][PLAYER]['0.5']['kal'], '+614/-733')
        self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5']['kal'], [99, 88.44])
        changed, _, _, _, liquidity, _ = self.merge(prices={'kal': '500/-600'}, amounts={'kal': [0, 0]})
        self.assertFalse(changed)
        self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5']['kal'], [0, 0])

    def test_missing_sides_fill_independently_without_changing_api_side(self):
        for original, expected, amounts in (
                ('+500', '+500/-733', [0, 88.44]),
                ('/-900', '614/-900', [28, 0]),
                ('', '614/-733', [28, 88.44]),
                (None, '614/-733', [28, 88.44])):
            with self.subTest(original=original):
                _, data, _, _, liquidity, _ = self.merge(prices={'kal': original})
                self.assertEqual(data[GAME]['attd'][PLAYER]['0.5']['kal'], expected)
                self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5']['kal'], amounts)

    def test_one_sided_books_do_not_invent_other_prices_or_retain_orphan_liquidity(self):
        for empty, expected, amounts in (('over', '614', [28, 0]), ('under', '/-733', [0, 88.44])):
            with self.subTest(empty=empty):
                source = depth_map()
                for side in source[GAME][PLAYER]['sides']:
                    if side['side'] == empty:
                        side['orders'] = []
                _, data, _, _, liquidity, _ = self.merge(source=source, amounts={'kal': [999, None]})
                self.assertEqual(data[GAME]['attd'][PLAYER]['0.5']['kal'], expected)
                self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5']['kal'], amounts)

    def test_zero_contract_levels_are_skipped_and_duplicate_prices_are_rejected(self):
        source = depth_map()
        order = source[GAME][PLAYER]['sides'][1]['orders'][0]
        order['contracts'] = '0'
        _, data, _, _, liquidity, _ = self.merge(source=source)
        self.assertEqual(data[GAME]['attd'][PLAYER]['0.5']['kal'], '400/-733')
        self.assertEqual(liquidity[GAME]['attd'][PLAYER]['0.5']['kal'], [2000, 88.44])
        source[GAME][PLAYER]['sides'][1]['orders'].append(deepcopy(order))
        self.assertFalse(self.merge(source=source)[0])

    def test_invalid_market_identity_and_order_numbers_do_not_supply_quotes(self):
        mutations = [
            lambda e: e.update(event_id='KXNHLGOAL-26NOV16WASDAL'),
            lambda e: e.update(market_id=MARKET[:-1] + '2'),
            lambda e: e.update(event_id='KXNFLTD-26NOV15WASDAL'),
            lambda e: e['sides'][0].update(outcome_id=MARKET + ':no'),
            lambda e: e['sides'][1]['orders'][0].update(probability='1'),
            lambda e: e['sides'][1]['orders'][0].update(contracts='-1'),
            lambda e: e['sides'][1]['orders'][0].update(contracts='NaN'),
        ]
        for mutate in mutations:
            source = depth_map()
            mutate(source[GAME][PLAYER])
            self.assertFalse(self.merge(source=source)[0])

    def test_market_observation_and_expiry_must_be_fresh(self):
        for age, accepted in ((0, True), (600, True), (900, True), (901, False), (-1, False)):
            with self.subTest(age=age):
                source = depth_map()
                observed = NOW - timedelta(seconds=age)
                source[GAME][PLAYER].update(updated=observed.isoformat(),
                                           expires_at=(observed + timedelta(seconds=900)).isoformat())
                self.assertEqual(self.merge(source=source)[0], accepted)
        for times in ({}, {'dal @ was': START}, {GAME: START + timedelta(days=7)}, {GAME: NOW}):
            self.assertFalse(self.merge(times=times)[0])

    def test_alias_alignment_is_shared_with_panel_and_does_not_mutate_source(self):
        source = depth_map()
        before = deepcopy(source)
        alias = 'wsh @ dal'
        aligned = align_depth_games(source, tree({}, alias))
        self.assertEqual(set(aligned), {alias})
        self.assertEqual(source, before)
        changed, data, _, _, _, times = self.merge(source=aligned, game=alias)
        self.assertTrue(changed)
        self.assertEqual(set(data), {alias})
        self.assertEqual(times[alias], START)
        self.assertEqual(align_depth_games(source, {GAME: {}, alias: {}}), {})
        duplicate = {GAME: source[GAME], alias: source[GAME]}
        self.assertEqual(align_depth_games(duplicate, {}), {})

    def test_timestamp_does_not_freshen_retained_api_prices_and_merge_is_idempotent(self):
        stamp = '2026-11-16T15:00:00Z'
        _, data, updated, links, liquidity, times = self.merge(prices={'kal': '+500'}, updated={'kal': stamp})
        self.assertEqual(updated['kal'], stamp)
        before = deepcopy((data, updated, links, liquidity, times))
        self.assertFalse(merge_depth_quotes(data, updated, links, liquidity, depth_map(), times, now=NOW))
        self.assertEqual((data, updated, links, liquidity, times), before)

    def test_fallback_is_accepted_by_real_history_with_numeric_liquidity(self):
        from attd_history import snapshot_entries
        _, data, updated, _, liquidity, times = self.merge()
        entries = snapshot_entries(data, times, updated, now=NOW, liquidity=liquidity)
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['kal'], 614)
        self.assertEqual(entries[0]['kal_under'], -733)
        self.assertEqual(entries[0]['liquidity']['kal'], [28, 88.44])
        self.assertEqual(entries[0]['updated']['kal'], (NOW - timedelta(seconds=30)).isoformat())

    def test_empty_api_book_does_not_keep_an_old_timestamp_on_fresh_depth_quotes(self):
        _, _, updated, _, _, _ = self.merge(updated={'kal': '2026-11-01T15:00:00Z'})
        self.assertEqual(updated['kal'], (NOW - timedelta(seconds=30)).isoformat())

    def test_quote_parser_rejects_malformed_and_preserves_usable_side_text(self):
        for value, expected in ((None, ['', '']), ('/', ['', '']), ('0/-200', ['', '-200']),
                                ('bad/-200', ['', '-200']), ('+250/bad', ['+250', '']),
                                ('100/200/300', ['', '']), (100, ['', ''])):
            self.assertEqual(quote_sides(value), expected)


if __name__ == '__main__':
    unittest.main()
