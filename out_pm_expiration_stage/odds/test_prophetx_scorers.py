"""Public MLB/NFL scorer schemas, isolated caches, and dated identities."""
from copy import deepcopy
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
import json
import io
import os
import unittest

import prophetx_atgs as collector
import prophetx_atgs_depth as depth
import prophetx_atgs_refresh as refresh
import prophetx_orderbook as px


NOW = datetime(2026, 10, 28, 22, tzinfo=timezone.utc)
DAY = '2026-10-28'
MLB_START = datetime(2026, 10, 29, 0, tzinfo=timezone.utc)
NFL_START = datetime(2026, 10, 30, 0, 15, tzinfo=timezone.utc)


def full_book(sport):
    if sport == 'nfl':
        # Real public moneyline schema: discovery returns only three levels.
        result = dict(id=1700008953, sportEventId=1700008860,
                      name='Jalen Coker To Score a Touchdown', status='active',
                      type='moneyline', subType='to_score_a_touchdown')
        names, strike = ['YES', 'NO'], 0
    else:
        # Real public totals schema: order-book request needs line=0.5 and
        # returns the selected total nested under marketLines.
        result = dict(id=580000691, sportEventId=10079800,
                      name='Christian Yelich Total Home Runs', status='active',
                      type='total', subType='player_total_home_runs')
        names, strike = ['over 0.5', 'under 0.5'], .5
    outcomes = [dict(id=i + 1, name=name, lineID=f'line-{i}', line=strike)
                for i, name in enumerate(names)]
    rows = [[dict(outcomes[0], odds=price, value=amount, stake=99999)
             for price, amount in [(810,109.88), (790,4.22), (780,246.41), (740,34.16)]],
            [dict(outcomes[1], odds=-1300, value=109.59, stake=99999)]]
    if sport == 'mlb':
        result['marketLines'] = [dict(id=result['id'], name='Fixed total 0.5',
                                      type='total', outcomes=outcomes[::-1], selections=rows[::-1])]
    else:
        result.update(outcomes=outcomes[::-1], selections=rows[::-1])
    return result


def event(sport, start=None, event_id=None):
    away, home = ('Milwaukee Brewers', 'Tampa Bay Rays') if sport == 'mlb' else ('Carolina Panthers', 'Green Bay Packers')
    return dict(id=event_id or full_book(sport)['sportEventId'], name=f'{away} at {home}',
                tournament={'id': px.TOURNAMENTS[sport]}, status='not_started',
                scheduled=(start or (MLB_START if sport == 'mlb' else NFL_START)).isoformat(),
                competitors=[dict(name=home), dict(name=away)])


def schedule(sport, start=None):
    source = event(sport, start)
    away, home = source['name'].split(' at ')
    return dict(sport_key='baseball_mlb' if sport == 'mlb' else 'americanfootball_nfl',
                away_team=away, home_team=home, commence_time=source['scheduled'])


def snapshot(sport, api=None, events=None, now=NOW):
    if api is None:
        api = Mock()
        api.events.return_value = [event(sport)]
        api.markets.return_value = [full_book(sport)]
        api.book.return_value = full_book(sport)
    return collector.build_snapshot(api, DAY, events or [schedule(sport)], now=now, workers=1, sport=sport), api


class ScorerMarketTests(unittest.TestCase):
    def test_mlb_and_nfl_native_schemas_preserve_full_taker_depth(self):
        for sport in ('mlb', 'nfl'):
            with self.subTest(sport=sport):
                market = full_book(sport)
                before = deepcopy(market)
                names, sides = px.executable_sides(market, sport)
                self.assertEqual(names, ['line-0', 'line-1'])
                self.assertEqual([row['odds'] for row in sides[0]], ['810','790','780','740'])
                self.assertEqual(sides[0][0]['stake_usd'], '109.88')
                self.assertEqual(sides[1][0]['stake_usd'], '109.59')
                self.assertEqual(before, market)
                self.assertIsNone(px.scorer_name(market))

    def test_reject_first_multi_scorer_wrong_sport_and_non_home_run(self):
        for sport, changes in [('nfl', {'name':'Jalen Coker To Score a Touchdown First'}),
                                ('nfl', {'subType':'first_touchdown_scorer'}),
                                ('nfl', {'name':'Jalen Coker To Score Two Touchdowns'}),
                                ('mlb', {'subType':'player_total_hits'}),
                                ('mlb', {'name':'Christian Yelich Total Runs'}),
                                ('mlb', {'status':'suspended'})]:
            market = dict(full_book(sport), **changes)
            with self.subTest(sport=sport, changes=changes), self.assertRaises(ValueError):
                px.executable_sides(market, sport)

    def test_mlb_rejects_alternate_missing_duplicate_or_crossed_line_identity(self):
        for change in ('alternate','missing','duplicate','wrong_id','wrong_side','wrong_strike'):
            market = full_book('mlb')
            line = market['marketLines'][0]
            if change == 'alternate':
                for row in line['outcomes']:
                    row['line'] = 1.5
            elif change == 'missing':
                del market['marketLines']
            elif change == 'duplicate':
                market['marketLines'].append(deepcopy(line))
            elif change == 'wrong_id':
                line['id'] += 1
            elif change == 'wrong_side':
                line['selections'][0][0]['name'] = 'over 0.5'
            else:
                line['selections'][0][0]['line'] = 1.5
            with self.subTest(change=change), self.assertRaises(ValueError):
                px.executable_sides(market, 'mlb')

    def test_public_requests_choose_tournament_and_explicit_total(self):
        client = px.PublicClient()
        with patch.object(client, 'get', return_value={'data': []}) as get:
            client.events('mlb'); client.events('nfl')
            self.assertEqual([call.args[0] for call in get.call_args_list], [
                '/trade/public/api/v1/tournaments/109/events', '/trade/public/api/v1/tournaments/31/events'])
        market = full_book('mlb')
        with patch.object(client, 'get', return_value={'data': {'market': market}}) as get:
            client.book(10079800,580000691,line='0.5')
            get.assert_called_once_with('/trade/public/api/v2/events/10079800/markets/580000691/order-book', params={'line':'0.5'})


