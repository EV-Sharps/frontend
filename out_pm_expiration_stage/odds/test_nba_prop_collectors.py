from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import nba_prop_collectors as npc
import novig

NOW = datetime(2026, 10, 28, 17, tzinfo=timezone.utc)
START = '2026-10-28T23:00:00+00:00'
GAME = 'bkn @ bos'
SCHEDULE = [{'commence_time': START, 'away_team': 'Brooklyn Nets', 'home_team': 'Boston Celtics'}]


def odds(player='test player', prop='pts', line='19.5'):
    return {'data': {GAME: {prop: {player: {line: {'fd': '-110/-110', 'dk': '-110/-110'}}}}}}


def kal_event(prop='pts', line='19.5', player='Test Player'):
    series = npc.KALSHI_SERIES[prop]
    eid = series + '-26OCT28BKNBOS'
    minimum = int(Decimal(line) + Decimal('.5'))
    return {'event_ticker': eid, 'sub_title': 'BKN vs BOS (Oct 28)', 'markets': [
        {'ticker': eid + '-BOSTPLAYER0-' + str(minimum), 'event_ticker': eid,
         'status': 'active', 'market_type': 'binary', 'notional_value_dollars': '1.0000',
         'strike_type': 'greater', 'floor_strike': line,
         'title': f'{player}: {minimum}+ {npc.KALSHI_UNITS[prop]}',
         'yes_sub_title': f'{player}: {minimum}+'}]}


class Kalshi:
    def __init__(self, events=None):
        self.rows = [kal_event()] if events is None else events
        self.requested = []

    def events(self, series):
        return [deepcopy(row) for row in self.rows if row['event_ticker'].startswith(series + '-')]

    def book(self, ticker, depth=0):
        self.requested.append(ticker)
        return {'ticker': ticker, 'orderbook_fp': {'yes_dollars': [['0.4', '100.5']], 'no_dollars': [['0.55', '200']]}}

    def get(self, path, params):
        if path != '/markets/orderbooks' or any(key != 'tickers' for key, _ in params):
            raise AssertionError('Expected repeated tickers parameter')
        return {'orderbooks': [self.book(ticker) for _, ticker in params]}


def px_market(player='Test Player', prop='pts', line='19.5'):
    kind = next(k for k, v in npc.PX_TYPES.items() if v[0] == prop)
    sides = [{'id': 12, 'name': 'over ' + line, 'line': line, 'lineID': 'over'},
             {'id': 13, 'name': 'under ' + line, 'line': line, 'lineID': 'under'}]
    return {'id': 400, 'sportEventId': 100, 'name': player + ' ' + npc.PX_TYPES[kind][1],
            'status': 'active', 'type': 'total', 'subType': kind,
            'marketLines': [{'outcomes': sides,
                             'selections': [[dict(sides[0], odds=150, value=10)],
                                            [dict(sides[1], odds=-200, value=20)]]}]}


class PX:
    def __init__(self, market=None):
        self.market = market or px_market()
        self.requested = []

    def events(self, sport):
        return [{'id': 100, 'name': 'Brooklyn Nets at Boston Celtics', 'scheduled': START,
                 'status': 'not_started', 'tournament': {'id': 132},
                 'competitors': [{'id': 1, 'name': 'Brooklyn Nets'}, {'id': 2, 'name': 'Boston Celtics'}]}]

    def markets(self, event_id):
        return [deepcopy(self.market)]

    def main_book(self, eid, mid, line):
        self.requested.append((eid, mid, line))
        return deepcopy(self.market)


def nv_market(kind='POINTS', line='19.5', mid='market'):
    return {'id': mid, 'type': kind, 'strike': line, 'status': 'OPEN', 'market_locks': [],
            'player': {'full_name': 'Test Player'},
            'event': {'id': 'event', 'league': 'NBA', 'status': 'OPEN_PREGAME',
                      'scheduled_start': START, 'event_locks': [],
                      'game': {'awayTeam': {'id': 'away', 'name': 'Brooklyn Nets'},
                               'homeTeam': {'id': 'home', 'name': 'Boston Celtics'}}},
            'outcomes': [{'id': 'u', 'index': 0, 'description': 'Under ' + line},
                         {'id': 'o', 'index': 1, 'description': 'Over ' + line}]}


