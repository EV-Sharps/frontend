"""Saved Kalshi ATTD prices reach real writer outputs without network or live I/O."""
from contextlib import ExitStack
from copy import deepcopy
from datetime import timedelta
import unittest
from unittest.mock import patch

import test_tuddys_b365 as nfl
from kalshi_atgs_depth import build_depth_map
from kalshi_depth import buy_levels


PLAYER = 'test player'
START = nfl.NOW + timedelta(hours=1)
EVENT = 'KXNFLTD-26OCT04WASDAL'
MARKET = EVENT + '-TESTPLAYER-1'


def saved_depth(*, player=PLAYER, age=30, start=START):
    book = {'orderbook_fp': {
        'yes_dollars': [['.12', '100.5'], ['.10', '9999']],
        'no_dollars': [['.86', '200'], ['.80', '9999']],
    }}
    entry = {'market_id': MARKET, 'event_id': EVENT,
             'observed_at': (nfl.NOW - timedelta(seconds=age)).isoformat(),
             'outcome_ids': [MARKET + ':yes', MARKET + ':no'],
             'sides': [buy_levels(book, 'yes'), buy_levels(book, 'no')]}
    return {'sport': 'nfl', 'source': 'kalshi', 'updated': nfl.NOW.isoformat(),
            'times': {nfl.GAME: start.isoformat()},
            'depth': {nfl.GAME: {'attd': {player: {'0.5': entry}}}}}


def normalized_depth(**kwargs):
    return build_depth_map(saved_depth(**kwargs), {nfl.GAME: START}, now=nfl.NOW, sport='nfl')


def market_tree(books, *, prop='attd', line='0.5', player=PLAYER):
    return {nfl.GAME: {prop: {player: {line: books}}}}


class KalshiATTDFallbackWriterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        nfl.NFLBrowserFeedTests.setUpClass()

    def run_writer(self, depth=None, *, files=None, expected_times=None):
        depth = normalized_depth() if depth is None else depth
        original = deepcopy(depth)
        capture = {}
        with ExitStack() as stack:
            loader = stack.enter_context(patch('kalshi_atgs_depth.load_depth_map', return_value=depth))
            for module in ('novig_atgs_depth', 'prophetx_atgs_depth'):
                stack.enter_context(patch(module + '.load_depth_map', return_value={}))
            payloads, history = nfl.NFLBrowserFeedTests().run_writer(
                nfl.browser_feed(), extra_files=files, capture=capture)
        loader.assert_called_once_with(expected_times or {nfl.GAME: START}, sport='nfl')
        self.assertEqual(depth, original, 'Merging prices must not mutate saved depth')
        return payloads, history, capture

    def row(self, payloads, feed='attd', player=PLAYER):
        rows = [row for row in payloads[feed]['data'] if row['player'] == player and not row['under']]
        self.assertEqual(len(rows), 1)
        return rows[0]

    def test_missing_book_reaches_full_free_history_static_and_analysis_before_ev_selection(self):
        payloads, history, capture = self.run_writer()
        for feed in ('attd', 'attd_free'):
            row = self.row(payloads, feed)
            self.assertEqual(row['bookOdds'], {'b365': '+250', 'dk': '+225', 'kal': '614/-733'})
            self.assertEqual(row['liquidity']['kal'], [28, 88.44])
            self.assertEqual((row['book'], row['line']), ('kal', 614))
            self.assertEqual(payloads[feed]['updated']['kal'], (nfl.NOW - timedelta(seconds=30)).isoformat())
        self.assertEqual(history[nfl.GAME]['attd'][PLAYER]['0.5']['kal'], '614/-733')
        snapshot = capture['write_json_snapshot'].call_args.args[1]
        archived = capture['write_analysis_by_date'].call_args.args[1]
        self.assertEqual(capture['write_json_snapshot'].call_args.args[0], 'static/nfl/ev.json')
        self.assertEqual(capture['write_analysis_by_date'].call_args.args[0], 'nfl')
        for rows in (snapshot['data'].values(), (row for _, row in archived)):
            found = [row for row in rows if row['player'] == PLAYER and row['prop'] == 'attd']
            self.assertEqual(len(found), 1)
            self.assertEqual(found[0]['bookOdds']['kal'], '614/-733')
            self.assertEqual(found[0]['liquidity']['kal'], [28, 88.44])
        self.assertEqual(payloads['attd_depth']['data']['kal'][nfl.GAME][PLAYER], normalized_depth()[nfl.GAME][PLAYER])
        order = list(payloads)
        self.assertLess(order.index('attd_depth'), order.index('attd'))
        self.assertLess(order.index('attd_depth_free'), order.index('attd_free'))

    def test_fallback_promotes_single_book_player_before_two_book_screen(self):
        payloads, history, _ = self.run_writer(normalized_depth(player='browser candidate'))
        row = self.row(payloads, player='browser candidate')
        self.assertEqual(row['bookOdds'], {'dk': '+650', 'kal': '614/-733'})
        self.assertEqual((row['book'], row['line']), ('dk', 650))
        self.assertEqual(history[nfl.GAME]['attd']['browser candidate']['0.5']['kal'], '614/-733')

    def test_existing_prices_liquidity_and_source_timestamp_are_preserved(self):
        api = {'updated': {'kal': nfl.API_UPDATED, 'dk': nfl.API_UPDATED},
               'data': market_tree({'kal': '+900/-1200', 'dk': '+225'})}
        amounts = market_tree({'kal': [7, 11], 'dk': [4, 5]})
        links = market_tree({'kal': 'existing-kalshi-link', 'dk': 'existing-dk-link'})
        payloads, history, _ = self.run_writer(files={
            'static/nfl/odds.json': api,
            'static/nfl/liquidity.json.gz': amounts,
            'static/nfl/links.json.gz': links,
        })
        row = self.row(payloads)
        self.assertEqual(row['bookOdds']['kal'], '+900/-1200')
        self.assertEqual(row['liquidity']['kal'], [7, 11])
        self.assertEqual(row['liquidity']['dk'], [4, 5])
        self.assertEqual(row['links']['kal'], 'existing-kalshi-link')
        self.assertEqual(payloads['attd']['updated']['kal'], nfl.API_UPDATED)
        self.assertEqual(history[nfl.GAME]['attd'][PLAYER]['0.5']['kal'], '+900/-1200')

    def test_missing_liquidity_uses_only_the_matching_executable_price(self):
        for price, existing, expected in (
                ('614/-733', {}, [28, 88.44]),
                ('+614/-733', {'kal': [7, 0]}, [7, 88.44]),
                ('+900/-1200', {}, None)):
            with self.subTest(price=price, existing=existing):
                payloads, _, _ = self.run_writer(files={
                    'static/nfl/odds.json': {'updated': {'kal': nfl.API_UPDATED},
                                             'data': market_tree({'kal': price, 'dk': '+225'})},
                    'static/nfl/liquidity.json.gz': market_tree(existing),
                })
                row = self.row(payloads)
                self.assertEqual(row['bookOdds']['kal'], price)
                self.assertEqual(row['liquidity'].get('kal'), expected)

    def test_empty_and_partial_quotes_fill_only_the_missing_side(self):
        for price, expected in ((None, '614/-733'), ('', '614/-733'), ('/', '614/-733'),
                                ('+500', '+500/-733'), ('/-700', '614/-700')):
            with self.subTest(price=price):
                payloads, history, _ = self.run_writer(files={
                    'static/nfl/odds.json': {'updated': {'dk': nfl.API_UPDATED},
                                             'data': market_tree({'kal': price, 'dk': '+225'})},
                })
                self.assertEqual(self.row(payloads)['bookOdds']['kal'], expected)
                self.assertEqual(history[nfl.GAME]['attd'][PLAYER]['0.5']['kal'], expected)

    def test_washington_api_alias_shares_fallback_and_depth_with_scheduled_game(self):
        alias = 'wsh @ dal'
        api = {alias: {'attd': {PLAYER: {'0.5': {'dk': '+225'}}}}}
        payloads, history, _ = self.run_writer(files={
            'static/b365/nfl_odds.json': {},
            'static/nfl/odds.json': {'updated': {'dk': nfl.API_UPDATED}, 'data': api},
        }, expected_times={nfl.GAME: START, alias: START})
        self.assertEqual(set(history), {alias})
        for feed in ('attd', 'attd_free'):
            row = self.row(payloads, feed)
            self.assertEqual(row['game'], alias)
            self.assertEqual(row['bookOdds']['kal'], '614/-733')
            self.assertEqual(row['liquidity']['kal'], [28, 88.44])
            self.assertEqual(set(payloads[feed]['depthAvailable']), {alias})
            self.assertEqual(set(payloads[feed]['depthAvailable'][alias][PLAYER]), {'kal'})
            self.assertEqual(payloads[feed]['times'][alias], START.isoformat())
        for feed in ('attd_depth', 'attd_depth_free'):
            self.assertEqual(set(payloads[feed]['data']['kal']), {alias})
            self.assertEqual(payloads[feed]['data']['kal'][alias][PLAYER], normalized_depth()[nfl.GAME][PLAYER])
            self.assertEqual(payloads[feed]['times'][alias], START.isoformat())

    def test_malformed_over_preserves_valid_api_under_with_or_without_depth(self):
        for price in ('bad/-200', '0/-200'):
            for available in (False, True):
                with self.subTest(price=price, depth=available):
                    payloads, history, _ = self.run_writer(normalized_depth() if available else {}, files={
                        'static/nfl/odds.json': {'updated': {'kal': nfl.API_UPDATED, 'dk': nfl.API_UPDATED},
                                                 'data': market_tree({'kal': price, 'dk': '+225'})},
                    })
                    expected = '614/-200' if available else '/-200'
                    row = self.row(payloads)
                    self.assertEqual(row['bookOdds']['kal'], expected)
                    self.assertEqual(history[nfl.GAME]['attd'][PLAYER]['0.5']['kal'], expected)
                    self.assertEqual((row['book'], row['line']), ('kal', 614) if available else ('b365', 250))
                    self.assertEqual(row['liquidity'].get('kal'), [28, 0] if available else None)

    def test_stale_future_wrong_day_and_started_depth_never_supplies_prices(self):
        for kwargs in ({'age': 901}, {'age': -1}, {'start': START + timedelta(days=1)}, {'start': nfl.NOW}):
            with self.subTest(kwargs=kwargs):
                depth = normalized_depth(**kwargs)
                self.assertEqual(depth, {})
                payloads, history, _ = self.run_writer(depth)
                self.assertNotIn('kal', self.row(payloads)['bookOdds'])
                self.assertNotIn('kal', history[nfl.GAME]['attd'][PLAYER]['0.5'])
                self.assertNotIn('kal', payloads['attd']['updated'])
                self.assertEqual(payloads['attd_depth']['data']['kal'], {})

    def test_other_markets_and_touchdown_thresholds_are_not_filled(self):
        api = market_tree({'dk': '+225'})
        api[nfl.GAME]['attd'][PLAYER]['1.5'] = {'dk': '+1400', 'fd': '+1500'}
        for prop, line in (('ftd', '0.5'), ('2+td', '0.5'), ('rec_yd', '49.5')):
            api[nfl.GAME][prop] = {PLAYER: {line: {'dk': '+225', 'fd': '+200'}}}
        payloads, history, _ = self.run_writer(files={
            'static/nfl/odds.json': {'updated': {'dk': nfl.API_UPDATED}, 'data': api},
        })
        self.assertIn('kal', history[nfl.GAME]['attd'][PLAYER]['0.5'])
        self.assertNotIn('kal', history[nfl.GAME]['attd'][PLAYER]['1.5'])
        for prop in ('ftd', '2+td', 'rec_yd'):
            self.assertTrue(all('kal' not in books for books in history[nfl.GAME][prop][PLAYER].values()))
        for feed in ('ftd', 'ftd_free', '2+td', 'nfl', 'nfl_free'):
            self.assertTrue(all('kal' not in row['bookOdds'] for row in payloads[feed]['data']))


if __name__ == '__main__':
    unittest.main()
