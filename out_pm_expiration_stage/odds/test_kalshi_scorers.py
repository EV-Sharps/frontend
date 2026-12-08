"""MLB/NFL scorer depth uses the correct sport, fixture and opposing contract units."""
from contextlib import redirect_stdout
from datetime import date, datetime, timedelta, timezone
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import kalshi_atgs
from kalshi_atgs_depth import build_depth_map, load_depth_map
from kalshi_atgs_refresh import KalshiDepthRefresh
from kalshi_orderbook import decorate_market, event_date, find_markets


NOW = datetime(2026, 10, 28, 16, tzinfo=timezone.utc)
MLB_START = datetime(2026, 10, 29, 0, tzinfo=timezone.utc)
NFL_START = datetime(2026, 10, 30, 0, 15, tzinfo=timezone.utc)


def fixture(sport='mlb', event_id=None, title=None, start=None):
    if sport == 'mlb':
        event_id = event_id or 'KXMLBHR-26OCT282000MILTB'
        title = title or 'Brice Turang: 1+ home runs?'
        away, home, subtitle, start = 'Milwaukee Brewers', 'Tampa Bay Rays', 'MIL vs TB (Oct 28)', start or MLB_START
    else:
        event_id = event_id or 'KXNFLTD-26OCT29CARGB'
        title = title or 'Josh Jacobs: 1+ touchdowns'
        away, home, subtitle, start = 'Carolina Panthers', 'Green Bay Packers', 'CAR vs GB (Oct 29)', start or NFL_START
    market = dict(ticker=event_id + '-PLAYER1-1', event_ticker=event_id, title=title,
                  floor_strike=.5, strike_type='greater', market_type='binary', status='active')
    event = dict(event_ticker=event_id, sub_title=subtitle, markets=[market])
    schedule = [dict(sport_key=kalshi_atgs.SPORT_KEYS[sport], away_team=away, home_team=home,
                     commence_time=start.isoformat())]
    api = Mock()
    api.events.side_effect = lambda series: [event] if series == event_id.split('-')[0] else []
    api.book.return_value = {'orderbook_fp': {'yes_dollars': [['.12', '100.5']],
                                             'no_dollars': [['.86', '200']]}}
    return api, event, schedule


