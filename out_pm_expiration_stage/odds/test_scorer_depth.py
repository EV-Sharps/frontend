"""Scorer books stay side/date matched, compact, and access filtered across sports."""
import ast
from contextlib import ExitStack
from copy import deepcopy
from datetime import timedelta
from pathlib import Path
import unittest
from unittest.mock import patch

import novig
import novig_atgs_depth
from atgs_depth import EASTERN
from scorer_depth import prepare_depth_payload
from test_novig_atgs_depth import NOW, START, GAME, PLAYER, fixture
from test_novig_snapshot_depth import SnapshotDepthTests
from test_atgs_depth import depth_entry


def blur_free():
    path = Path(__file__).with_name('shared.py')
    tree = ast.parse(path.read_text(encoding='utf-8'))
    nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'blurFree']
    namespace = {}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), 'exec'), namespace)
    return namespace['blurFree']


def snapshot(sport):
    value = fixture()
    value['sport'] = sport
    value['depth'][GAME][{'mlb': 'hr', 'nfl': 'attd'}[sport]] = value['depth'][GAME].pop('atgs')
    return value


class NovigScorerDepthTests(unittest.TestCase):
    def test_each_sport_only_accepts_its_own_half_line(self):
        for sport, prop in [('mlb', 'hr'), ('nfl', 'attd')]:
            with self.subTest(sport=sport):
                source = snapshot(sport)
                original = deepcopy(source)
                result = novig_atgs_depth.build_depth_map(source, {GAME: START}, now=NOW, sport=sport)
                self.assertEqual(result[GAME][PLAYER]['sides'][0]['orders'][0]['stake_usd'], '80.00000')
                self.assertEqual(source, original)
                self.assertEqual(novig_atgs_depth.build_depth_map(source, {GAME: START}, now=NOW), {})
                source['depth'][GAME][prop][PLAYER]['1.5'] = source['depth'][GAME][prop][PLAYER].pop('0.5')
                self.assertEqual(novig_atgs_depth.build_depth_map(source, {GAME: START}, now=NOW, sport=sport), {})

    def test_mlb_game_two_joins_by_start_and_rejects_ambiguous_or_other_day(self):
        source = snapshot('mlb')
        game2 = GAME.replace(' @ ', '-gm2 @ ') + '-gm2'
        times = {GAME: START - timedelta(hours=4), game2: START}
        result = novig_atgs_depth.build_depth_map(source, times, now=NOW, sport='mlb')
        self.assertEqual(set(result), {game2})
        times[GAME] = START - timedelta(minutes=10)
        self.assertEqual(novig_atgs_depth.build_depth_map(source, times, now=NOW, sport='mlb'), {})
        self.assertEqual(novig_atgs_depth.build_depth_map(source, {GAME: START + timedelta(days=1)}, now=NOW, sport='mlb'), {})

    def test_nfl_washington_alias_and_freshness(self):
        source = snapshot('nfl')
        source['depth']['wsh @ dal'] = source['depth'].pop(GAME)
        source['times']['wsh @ dal'] = source['times'].pop(GAME)
        result = novig_atgs_depth.build_depth_map(source, {'was @ dal': START}, now=NOW, sport='nfl')
        self.assertEqual(set(result), {'was @ dal'})
        result = novig_atgs_depth.build_depth_map(source, {'was @ dal': START}, now=NOW + timedelta(minutes=16), sport='nfl')
        self.assertEqual(result, {})

    def test_touchdown_collection_uses_semantic_sides_when_indices_are_reversed(self):
        harness = SnapshotDepthTests()
        market = harness.market()
        market['outcomes'][0]['description'] = 'Under 0.5'
        market['outcomes'][1]['description'] = 'Over 0.5'
        source = harness.snapshot(market)
        entry = source['depth'][harness.game]['attd']['test player']['0.5']
        self.assertEqual(entry['outcome_ids'], ['second', 'first'])
        self.assertEqual(source['data'][harness.game]['attd']['test player']['0.5'], '-150/122')
        market['outcomes'][1]['description'] = 'Under 0.5'
        with self.assertRaisesRegex(ValueError, 'over/under sides'):
            harness.snapshot(market)


