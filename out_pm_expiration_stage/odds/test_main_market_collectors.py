import copy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import main_market_collectors as mm


NOW = datetime(2026, 10, 28, 17, tzinfo=timezone.utc)
START = '2026-10-28T23:30:00+00:00'
SCHEDULE = [{'commence_time': START, 'away_team': 'Philadelphia Flyers', 'home_team': 'Washington Capitals'}]
PX_EVENT = {'id': 100, 'name': 'Philadelphia Flyers at Washington Capitals', 'scheduled': START,
            'status': 'not_started', 'tournament': {'id': 234},
            'competitors': [{'id': 1, 'name': 'Washington Capitals'}, {'id': 2, 'name': 'Philadelphia Flyers'}]}


def px_market(prop='spread', line='-1.5'):
    kind = 'moneyline' if prop == 'ml' else prop
    row = {'id': 410, 'name': kind.title(), 'status': 'active', 'type': kind,
           'subType': kind, 'sportEventId': 100}
    value = Decimal(line)
    outcomes = ([{'id': 4, 'competitorId': 1, 'lineID': 'home'}, {'id': 5, 'competitorId': 2, 'lineID': 'away'}]
                if prop == 'ml' else
                [{'id': 4, 'competitorId': 1, 'lineID': 'home', 'line': str(value)},
                 {'id': 5, 'competitorId': 2, 'lineID': 'away', 'line': str(-value)}]
                if prop == 'spread' else
                [{'id': 4, 'name': f'over {line}', 'lineID': 'over', 'line': line},
                 {'id': 5, 'name': f'under {line}', 'lineID': 'under', 'line': line}])
    selections = [[dict(outcomes[0], line=outcomes[0].get('line', 0), odds=200, value=10, stake=99999)],
                  [dict(outcomes[1], line=outcomes[1].get('line', 0), odds=-220, value=22, stake=99999)]]
    body = {'id': 410, 'outcomes': outcomes, 'selections': selections}
    row.update(body if prop == 'ml' else {'marketLines': [body]})
    return row


def kal_event(family='SPREAD', team='WSH', line=1.5):
    event_id = f'KXNHL{family}-26OCT28PHIWSH'
    suffix = team if family == 'GAME' else str(int(line + .5)) if family == 'TOTAL' else team + str(int(line + .5))
    market = {'ticker': event_id + '-' + suffix, 'event_ticker': event_id,
              'status': 'active', 'market_type': 'binary', 'notional_value_dollars': '1',
              'strike_type': 'structured' if family == 'GAME' else 'greater', 'floor_strike': line}
    return {'event_ticker': event_id, 'sub_title': 'PHI vs WSH (Oct 28)', 'markets': [market]}


class PX:
    def __init__(self, market=None):
        self.market = market or px_market()
        self.queries = []

    def events(self, sport):
        return [copy.deepcopy(PX_EVENT)]

    def markets(self, event_id):
        return [copy.deepcopy(self.market)]

    def main_book(self, event_id, mid, line):
        self.queries.append((event_id, mid, line))
        return copy.deepcopy(self.market)


class Kal:
    def __init__(self, event=None):
        self.event = event or kal_event()
        self.queries = []

    def events(self, series):
        return [self.event] if self.event['event_ticker'].startswith(series + '-') else []

    def book(self, ticker, depth):
        self.queries.append(ticker)
        return {'orderbook_fp': {'yes_dollars': [['.4', '100']], 'no_dollars': [['.55', '200']]}}