class ScorerCollectorTests(unittest.TestCase):
    def test_live_mlb_and_nfl_shapes_collect_only_one_plus_and_keep_opposing_units(self):
        for sport, prop, game, player, start in (
                ('mlb', 'hr', 'mil @ tb', 'brice turang', MLB_START),
                ('nfl', 'attd', 'car @ gb', 'josh jacobs', NFL_START)):
            with self.subTest(sport=sport):
                api, event, schedule = fixture(sport)
                alternate = dict(event['markets'][0], ticker=event['event_ticker'] + '-PLAYER1-2', floor_strike=1.5)
                event['markets'].append(alternate)
                result = kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport=sport)
                self.assertEqual(result['sport'], sport)
                entry = result['depth'][game][prop][player]['0.5']
                api.book.assert_called_once_with(entry['market_id'], depth=0)
                feed = build_depth_map(result, {game: start}, now=NOW, sport=sport)[game][player]
                self.assertEqual(feed['sides'][0]['orders'][0]['stake_usd'], '12.06')
                self.assertEqual(feed['sides'][0]['orders'][0]['opposite_stake_usd'], '88.44')
                self.assertEqual(feed['sides'][1]['orders'][0]['stake_usd'], '172')
                self.assertEqual(build_depth_map(result, {game: start}, now=NOW), {})
                self.assertEqual(build_depth_map(result, {game: start}, now=NOW + timedelta(seconds=901), sport=sport), {})
                self.assertEqual(build_depth_map(result, {game: start}, now=start, sport=sport), {})

    def test_nfl_covers_upcoming_week_on_a_day_without_games(self):
        api, event, schedule = fixture('nfl')
        self.assertTrue(kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='nfl')['depth'])
        schedule[0]['commence_time'] = '2026-11-04T23:00:00Z'
        api.reset_mock()
        self.assertEqual(kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='nfl')['depth'], {})
        api.events.assert_not_called()

    def test_nfl_explicit_cutoff_is_inclusive_eastern_and_keeps_earlier_games(self):
        cases = [
            ('KXNFLTD-26OCT29CARGB', NFL_START, True),
            # DST has ended: the last second of Nov 2 ET is Nov 3 04:59:59 UTC.
            ('KXNFLTD-26NOV02CARGB', datetime(2026, 11, 3, 4, 59, 59, tzinfo=timezone.utc), True),
            ('KXNFLTD-26NOV03CARGB', datetime(2026, 11, 3, 5, tzinfo=timezone.utc), False),
            ('KXNFLTD-26OCT28CARGB', NOW - timedelta(seconds=1), False),
        ]
        for event_id, start, included in cases:
            with self.subTest(start=start):
                api, _, schedule = fixture('nfl', event_id=event_id, start=start)
                result = kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW,
                                                   sport='nfl', end_date='2026-11-02')
                self.assertEqual(result['date'], '2026-10-28')
                self.assertEqual(result['end_date'], '2026-11-02')
                self.assertEqual(bool(result['depth']), included)
                self.assertEqual(api.book.call_count, int(included))
                if not included:
                    api.events.assert_not_called()

    def test_expired_cutoff_is_empty_and_explicit_range_can_exceed_default_week(self):
        api, _, schedule = fixture('nfl')
        expired = kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW,
                                            sport='nfl', end_date='2026-10-27')
        self.assertEqual(expired['depth'], {})
        api.events.assert_not_called()
        api, _, schedule = fixture('nfl', event_id='KXNFLTD-26NOV06CARGB',
                                   start=datetime(2026, 11, 7, 1, tzinfo=timezone.utc))
        self.assertEqual(kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='nfl')['depth'], {})
        result = kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW,
                                           sport='nfl', end_date='2026-11-06')
        self.assertTrue(result['depth'])
        self.assertTrue(build_depth_map(result, result['times'], now=NOW, sport='nfl'))

    def test_collect_threads_cutoff_to_fetch_and_logs_actual_inclusive_window(self):
        empty = {'depth': {}, 'date': '2026-10-28'}
        for cutoff, expected_end in ((None, '2026-11-03'), ('2026-11-02', '2026-11-02')):
            with self.subTest(cutoff=cutoff), TemporaryDirectory() as temp, \
                    patch.object(kalshi_atgs, 'fetch_snapshot', return_value=empty) as fetch, \
                    redirect_stdout(io.StringIO()) as output:
                options = {} if cutoff is None else {'end_date': cutoff}
                kalshi_atgs.collect('2026-10-28', Path(temp) / 'depth.json', sport='nfl', **options)
                self.assertEqual(fetch.call_args.kwargs.get('end_date'), cutoff)
                self.assertEqual(fetch.call_args.kwargs['sport'], 'nfl')
                self.assertIn(f'2026-10-28 through {expected_end} ET', output.getvalue())

    def test_fetch_passes_cutoff_into_snapshot_builder(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / 'events.json'
            path.write_text('[]')
            with patch.object(kalshi_atgs.requests, 'Session') as session, \
                    patch.object(kalshi_atgs, 'build_snapshot', return_value={}) as build:
                kalshi_atgs.fetch_snapshot('2026-10-28', path, sport='nfl', end_date='2026-11-02')
                self.assertEqual(build.call_args.args[1:], ('2026-10-28', []))
                self.assertEqual(build.call_args.kwargs, {'sport': 'nfl', 'end_date': '2026-11-02'})
                session.return_value.__enter__.return_value.get.assert_not_called()

    def test_nfl_team_defense_is_not_attached_as_a_player(self):
        api, event, schedule = fixture('nfl', title='GB Packers D/ST: 1+ touchdowns')
        self.assertEqual(kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='nfl')['depth'], {})
        api.book.assert_not_called()

    def test_mlb_doubleheader_maps_second_game_after_first_starts(self):
        api, event, schedule = fixture()
        schedule.insert(0, dict(schedule[0], commence_time='2026-10-28T17:00:00Z'))
        now = NOW + timedelta(hours=2)
        result = kalshi_atgs.build_snapshot(api, '2026-10-28', list(reversed(schedule)), now, sport='mlb')
        self.assertEqual(set(result['depth']), {'mil-gm2 @ tb-gm2'})
        # EV writers can call today's surviving game by its base key; match by start.
        mapped = build_depth_map(result, {'mil @ tb': MLB_START}, now=now, sport='mlb')
        self.assertEqual(set(mapped), {'mil @ tb'})
        self.assertEqual(build_depth_map(result, {'mil @ tb': NOW + timedelta(hours=1)}, now=NOW, sport='mlb'), {})

    def test_mlb_wrong_or_ambiguous_start_cannot_attach_book(self):
        api, event, schedule = fixture(start=MLB_START + timedelta(hours=1))
        self.assertEqual(kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='mlb')['depth'], {})
        api.book.assert_not_called()
        api, event, schedule = fixture()
        schedule.append(dict(schedule[0], commence_time=(MLB_START + timedelta(minutes=10)).isoformat()))
        self.assertEqual(kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='mlb')['depth'], {})
        api.book.assert_not_called()

    def test_team_and_player_aliases_match_existing_feeds(self):
        self.assertEqual(kalshi_atgs._team('WSH', 'nfl'), 'was')
        self.assertEqual(kalshi_atgs._team('Washington Commanders', 'nfl'), 'was')
        self.assertEqual(kalshi_atgs._team('AZ', 'mlb'), 'ari')
        self.assertEqual(kalshi_atgs._team('Oakland Athletics', 'mlb'), 'ath')
        self.assertEqual(kalshi_atgs.player_names('Marquise Brown: 1+ touchdowns', 'nfl'), ('hollywood brown',))
        self.assertEqual(kalshi_atgs.player_names('Ronald Acu\u00f1a Jr.: 1+ home runs?', 'mlb'), ('ronald acuna',))
        self.assertEqual(kalshi_atgs.player_names('Joseph Ortiz: 1+ home runs?', 'mlb'), ('joey ortiz',))

    def test_sport_mismatch_in_cached_event_is_rejected(self):
        api, event, schedule = fixture()
        snapshot = kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='mlb')
        entry = snapshot['depth']['mil @ tb']['hr']['brice turang']['0.5']
        entry.update(event_id='KXNFLTD-26OCT28MILTB', market_id='KXNFLTD-26OCT28MILTB-PLAYER1-1',
                     outcome_ids=['KXNFLTD-26OCT28MILTB-PLAYER1-1:yes', 'KXNFLTD-26OCT28MILTB-PLAYER1-1:no'])
        self.assertEqual(build_depth_map(snapshot, {'mil @ tb': MLB_START}, now=NOW, sport='mlb'), {})

    def test_standalone_discovery_and_event_dates_are_sport_scoped(self):
        for sport in ('mlb', 'nfl'):
            api, event, schedule = fixture(sport)
            rows, more = find_markets(api, date(2026, 10, 28), date(2026, 10, 31), sport=sport)
            self.assertEqual(len(rows), 1)
            self.assertFalse(more)
            self.assertEqual(event_date(event['event_ticker']).isoformat(), '2026-10-28' if sport == 'mlb' else '2026-10-29')
            with self.assertRaises(ValueError):
                decorate_market(event['markets'][0])

    def test_collect_and_cli_select_sport_specific_paths(self):
        api, event, schedule = fixture('nfl')
        snapshot = kalshi_atgs.build_snapshot(api, '2026-10-28', schedule, NOW, sport='nfl')
        with TemporaryDirectory() as temp, patch.object(kalshi_atgs, 'ROOT', Path(temp)), \
                patch.object(kalshi_atgs, 'fetch_snapshot', return_value=snapshot) as fetch, redirect_stdout(io.StringIO()):
            kalshi_atgs.collect('2026-10-28', sport='nfl')
            target = Path(temp) / 'static/nfl/kalshi_depth.json'
            self.assertEqual(json.loads(target.read_text())['sport'], 'nfl')
            self.assertEqual(fetch.call_args.kwargs['sport'], 'nfl')
            self.assertEqual(fetch.call_args.args[1], Path(temp) / 'static/nfl/events.json')
            self.assertTrue(load_depth_map({'car @ gb': NFL_START}, path=target, now=NOW, sport='nfl'))
            self.assertEqual(load_depth_map({'car @ gb': NFL_START}, path=target, now=NOW), {})
            with patch.object(kalshi_atgs, 'collect') as collect:
                self.assertEqual(kalshi_atgs.main(['--sport', 'nfl', '--date', '2026-10-28']), 0)
                collect.assert_called_once_with('2026-10-28', target, sport='nfl')