class ScorerPublicationTests(unittest.TestCase):
    def test_full_free_split_filters_other_markets_and_never_changes_odds(self):
        for sport, prop in [('mlb', 'hr'), ('nfl', 'attd')]:
            with self.subTest(sport=sport):
                entries = {f'player {i}': depth_entry(starts_at=START.isoformat(), updated=NOW.isoformat(),
                           expires_at=(NOW + timedelta(minutes=5)).isoformat()) for i in range(12)}
                rows = [dict(game=GAME, player=name, prop=prop, handicap='0.5',
                             dt=START.astimezone(EASTERN).date().isoformat(), bookOdds={'fd': '800/-1000'}) for name in entries]
                rows[0]['blurred'] = True
                rows[1]['handicap'] = '1.5'
                rows[2]['prop'] = 'ftd' if sport == 'nfl' else 'h'
                source = dict(data=rows, times={GAME: START.isoformat()}, updated={'fd': NOW.isoformat()})
                original = deepcopy(source)
                with ExitStack() as stack:
                    loaders = [stack.enter_context(patch(module + '.load_depth_map', return_value={GAME: entries}))
                               for module in ('novig_atgs_depth', 'kalshi_atgs_depth', 'prophetx_atgs_depth')]
                    full, free, details, free_details = prepare_depth_payload(source, {GAME: START}, sport, blur_free())
                self.assertEqual(source, original)
                self.assertEqual(full['data'], source['data'])
                for loader in loaders:
                    loader.assert_called_once_with({GAME: START}, sport=sport)
                self.assertEqual(set(full['depthAvailable'][GAME]), {f'player {i}' for i in range(3, 12)})
                self.assertEqual(set(free['depthAvailable'][GAME]), {'player 3', 'player 4', 'player 5'})
                for book in ('nv', 'kal', 'px'):
                    self.assertEqual(set(details['data'][book][GAME]), set(full['depthAvailable'][GAME]))
                    self.assertEqual(set(free_details['data'][book][GAME]), set(free['depthAvailable'][GAME]))
                self.assertNotIn('orders', str(full['depthAvailable']))
                self.assertNotIn('novigDepth', full)
                self.assertEqual(blur_free()(full)['depthAvailable'], free['depthAvailable'])

    def test_nfl_actual_writer_publishes_details_before_prices(self):
        import test_tuddys_b365 as nfl
        nfl.NFLBrowserFeedTests.setUpClass()
        harness = nfl.NFLBrowserFeedTests()
        starts = nfl.NOW + timedelta(hours=1)
        entry = depth_entry(updated=nfl.NOW.isoformat(), expires_at=(nfl.NOW + timedelta(minutes=5)).isoformat(), starts_at=starts.isoformat())
        with ExitStack() as stack:
            loaders = [stack.enter_context(patch(module + '.load_depth_map', return_value={nfl.GAME: {'test player': entry}}))
                       for module in ('novig_atgs_depth', 'kalshi_atgs_depth', 'prophetx_atgs_depth')]
            payloads, _ = harness.run_writer(nfl.browser_feed())
        self.assertEqual(payloads['attd_depth']['data']['kal'][nfl.GAME]['test player'], entry)
        order = list(payloads)
        self.assertLess(order.index('attd_depth_free'), order.index('attd'))
        self.assertEqual(set(payloads['attd']['depthAvailable'][nfl.GAME]['test player']), {'nv', 'kal', 'px'})
        self.assertNotIn('depthAvailable', payloads['ftd'])
        self.assertNotIn('depthAvailable', payloads['nfl'])
        for loader in loaders:
            loader.assert_called_once_with({nfl.GAME: starts}, sport='nfl')

    def test_mlb_actual_writer_publishes_details_before_prices_and_saves_compact_file(self):
        import test_mlb_future_props as mlb
        harness = mlb.MlbFuturePropsTests()
        start = mlb.NOW + timedelta(hours=5)
        game = 'bos @ nyy'
        entry = depth_entry(updated=mlb.NOW.isoformat(), expires_at=(mlb.NOW + timedelta(minutes=5)).isoformat(), starts_at=start.isoformat())
        with ExitStack() as stack:
            loaders = [stack.enter_context(patch(module + '.load_depth_map', return_value={game: {'test batter': entry}}))
                       for module in ('novig_atgs_depth', 'kalshi_atgs_depth', 'prophetx_atgs_depth')]
            payloads, namespace = harness.run_ev({game: mlb.markets('test batter', 'hr', 'h')},
                [mlb.event('Boston Red Sox', 'New York Yankees', start.strftime('%Y-%m-%dT%H:%M:%SZ'))])
        self.assertEqual(payloads['homers_depth']['data']['nv'][game]['test batter'], entry)
        order = [call.args[0] for call in namespace['uploadFile'].call_args_list]
        self.assertLess(order.index('homers_depth_free'), order.index('dingers'))
        self.assertEqual(set(payloads['dingers']['depthAvailable'][game]['test batter']), {'nv', 'kal', 'px'})
        self.assertNotIn('depthAvailable', payloads['dingers2'])
        self.assertNotIn('depthAvailable', payloads['mlb'])


if __name__ == '__main__':
    unittest.main()