class MainCollectorsTests(unittest.TestCase):
    def build(self, client, source='prophetx', **kwargs):
        return mm.build_snapshot(source, client, 'nhl', '2026-10-28', SCHEDULE, now=NOW, **kwargs)

    def test_px_spread_uses_home_query_and_away_output_line(self):
        client = PX()
        entry = self.build(client)['data']['phi @ wsh']['spread']['1.5']
        self.assertEqual(client.queries, [('100', '410', '-1.5')])
        self.assertEqual([side['side'] for side in entry['sides']], ['away', 'home'])
        away = entry['sides'][0]['orders'][0]
        # HOME +200 executable $10 is AWAY -200 resting $20, not stake=99999.
        self.assertEqual(Decimal(away['stake_usd']), 20)
        self.assertEqual(Decimal(away['opposite_stake_usd']), 10)
        self.assertEqual(Decimal(away['odds']), -200)
        self.assertEqual(Decimal(away['payout_usd']), 30)

    def test_px_total_and_moneyline_identities(self):
        for prop, line, expected in [('total', '6.5', ['over', 'under']), ('ml', '0', ['away', 'home'])]:
            with self.subTest(prop=prop):
                row = self.build(PX(px_market(prop, line)))['data']['phi @ wsh'][prop]['0.5' if prop == 'ml' else line]
                self.assertEqual([side['side'] for side in row['sides']], expected)

    def test_px_integer_and_quarter_lines_skipped(self):
        for line in ('0', '-2', '-1.25', 'NaN'):
            market = px_market('spread')
            market['marketLines'][0]['outcomes'][0]['line'] = line
            client = PX(market)
            self.assertEqual(self.build(client)['data'], {})
            self.assertEqual(client.queries, [])

    def test_px_period_three_way_and_props_skipped(self):
        for field, value in [('name', '1st Period Spread'), ('subType', 'spread_1st_period'), ('subType', 'moneyline_3_way')]:
            market = px_market(); market[field] = value
            self.assertEqual(self.build(PX(market))['data'], {})

    def test_px_team_total(self):
        market = px_market('total', '3.5')
        market.update(name='Washington Capitals: Team Total Goals', subType='team_total_goals')
        self.assertIn('3.5', self.build(PX(market))['data']['phi @ wsh']['home_total'])

    def test_px_changed_line_identity_fails(self):
        client = PX()
        original = client.main_book
        def different(*args):
            book = original(*args)
            book['marketLines'][0]['outcomes'][0]['lineID'] = 'different'
            return book
        client.main_book = different
        with self.assertRaisesRegex(ValueError, 'outcomes'):
            self.build(client)

    def test_px_mixed_sides_and_negative_cash_rejected(self):
        for mutation in ('mixed', 'negative', 'duplicate'):
            market = px_market(); groups = market['marketLines'][0]['selections']
            if mutation == 'mixed':
                groups[0].append(groups[1][0])
            elif mutation == 'negative':
                groups[0][0]['value'] = -1
            else:
                groups[0].append(copy.deepcopy(groups[0][0]))
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                self.build(PX(market))

    def test_px_empty_side_accepted_without_fabricated_liquidity(self):
        market = px_market(); market['marketLines'][0]['selections'][0] = None
        row = self.build(PX(market))['data']['phi @ wsh']['spread']['1.5']
        self.assertEqual(row['sides'][0]['orders'], [])
        self.assertTrue(row['sides'][1]['orders'])

    def test_px_duplicate_events_are_skipped(self):
        client = PX(); client.events = lambda sport: [copy.deepcopy(PX_EVENT), copy.deepcopy(PX_EVENT)]
        self.assertEqual(self.build(client)['data'], {})

    def test_px_duplicate_markets_are_skipped(self):
        client = PX(); client.markets = lambda event: [px_market(), px_market()]
        self.assertEqual(self.build(client)['data'], {})

    def test_requested_lines_avoid_unneeded_depth_queries(self):
        for source, client in [('prophetx', PX()), ('kalshi', Kal())]:
            self.assertEqual(self.build(client, source, desired={'phi @ wsh': {('ml', '0.5')}})['data'], {})
            self.assertEqual(client.queries, [])

    def test_kalshi_home_spread_resting_bid_sides(self):
        row = self.build(Kal(), 'kalshi')['data']['phi @ wsh']['spread']['1.5']
        home, away = row['sides']
        self.assertEqual((home['side'], away['side']), ('home', 'away'))
        self.assertEqual(Decimal(home['orders'][0]['stake_usd']), 40)
        self.assertEqual(Decimal(away['orders'][0]['stake_usd']), 110)
        self.assertEqual(Decimal(home['orders'][0]['contracts']), 100)

    def test_kalshi_away_spread_negative_and_totals(self):
        for family, t, prop, line in [('SPREAD', 'PHI', 'spread', '-1.5'),
                                     ('TOTAL', '', 'total', '1.5'), ('TEAMTOTAL', 'PHI', 'away_total', '1.5')]:
            self.assertIn(line, self.build(Kal(kal_event(family, t)), 'kalshi')['data']['phi @ wsh'][prop])

    def test_kalshi_ml_only_one_explicit_team_binary(self):
        event = kal_event('GAME', 'PHI')
        event['markets'] += kal_event('GAME', 'WSH')['markets']
        client = Kal(event)
        row = self.build(client, 'kalshi')['data']['phi @ wsh']['ml']['0.5']
        self.assertEqual(len(client.queries), 1)
        self.assertEqual([x['side'] for x in row['sides']], ['away', 'home'])
        self.assertTrue(all(x['outcome_id'].startswith(event['markets'][0]['ticker']) for x in row['sides']))

    def test_kalshi_nfl_ml_rejects_draw_ambiguity(self):
        event = kal_event('GAME', 'PHI')
        with self.assertRaisesRegex(ValueError, 'two-way'):
            mm.kalshi_market(event['markets'][0], event, 'phi @ was', 'nfl', 'ml')

    def test_kalshi_integer_binary_threshold_normalized(self):
        event = kal_event('TOTAL', line=2)
        for strike, expected in [('greater', '2.5'), ('greater_or_equal', '1.5')]:
            event['markets'][0]['strike_type'] = strike
            self.assertIn(expected, self.build(Kal(event), 'kalshi')['data']['phi @ wsh']['total'])

    def test_kalshi_foreign_book_raises(self):
        client = Kal(); client.book = lambda *args, **kwargs: {'ticker': 'WRONG'}
        with self.assertRaisesRegex(ValueError, 'Unrelated'):
            self.build(client, 'kalshi')

    def test_kalshi_wrong_date_skips(self):
        event = kal_event(); event['event_ticker'] = event['event_ticker'].replace('26OCT28', '26OCT29')
        self.assertEqual(self.build(Kal(event), 'kalshi')['data'], {})

    def test_expiry_and_no_started_games(self):
        row = self.build(PX())['data']['phi @ wsh']['spread']['1.5']
        self.assertEqual(mm._stamp(row['expires_at']), NOW + timedelta(minutes=15))
        self.assertEqual(mm.build_snapshot('prophetx', PX(), 'nhl', '2026-10-28', SCHEDULE,
                                         now=mm._stamp(START))['data'], {})

    def test_doubleheader_game_two_is_stable_after_game_one(self):
        schedule = [{'commence_time': '2026-10-28T16:00:00Z', 'away_team': 'New York Mets', 'home_team': 'Philadelphia Phillies'},
                    {'commence_time': '2026-10-28T23:00:00Z', 'away_team': 'New York Mets', 'home_team': 'Philadelphia Phillies'}]
        times = mm.schedule_times(schedule, 'mlb', '2026-10-28', NOW)
        self.assertEqual(list(times), ['nym-gm2 @ phi-gm2'])
        timed = {'event_ticker': 'KXMLBGAME-26OCT281900NYMPHI', 'sub_title': 'NYM vs PHI (Oct 28)'}
        self.assertEqual(mm._kalshi_game(timed, 'mlb', times), 'nym-gm2 @ phi-gm2')
        timed['event_ticker'] = 'KXMLBGAME-26OCT28NYMPHI'
        self.assertIsNone(mm._kalshi_game(timed, 'mlb', times))

    def test_nba_names_and_aliases(self):
        self.assertEqual(mm.team('New York Knicks', 'nba'), 'ny')
        self.assertEqual(mm.team('GSW', 'nba'), 'gs')
        self.assertEqual(mm.team('Brooklyn Nets', 'nba'), 'bkn')

    def test_game_aliases_preserve_doubleheader_identity(self):
        self.assertEqual(mm.canonical_game('wsh @ nyk', 'nba'), 'was @ ny')
        self.assertEqual(mm.canonical_game('cws-gm2 @ kcr-gm2', 'mlb'), 'chw-gm2 @ kc-gm2')
        self.assertIsNone(mm.canonical_game('cws-gm2 @ kcr', 'mlb'))

    def test_collect_canonicalizes_odds_game_keys_before_filtering(self):
        with tempfile.TemporaryDirectory() as folder:
            path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
            path.write_text('[]')
            path.with_name('odds.json').write_text(json.dumps({'data': {'wsh @ nyk': {
                'ml': {'fd': '150/-180'}, 'spread': {'2.5': {'fd': '-110/-110'}}}}}))
            empty = {'schemaVersion': 1, 'source': 'prophetx', 'sport': 'nba', 'times': {}, 'data': {}}
            with patch.object(mm, 'build_snapshot', return_value=empty) as build, patch('builtins.print'):
                mm.collect('prophetx', 'nba', '2026-10-28', schedule_path=path, output=target)
            self.assertEqual(build.call_args.kwargs['desired'], {'was @ ny': {('ml', '0.5'), ('spread', '2.5')}})

    def test_other_sports_confirmed_main_market_names(self):
        for sport, name, kind, prop in [('nba', 'Total Points', 'total', 'total'),
                                        ('nfl', 'Total Points', 'total', 'total'),
                                        ('mlb', 'Total Runs', 'total', 'total'),
                                        ('mlb', 'Run Line', 'spread', 'spread')]:
            with self.subTest(sport=sport, kind=kind):
                market = {'name': name, 'type': kind, 'subType': kind, 'status': 'active'}
                self.assertEqual(mm.prophetx_prop(market, 'phi @ was', sport), prop)
                market['name'] = 'First Half ' + name
                self.assertIsNone(mm.prophetx_prop(market, 'phi @ was', sport))

    def test_missing_game_in_local_prices_makes_no_discovery_calls(self):
        class Client:
            def events(self, *args):
                raise AssertionError('No broad catalog fallback')
        for source in ('kalshi', 'prophetx'):
            self.assertEqual(self.build(Client(), source, desired={})['data'], {})

    def test_collect_transport_failure_preserves_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
            path.write_text(json.dumps(SCHEDULE)); target.write_text('previous snapshot')
            with patch.object(mm, 'build_snapshot', side_effect=ConnectionError('network')):
                with self.assertRaises(ConnectionError):
                    mm.collect('prophetx', 'nhl', '2026-10-28', schedule_path=path, output=target)
            self.assertEqual(target.read_text(), 'previous snapshot')

    def test_collect_cancel_does_not_write(self):
        cancel = threading.Event(); cancel.set()
        with tempfile.TemporaryDirectory() as folder:
            path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
            path.write_text(json.dumps(SCHEDULE))
            with self.assertRaises(InterruptedError):
                mm.collect('kalshi', 'nhl', '2026-10-28', schedule_path=path, output=target, cancel_event=cancel)
            self.assertFalse(target.exists())

    def test_only_prophetx_can_complete_a_slower_four_minute_sweep(self):
        for source in ('kalshi', 'prophetx'):
            with self.subTest(source=source), tempfile.TemporaryDirectory() as folder:
                path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
                path.write_text(json.dumps(SCHEDULE)); target.write_text('previous snapshot')
                clock = [100.0]

                def build(*args, **kwargs):
                    clock[0] += 240
                    return {'source': source, 'data': {}}

                with patch.object(mm.time, 'monotonic', side_effect=lambda: clock[0]), \
                        patch.object(mm, 'build_snapshot', side_effect=build), patch('builtins.print'):
                    if source == 'prophetx':
                        mm.collect(source, 'nhl', '2026-10-28', schedule_path=path, output=target)
                        self.assertEqual(json.loads(target.read_text())['source'], source)
                    else:
                        with self.assertRaises(TimeoutError):
                            mm.collect(source, 'nhl', '2026-10-28', schedule_path=path, output=target)
                        self.assertEqual(target.read_text(), 'previous snapshot')

    def test_frequent_pacing_checks_do_not_exhaust_a_request_budget(self):
        for source in ('kalshi', 'prophetx'):
            with self.subTest(source=source), tempfile.TemporaryDirectory() as folder:
                path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
                path.write_text(json.dumps(SCHEDULE))
                clock = [100.0]

                def build(_, client, *args, **kwargs):
                    for _ in range(5000):
                        clock[0] += .001
                        client.check()
                    return {'schemaVersion': 1, 'source': source, 'sport': 'nhl', 'times': {}, 'data': {}}

                with patch.object(mm.time, 'monotonic', side_effect=lambda: clock[0]), \
                        patch.object(mm, 'build_snapshot', side_effect=build), patch('builtins.print'):
                    mm.collect(source, 'nhl', '2026-10-28', schedule_path=path, output=target)
                self.assertEqual(json.loads(target.read_text())['data'], {})
                self.assertLess(clock[0], 180)

    def test_pacing_checks_still_enforce_deadline_and_mid_refresh_cancellation(self):
        for source in ('kalshi', 'prophetx'):
            for failure in ('deadline', 'cancel'):
                with self.subTest(source=source, failure=failure), tempfile.TemporaryDirectory() as folder:
                    path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
                    path.write_text(json.dumps(SCHEDULE)); target.write_text('previous snapshot')
                    clock = [100.0]
                    cancel = threading.Event()

                    def build(_, client, *args, **kwargs):
                        for _ in range(2500):
                            client.check()
                        if failure == 'deadline':
                            clock[0] = 700.0 if source == 'prophetx' else 280.0
                        else:
                            cancel.set()
                        client.check()
                        raise AssertionError('Expired or cancelled refresh must stop')

                    with patch.object(mm.time, 'monotonic', side_effect=lambda: clock[0]), \
                            patch.object(mm, 'build_snapshot', side_effect=build):
                        with self.assertRaises(TimeoutError if failure == 'deadline' else InterruptedError):
                            mm.collect(source, 'nhl', '2026-10-28', schedule_path=path,
                                       output=target, cancel_event=cancel)
                    self.assertEqual(target.read_text(), 'previous snapshot')

    def test_no_games_makes_no_network_calls(self):
        class Client:
            def events(self, *args):
                raise AssertionError('Should not query')
        for source in ('kalshi', 'prophetx'):
            self.assertEqual(mm.build_snapshot(source, Client(), 'nhl', '2026-10-28', [], now=NOW)['data'], {})


if __name__ == '__main__':
    unittest.main()