class ScorerRefreshTests(unittest.TestCase):
    def test_per_sport_locks_cadence_paths_and_failure_retention(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            workers = [KalshiDepthRefresh(root, collect=Mock(), clock=lambda: NOW, sport=sport)
                       for sport in ('nhl', 'mlb', 'nfl')]
            try:
                for worker in workers:
                    self.assertTrue(worker.refresh('2026-10-28'))
                    self.assertFalse(worker.refresh('2026-10-28'))
                    kwargs = worker.collect.call_args.kwargs
                    self.assertEqual(kwargs['output'], root / f'static/{worker.sport}/kalshi_depth.json')
                    self.assertEqual(kwargs.get('sport', 'nhl'), worker.sport)
                    self.assertEqual(worker.interval_env, f'KALSHI_{worker.sport.upper()}_DEPTH_INTERVAL_SECONDS')
                self.assertEqual(len({worker.lock_path for worker in workers}), 3)
                nfl = workers[-1]
                target = root / 'static/nfl/kalshi_depth.json'
                target.parent.mkdir(parents=True)
                target.write_bytes(b'old')
                nfl.collect.side_effect = TimeoutError('private details')
                with redirect_stdout(io.StringIO()) as output:
                    self.assertFalse(nfl.refresh('2026-10-29'))
                    self.assertFalse(nfl.refresh('2026-10-29'))
                self.assertEqual(target.read_bytes(), b'old')
                self.assertEqual(nfl.collect.call_count, 2)
                self.assertIn('NFL Kalshi', output.getvalue())
                self.assertNotIn('private details', output.getvalue())
            finally:
                for worker in workers:
                    worker.close()


if __name__ == '__main__':
    unittest.main()