class ScorerCollectorTests(unittest.TestCase):
    def test_mlb_uses_hr_key_and_fetches_half_line(self):
        result, api = snapshot('mlb')
        api.book.assert_called_once_with('10079800','580000691',line='0.5')
        api.events.assert_called_once_with('mlb')
        self.assertEqual(result['sport'], 'mlb')
        self.assertIn('christian yelich', result['depth']['mil @ tb']['hr'])

    def test_nfl_captures_next_day_and_rest_of_week(self):
        result, api = snapshot('nfl')
        api.book.assert_called_once_with('1700008860','1700008953')
        self.assertIn('jalen coker', result['depth']['car @ gb']['attd'])
        mapped = depth.build_depth_map(result, result['times'], now=NOW, sport='nfl')
        self.assertIn('jalen coker', mapped['car @ gb'])
        self.assertEqual(depth.build_depth_map(result, result['times'], now=NOW), {})

    def test_nfl_after_week_avoids_all_discovery_requests(self):
        result, api = snapshot('nfl',events=[schedule('nfl',NOW+timedelta(days=8))])
        self.assertEqual(result['depth'], {})
        api.events.assert_not_called()

    def test_nfl_explicit_cutoff_includes_earlier_and_late_eastern_games(self):
        cases = [(NFL_START, True),
                 (datetime(2026, 11, 3, 4, 59, 59, tzinfo=timezone.utc), True),
                 (datetime(2026, 11, 3, 5, tzinfo=timezone.utc), False),
                 (NOW - timedelta(seconds=1), False)]
        for start, included in cases:
            with self.subTest(start=start):
                api = Mock()
                api.events.return_value = [event('nfl', start)]
                api.markets.return_value = [full_book('nfl')]
                api.book.return_value = full_book('nfl')
                result = collector.build_snapshot(api, DAY, [schedule('nfl', start)], now=NOW,
                                                  workers=1, sport='nfl', end_date='2026-11-02')
                self.assertEqual(result['date'], DAY)
                self.assertEqual(result['end_date'], '2026-11-02')
                self.assertEqual(bool(result['depth']), included)
                self.assertEqual(api.book.call_count, int(included))
                self.assertEqual(bool(depth.build_depth_map(result, result['times'], now=NOW, sport='nfl')), included)
                if not included:
                    api.events.assert_not_called()

    def test_nfl_expired_cutoff_is_empty_and_loader_honors_longer_explicit_range(self):
        api = Mock()
        result = collector.build_snapshot(api, DAY, [schedule('nfl')], now=NOW,
                                          workers=1, sport='nfl', end_date='2026-10-27')
        self.assertEqual(result['depth'], {})
        api.events.assert_not_called()
        start = datetime(2026, 11, 7, 1, tzinfo=timezone.utc)
        api.events.return_value = [event('nfl', start)]
        api.markets.return_value = [full_book('nfl')]
        api.book.return_value = full_book('nfl')
        result = collector.build_snapshot(api, DAY, [schedule('nfl', start)], now=NOW,
                                          workers=1, sport='nfl', end_date='2026-11-06')
        self.assertTrue(result['depth'])
        self.assertTrue(depth.build_depth_map(result, result['times'], now=NOW, sport='nfl'))
        for cutoff in ('2026-11-05', 'bad', None):
            with self.subTest(cutoff=cutoff):
                changed = deepcopy(result)
                changed['end_date'] = cutoff
                self.assertEqual(depth.build_depth_map(changed, changed['times'], now=NOW, sport='nfl'), {})
        result.pop('end_date')
        self.assertEqual(depth.build_depth_map(result, result['times'], now=NOW, sport='nfl'), {})

    def test_collect_forwards_explicit_cutoff_and_prints_default_or_explicit_range(self):
        for cutoff, expected_end in ((None, '2026-11-03'), ('2026-11-02', '2026-11-02')):
            with self.subTest(cutoff=cutoff), TemporaryDirectory() as temp, \
                    patch.object(collector, 'fetch_snapshot', return_value={'depth': {}}) as fetch, \
                    redirect_stdout(io.StringIO()) as output:
                options = {} if cutoff is None else {'end_date': cutoff}
                collector.collect(DAY, Path(temp) / 'depth.json', sport='nfl', **options)
                self.assertEqual(fetch.call_args.kwargs.get('end_date'), cutoff)
                self.assertEqual(fetch.call_args.kwargs['sport'], 'nfl')
                self.assertIn(f'{DAY} through {expected_end} ET', output.getvalue())

    def test_fetch_threads_cutoff_to_builder_without_changing_cli_defaults(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / 'events.json'
            path.write_text('[]')
            with patch.object(collector, 'PublicClient') as client, \
                    patch.object(collector, 'build_snapshot', return_value={}) as build:
                collector.fetch_snapshot(DAY, path, sport='nfl', end_date='2026-11-02')
                self.assertEqual(build.call_args.args[1:], (DAY, []))
                self.assertEqual(build.call_args.kwargs, {'sport': 'nfl', 'end_date': '2026-11-02'})
                client.return_value.__enter__.return_value.events.assert_not_called()

    def test_mlb_doubleheader_matches_start_and_preserves_game_two_key(self):
        api = Mock()
        second = MLB_START + timedelta(hours=3)
        api.events.return_value = [event('mlb'),event('mlb',second,10079801)]
        api.markets.side_effect = lambda eid: [dict(full_book('mlb'),sportEventId=int(eid))]
        api.book.side_effect = lambda eid,mid,**kw: dict(full_book('mlb'),sportEventId=int(eid))
        result,_ = snapshot('mlb',api,[schedule('mlb'),schedule('mlb',second)])
        # Both UTC starts belong to the same Eastern game day.
        self.assertEqual(set(result['depth']), {'mil @ tb', 'mil-gm2 @ tb-gm2'})
        result,_ = snapshot('mlb',api,[schedule('mlb'),schedule('mlb',second)],now=MLB_START+timedelta(minutes=1))
        self.assertEqual(set(result['depth']), {'mil-gm2 @ tb-gm2'})

    def test_local_load_rejects_wrong_sport_and_stale_or_started_books(self):
        result,_ = snapshot('mlb')
        with TemporaryDirectory() as folder:
            path=Path(folder)/'depth.json'; path.write_text(json.dumps(result))
            self.assertTrue(depth.load_depth_map(result['times'],path,now=NOW,sport='mlb'))
            self.assertEqual(depth.load_depth_map(result['times'],path,now=NOW,sport='nfl'), {})
            self.assertEqual(depth.load_depth_map(result['times'],path,now=NOW+timedelta(minutes=16),sport='mlb'), {})
            self.assertEqual(depth.load_depth_map(result['times'],path,now=MLB_START,sport='mlb'), {})

    def test_mlb_loader_rematches_writer_keys_by_unique_start(self):
        result,_ = snapshot('mlb')
        expected = {'mil-gm2 @ tb-gm2': MLB_START.isoformat(),
                    'mil @ tb': (MLB_START + timedelta(hours=3)).isoformat()}
        mapped = depth.build_depth_map(result,expected,now=NOW,sport='mlb')
        self.assertEqual(set(mapped), {'mil-gm2 @ tb-gm2'})
        expected['mil @ tb'] = MLB_START.isoformat()
        self.assertEqual(depth.build_depth_map(result,expected,now=NOW,sport='mlb'), {})

    @patch.dict(os.environ, {'PROPHETX_DEPTH_ENABLED': 'true'})
    def test_refresh_paths_cadence_and_cancellation_are_isolated_per_sport(self):
        with TemporaryDirectory() as folder:
            root=Path(folder); collected=Mock()
            workers=[refresh.ProphetXDepthRefresh(root,collect=collected,clock=lambda:NOW,sport=s)
                     for s in ('nhl','mlb','nfl')]
            try:
                for worker in workers:
                    self.assertTrue(worker.refresh(DAY))
                    self.assertFalse(worker.refresh(DAY))
                self.assertEqual(collected.call_count,3)
                for index,sport in enumerate(('nhl','mlb','nfl')):
                    kwargs=collected.call_args_list[index].kwargs
                    self.assertEqual(kwargs['output'],root/f'static/{sport}/prophetx_depth.json')
                    self.assertEqual(kwargs['schedule_path'],root/f'static/{sport}/events.json')
                    self.assertEqual(kwargs.get('sport','nhl'),sport)
                    self.assertTrue((root/f'logs/{sport}_prophetx_depth_poll.json').exists())
                workers[1].close()
                self.assertFalse(workers[1].submit(DAY))
                self.assertFalse(workers[0]._stop.is_set())
                self.assertFalse(workers[2]._stop.is_set())
            finally:
                for worker in workers: worker.close()


if __name__ == '__main__':
    unittest.main()
