"""Offline collection, actual NHL writer, and free-feed depth integration."""
from copy import deepcopy
from datetime import timedelta, timezone
import unittest
from unittest.mock import Mock, patch

import novig
import novig_atgs_depth
import test_nhl_b365 as ev_tests
from test_atgs_depth import depth_entry
import test_novig_snapshot_depth as snapshot_tests


class NHLDepthCollectionTests(unittest.TestCase):
    def setUp(self):
        self.fixture = snapshot_tests.SnapshotDepthTests()
        self.now = self.fixture.now

    def market_and_book(self):
        market = self.fixture.market('PLAYER_GOALS')
        market['event']['league'] = 'NHL'
        return market, self.fixture.book(market)

    def snapshot(self, market, book, now=None):
        return novig.build_snapshot([market], {market['id']: book}, 'nhl',
                                    lambda event: ev_tests.GAME, str.lower, now or self.now)

    def test_each_book_batch_keeps_its_own_observation_time(self):
        ids = [f'market-{index}' for index in range(51)]
        pages = [[{'market': {'id': market_id}} for market_id in ids[:50]],
                 [{'market': {'id': ids[-1]}}]]
        session = Mock()
        session.get.side_effect = [Mock(json=Mock(return_value=page)) for page in pages]
        later = self.now + timedelta(seconds=40)
        with patch.object(novig, 'datetime') as clock:
            clock.now.side_effect = [self.now, later]
            books = novig.fetch_books(session, ids)
        self.assertEqual(set(books), set(ids))
        self.assertEqual({books[key]['_observed_at'] for key in ids[:50]}, {self.now.isoformat()})
        self.assertEqual(books[ids[-1]]['_observed_at'], later.isoformat())
        self.assertEqual(clock.now.call_args_list, [unittest.mock.call(timezone.utc)] * 2)
        self.assertEqual(session.get.call_count, 2)
        for index, request in enumerate(session.get.call_args_list):
            self.assertEqual(request.args, (novig.BOOK_URL,))
            self.assertEqual(request.kwargs['params']['marketIds'], ','.join(ids[:50] if index == 0 else ids[50:]))
            self.assertEqual(request.kwargs['params']['currency'], 'CASH')

    def test_nhl_over_under_labels_determine_odds_depth_ids_and_links(self):
        market, book = self.market_and_book()
        market['outcomes'][0]['description'] = 'Under 0.5'
        market['outcomes'][1]['description'] = 'Over 0.5'
        before = deepcopy((market, book))
        snapshot = self.snapshot(market, book)
        entry = snapshot['depth'][ev_tests.GAME]['atgs']['test player']['0.5']
        self.assertEqual(entry['outcome_ids'], ['second', 'first'])
        self.assertEqual([side[0]['odds'] for side in entry['sides']], ['-150', '122'])
        self.assertEqual(snapshot['data'][ev_tests.GAME]['atgs']['test player']['0.5'], '-150/122')
        self.assertEqual(snapshot['liquidity'][ev_tests.GAME]['atgs']['test player']['0.5'], [120, 90])
        self.assertEqual(snapshot['links'][ev_tests.GAME]['atgs']['test player']['0.5'],
                         'https://novig.com/events/second')
        self.assertEqual(entry['event_id'], market['event']['id'])
        self.assertEqual(entry['observed_at'], self.now.isoformat())
        self.assertEqual((market, book), before)

    def test_ambiguous_nhl_sides_are_rejected_instead_of_trusting_indices(self):
        for labels in [('Over 0.5', 'Over 0.5'), ('Yes', 'No'), ('Under 0.5', 'Unknown')]:
            with self.subTest(labels=labels):
                market, book = self.market_and_book()
                for outcome, label in zip(market['outcomes'], labels):
                    outcome['description'] = label
                with self.assertRaisesRegex(ValueError, 'over/under sides'):
                    self.snapshot(market, book)

    def test_known_nhl_catalog_aliases_match_existing_feed_players(self):
        for source, expected in [('Yurov Danila', 'danila yurov'), ('Maxim V Shabanov', 'maxim shabanov')]:
            with self.subTest(source=source):
                market, book = self.market_and_book()
                market['player']['full_name'] = source
                snapshot = self.snapshot(market, book)
                self.assertIn(expected, snapshot['depth'][ev_tests.GAME]['atgs'])
                self.assertIn(expected, snapshot['data'][ev_tests.GAME]['atgs'])

    def test_snapshot_completion_does_not_refresh_an_old_book(self):
        market, book = self.market_and_book()
        observed = self.now - timedelta(seconds=901)
        book['_observed_at'] = observed.isoformat()
        snapshot = self.snapshot(market, book)
        entry = snapshot['depth'][ev_tests.GAME]['atgs']['test player']['0.5']
        self.assertEqual(snapshot['updated'], self.now.isoformat())
        self.assertEqual(entry['observed_at'], observed.isoformat())
        game_times = {ev_tests.GAME: market['event']['scheduled_start']}
        self.assertEqual(novig_atgs_depth.build_depth_map(snapshot, game_times, now=self.now), {})
        book['_observed_at'] = (self.now - timedelta(seconds=900)).isoformat()
        fresh = novig_atgs_depth.build_depth_map(self.snapshot(market, book), game_times, now=self.now)
        self.assertEqual(fresh[ev_tests.GAME]['test player']['event_id'], 'event')
        self.assertEqual(fresh[ev_tests.GAME]['test player']['updated'], book['_observed_at'])