def nv_book(market):
    return {'market': {'id': market['id'], 'outcomes': market['outcomes']}, '_observed_at': NOW.isoformat(),
            'ladders': {'u': {'asks': [{'status': 'OPEN', 'currency': 'CASH', 'price': '.6', 'qty': 10000}], 'bids': []},
                        'o': {'asks': [{'status': 'OPEN', 'currency': 'CASH', 'price': '.5', 'qty': 20000}], 'bids': []}}}


class CollectorTests(unittest.TestCase):
    def snapshot(self, source, client, prices=None, now=NOW):
        return npc.build_snapshot(source, client, '2026-10-28', SCHEDULE, prices or odds(), now=now)

    def test_kalshi_exact_primary_only_and_resting_sides_dollars(self):
        client = Kalshi([kal_event(), kal_event(line='9.5'), kal_event(player='Other Player')])
        result = self.snapshot('kalshi', client)
        self.assertEqual(len(client.requested), 1)
        entry = result['data'][GAME]['pts']['test player']['19.5']
        over, under = entry['sides']
        self.assertEqual((over['side'], under['side']), ('over', 'under'))
        self.assertEqual(Decimal(over['orders'][0]['stake_usd']), Decimal('40.2'))
        self.assertEqual(Decimal(over['orders'][0]['opposite_stake_usd']), Decimal('60.3'))
        self.assertEqual(Decimal(under['orders'][0]['stake_usd']), Decimal('110'))

    def test_kalshi_all_four_verified_units(self):
        for prop in npc.KALSHI_UNITS:
            client = Kalshi([kal_event(prop=prop, line='1.5')])
            result = self.snapshot('kalshi', client, odds(prop=prop, line='1.5'))
            self.assertIn('1.5', result['data'][GAME][prop]['test player'])

    def test_batch_response_requires_every_exact_ticker_once(self):
        client = Kalshi()
        good = client.get('/markets/orderbooks', [('tickers', 'KXNBAPTS-A'), ('tickers', 'KXNBAPTS-B')])
        bad_rows = [good['orderbooks'][:1], good['orderbooks'] + good['orderbooks'][:1],
                    [dict(good['orderbooks'][0], ticker='KXNBAPTS-A,KXNBAPTS-B')]]
        for rows in bad_rows:
            client.get = lambda *args, rows=rows: {'orderbooks': rows}
            with self.assertRaisesRegex(ValueError, 'Missing, duplicate or unrelated'):
                npc.kalshi_books(client, ['KXNBAPTS-A', 'KXNBAPTS-B'])

    def test_kalshi_inconsistent_threshold_or_player_skipped(self):
        for change in ({'floor_strike': '20.5'}, {'yes_sub_title': 'Other: 20+'},
                       {'title': 'Test Player: 20+ first half points'}, {'strike_type': 'less'},
                       {'notional_value_dollars': '10'}):
            event = kal_event();event['markets'][0].update(change)
            client = Kalshi([event]);self.assertEqual(self.snapshot('kalshi', client)['data'], {})
            self.assertEqual(client.requested, [])

    def test_duplicate_markets_fail_closed(self):
        event = kal_event();event['markets'].append(deepcopy(event['markets'][0]))
        client = Kalshi([event]);self.assertEqual(self.snapshot('kalshi', client)['data'], {})
        self.assertEqual(client.requested, [])

    def test_started_and_uncovered_slate_make_no_discovery_calls(self):
        class Forbidden:
            def events(self, *args):
                raise AssertionError('Discovery not needed')
        self.assertEqual(self.snapshot('kalshi', Forbidden(), now=NOW + timedelta(days=1))['data'], {})
        self.assertEqual(self.snapshot('prophetx', Forbidden(), {'data': {}})['data'], {})

    def test_kalshi_dated_event_matches_only_scheduled_game(self):
        event = kal_event();event['event_ticker'] = event['event_ticker'].replace('OCT28', 'OCT29')
        client = Kalshi([event]);self.assertEqual(self.snapshot('kalshi', client)['data'], {})
        self.assertEqual(client.requested, [])

    def test_prophetx_primary_exact_line_and_resting_complement(self):
        client = PX();result = self.snapshot('prophetx', client)
        self.assertEqual(client.requested, [('100', '400', '19.5')])
        over, under = result['data'][GAME]['pts']['test player']['19.5']['sides']
        self.assertEqual(Decimal(over['orders'][0]['stake_usd']), 10)
        self.assertEqual(Decimal(over['orders'][0]['opposite_stake_usd']), 20)
        self.assertEqual(Decimal(under['orders'][0]['stake_usd']), 15)

    def test_prophetx_wrong_player_in_full_book_raises(self):
        client = PX()
        client.main_book = lambda *args: px_market(player='Someone Else')
        with self.assertRaisesRegex(ValueError, 'player/statistic'):
            self.snapshot('prophetx', client)

    def test_prophetx_period_and_alt_line_excluded(self):
        for market in [px_market(line='9.5'), dict(px_market(), name='First Half Test Player Total Points'),
                       dict(px_market(), subType='first_half_player_total_points')]:
            client = PX(market);self.assertEqual(self.snapshot('prophetx', client)['data'], {})
            self.assertEqual(client.requested, [])

    def test_prophetx_side_line_identity_enforced(self):
        client = PX()
        def bad(*args):
            market = deepcopy(client.market)
            market['marketLines'][0]['selections'][0][0]['lineID'] = 'wrong-line'
            return market
        client.main_book = bad
        with self.assertRaisesRegex(ValueError, 'Unrelated ProphetX selection'):
            self.snapshot('prophetx', client)

    def test_novig_filters_primary_before_batches_and_reorders_semantic_sides(self):
        selected, alt = nv_market(), nv_market(line='9.5', mid='alt')
        with patch.object(novig, 'fetch_markets', return_value=[alt, selected]) as discover, \
                patch.object(novig, 'fetch_books', return_value={'market': nv_book(selected)}) as books:
            result = self.snapshot('novig', object())
        self.assertEqual(books.call_args.args[1], ['market'])
        self.assertEqual(set(discover.call_args.kwargs['market_types']), set(novig.NBA_PLAYER_PROPS))
        entry = result['data'][GAME]['pts']['test player']['19.5']
        self.assertEqual([side['outcome_id'] for side in entry['sides']], ['o', 'u'])
        self.assertEqual(Decimal(entry['sides'][0]['orders'][0]['probability']), Decimal('.6'))
        self.assertEqual(Decimal(entry['sides'][0]['orders'][0]['stake_usd']), 60)

    def test_novig_scheduled_start_tolerance_and_ttl(self):
        market = nv_market();market['event']['scheduled_start'] = '2026-10-28T22:53:00+00:00'
        with patch.object(novig, 'fetch_markets', return_value=[market]), \
                patch.object(novig, 'fetch_books', return_value={'market': nv_book(market)}):
            result = self.snapshot('novig', object())
        entry = result['data'][GAME]['pts']['test player']['19.5']
        self.assertEqual(entry['starts_at'], '2026-10-28T22:53:00+00:00')
        self.assertEqual(entry['expires_at'], (NOW + timedelta(seconds=900)).isoformat())

    def test_novig_default_nba_types_remain_mains_only(self):
        self.assertEqual(novig.MARKET_TYPES['nba'], ['MONEY', 'SPREAD', 'TOTAL', 'TEAM_TOTAL'])
        for kind, prop in novig.NBA_PLAYER_PROPS.items():
            line = '0.5' if prop == 'dd' else '19.5'
            self.assertEqual(novig.market_prop(nv_market(kind=kind, line=line)), (prop, line))

    def test_cap_limits_only_book_requests_and_reports_deferred(self):
        prices = odds()
        prices['data'][GAME]['pts']['another player'] = deepcopy(prices['data'][GAME]['pts']['test player'])
        client = Kalshi([kal_event(), kal_event(player='Another Player')])
        with patch.object(npc, 'MAX_MARKETS', 1):
            result = self.snapshot('kalshi', client, prices)
        self.assertEqual(len(client.requested), 1)
        self.assertEqual(result['collection']['matchedMarkets'], 2)
        self.assertEqual(result['collection']['deferredMarkets'], 1)

    def test_kalshi_batches_are_bounded_to_25_books(self):
        prices = {'data': {GAME: {'pts': {}}}}
        events = []
        for index in range(27):
            name = 'Player ' + str(index)
            prices['data'][GAME]['pts'][name.lower()] = odds()['data'][GAME]['pts']['test player']
            event = kal_event(player=name)
            event['markets'][0]['ticker'] = event['markets'][0]['ticker'].replace('BOSTPLAYER0', 'BOSTPLAYER' + str(index))
            events.append(event)
        client = Kalshi(events)
        sizes = []
        original = client.get
        def wrapped(path, params):
            sizes.append(len(params))
            return original(path, params)
        client.get = wrapped
        result = self.snapshot('kalshi', client, prices)
        self.assertEqual(sizes, [25, 2])
        self.assertEqual(result['collection']['bookBatchRequests'], 2)
        self.assertEqual(result['collection']['requestedMarkets'], 27)

    def test_slow_sweeps_get_more_time_only_for_prophetx_and_never_overwrite_after_deadline(self):
        for source in ('kalshi', 'prophetx', 'novig'):
            for elapsed in (240, 600):
                with self.subTest(source=source, elapsed=elapsed), tempfile.TemporaryDirectory() as folder:
                    path, target = Path(folder) / 'events.json', Path(folder) / 'depth.json'
                    path.write_text(json.dumps(SCHEDULE)); target.write_text('previous snapshot')
                    clock = [100.0]

                    def build(*args, **kwargs):
                        clock[0] += elapsed
                        return {'source': source, 'data': {}, 'collection': {'deferredMarkets': 0}}

                    with patch.object(npc.time, 'monotonic', side_effect=lambda: clock[0]), \
                            patch.object(npc, 'build_snapshot', side_effect=build), patch('builtins.print'):
                        if source == 'prophetx' and elapsed < 600:
                            npc.collect(source, '2026-10-28', schedule_path=path, output=target)
                            self.assertEqual(json.loads(target.read_text())['source'], source)
                        else:
                            with self.assertRaises(TimeoutError):
                                npc.collect(source, '2026-10-28', schedule_path=path, output=target)
                            self.assertEqual(target.read_text(), 'previous snapshot')

    def test_novig_server_cooldown_not_shortened(self):
        from unittest.mock import Mock
        response = Mock(status_code=429, headers={'Retry-After': '900'})
        session = Mock();session.get.return_value = response
        pacer = Mock()
        with patch('depth_request_pacing.venue_pacer', return_value=pacer):
            npc.CheckedNovigSession(session, lambda: None).get('https://example.invalid')
        pacer.cooldown.assert_called_once_with(900)

    def test_cancel_and_transport_failure_preserve_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            schedule = folder / 'events.json';schedule.write_text(json.dumps(SCHEDULE))
            (folder / 'odds.json').write_text(json.dumps(odds()))
            target = folder / 'depth.json';target.write_text('previous')
            stop = threading.Event();stop.set()
            with self.assertRaises(InterruptedError):
                npc.collect('kalshi', '2026-10-28', output=target, schedule_path=schedule, cancel_event=stop)
            with patch.object(npc, 'build_snapshot', side_effect=TimeoutError('transport')):
                with self.assertRaises(TimeoutError):
                    npc.collect('kalshi', '2026-10-28', output=target, schedule_path=schedule)
            self.assertEqual(target.read_text(), 'previous')


if __name__ == '__main__':
    unittest.main()