class NHLWriterDepthIntegrationTests(unittest.TestCase):
    def test_actual_writer_loads_depth_once_at_top_level_without_changing_book_quotes(self):
        harness = ev_tests.NHLBrowserFeedTests()
        depth = {ev_tests.GAME: {'test player': depth_entry('nv')}}
        before = deepcopy(depth)
        with patch.object(novig_atgs_depth, 'load_depth_map', return_value=depth) as load:
            payloads, output = harness.run_ev(ev_tests.browser_feed(ev_tests.NOW.isoformat()))
        load.assert_called_once_with({ev_tests.GAME: ev_tests.NOW + timedelta(hours=1)})
        self.assertEqual(output, '')
        self.assertEqual(payloads['atgs_depth']['data']['nv'], depth)
        self.assertEqual(len(payloads['atgs']['depthAvailable'][ev_tests.GAME]), 1)
        self.assertNotIn('novigDepth', payloads['atgs'])
        self.assertLess(harness.upload_order.index('atgs_depth'), harness.upload_order.index('atgs'))
        self.assertLess(harness.upload_order.index('atgs_depth_free'), harness.upload_order.index('atgs_free'))
        self.assertEqual(harness.saved_outputs['static/nhl/atgs.json'], payloads['atgs'])
        self.assertEqual(depth, before)
        self.assertTrue(all('novigDepth' not in row for feed in payloads.values() if isinstance(feed.get('data'), list) for row in feed['data']))
        for name in ('atgs2', 'fgs', 'nhl'):
            self.assertNotIn('novigDepth', payloads[name])
        with patch.object(novig_atgs_depth, 'load_depth_map', return_value={}):
            baseline, _ = harness.run_ev(ev_tests.browser_feed(ev_tests.NOW.isoformat()))
        self.assertEqual(payloads['atgs']['data'], baseline['atgs']['data'])
        self.assertEqual(payloads['atgs']['updated'], baseline['atgs']['updated'])
        self.assertEqual(harness.row(payloads, 'atgs')['bookOdds'], {'b365': '+250', 'dk': '+225'})

    def test_python_free_depth_is_restricted_to_visible_atgs_game_player_pairs_without_mutation(self):
        namespace = {}
        ev_tests.load_functions('shared.py', {'blurFree'}, namespace)
        rows = [{'game': ev_tests.GAME, 'player': f'player {index}', 'prop': 'atgs',
                 'bookOdds': {'nv': '200/-250'}} for index in range(42)]
        rows[0]['blurred'] = True
        rows[1]['prop'] = 'fgs'
        depth = {ev_tests.GAME: {row['player']: {'market_id': row['player']} for row in rows},
                 'other game': {'player 2': {'market_id': 'another-event'}}}
        source = {'data': rows, 'novigDepth': depth,
                  'comparisonOdds': deepcopy(depth), 'updated': {'nv': '2026-10-27T18:00:00Z'}}
        before = deepcopy(source)
        free = namespace['blurFree'](source)
        self.assertEqual(len(free['data']), 40)
        for field in ('novigDepth', 'comparisonOdds'):
            self.assertEqual(set(free[field]), {ev_tests.GAME})
            self.assertEqual(set(free[field][ev_tests.GAME]), {f'player {i}' for i in range(2, 6)})
        self.assertTrue(all(row.get('blurred') for row in free['data'][6:]))
        self.assertEqual(source, before)

    def test_python_free_feed_does_not_invent_a_depth_map_for_legacy_payloads(self):
        namespace = {}
        ev_tests.load_functions('shared.py', {'blurFree'}, namespace)
        self.assertEqual(namespace['blurFree']({'data': []}), {'data': []})


if __name__ == '__main__':
    unittest.main()
