"""Main-depth snapshots retain exact sides, prices and per-level quantities."""
from copy import deepcopy
from datetime import timedelta
from decimal import Decimal
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import main_depth
import novig
import test_novig_snapshot_depth as snapshot_tests


FIXTURE = snapshot_tests.SnapshotDepthTests()
NOW = FIXTURE.now
GAME = FIXTURE.game
START = NOW + timedelta(days=1)


def novig_snapshot():
    markets, books = [], {}
    for kind, strike, key, team in [
        ('MONEY', None, 'ml', None), ('SPREAD', -1.5, 'spread', None),
        ('TOTAL', 48.5, 'total', None), ('TEAM_TOTAL', 23.5, 'away_total', 'away'),
        ('TEAM_TOTAL', 24.5, 'home_total', 'home'),
    ]:
        market = FIXTURE.market(kind, strike)
        market['id'] = 'market-' + key
        if team:
            market['competitor'] = {'id': team}
        markets.append(market)
        books[market['id']] = FIXTURE.book(market)
    return novig.build_snapshot(markets, books, 'nfl', lambda _: GAME, str.lower, NOW)


def row(prop='spread', handicap='1.5', **changes):
    return dict(game=GAME, prop=prop, handicap=handicap, under=False,
                bookOdds={'fd': '130/-150'}, **changes)


def feed(rows=None):
    return dict(times={GAME: START.isoformat()}, updated={'fd': NOW.isoformat()},
                data=rows if rows is not None else [row()], games=[GAME])


def sources():
    return {'nv': main_depth.novig_main_depth(novig_snapshot(), feed()['times'], 'nfl', NOW)}


def producer_fixture():
    rows = [row('ml', '.5'), row('spread', '1.5'), row('total', '48.5'),
            row('away_total', '23.5'), row('home_total', '24.5')]
    return main_depth.prepare_main_depth(feed(rows), 'nfl', sources=sources(), now=NOW)[1]


class MainDepthTests(unittest.TestCase):
    def test_real_snapshot_spread_orientation_and_resting_stakes_use_opposite_executable_side(self):
        result = sources()['nv'][GAME]['spread']['1.5']
        self.assertEqual([side['side'] for side in result['sides']], ['away', 'home'])
        self.assertEqual([side['outcome_id'] for side in result['sides']], ['second', 'first'])
        away, home = result['sides']
        self.assertEqual(away['label'], 'AWAY +1.5')
        self.assertEqual(home['label'], 'HOME -1.5')
        self.assertEqual([order['probability'] for order in away['orders']], ['0.55', '0.5'])
        self.assertEqual([order['contracts'] for order in away['orders']], [20000, 100000])
        self.assertEqual([order['stake_usd'] for order in away['orders']], ['110.00000', '500.00000'])
        self.assertEqual([order['opposite_stake_usd'] for order in away['orders']], ['90.00000', '500.00000'])
        self.assertEqual(home['orders'][0]['probability'], '0.4')
        self.assertEqual(home['orders'][0]['stake_usd'], '80.00000')
        self.assertEqual(home['orders'][0]['opposite_stake_usd'], '120.00000')

    def test_all_main_keys_and_labels_are_canonical_and_full_game_only(self):
        games = sources()['nv'][GAME]
        self.assertEqual(set(games), {'ml', 'spread', 'total', 'away_total', 'home_total'})
        for prop, line, names in [('ml', '0.5', ['away', 'home']), ('spread', '1.5', ['away', 'home']),
                                  ('total', '48.5', ['over', 'under']), ('away_total', '23.5', ['over', 'under']),
                                  ('home_total', '24.5', ['over', 'under'])]:
            entry = games[prop][line]
            self.assertEqual([side['side'] for side in entry['sides']], names)
            self.assertEqual(entry['line'], line)
            self.assertEqual(entry['prop'], prop)
        self.assertEqual(games['away_total']['23.5']['sides'][0]['label'], 'AWAY Over 23.5')
        self.assertEqual(games['home_total']['24.5']['sides'][1]['label'], 'HOME Under 24.5')
        self.assertEqual(main_depth.line_key('-0.00', 'spread'), '0')
        self.assertEqual(main_depth.line_key('2.500', 'total'), '2.5')
        for value, prop in [(False, 'spread'), ('nan', 'total'), ('-1', 'total'), ('0', 'ml'), ('1', '1p_total')]:
            with self.subTest(value=value, prop=prop), self.assertRaises((ValueError, ArithmeticError)):
                main_depth.line_key(value, prop)

    def test_home_spread_row_maps_to_away_handicap_and_duplicates_do_not_duplicate_depth(self):
        away = row()
        home = row(handicap='-1.50')
        home['under'] = True
        self.assertEqual(main_depth.row_key(home), (GAME, 'spread', '1.5'))
        compact, details = main_depth.prepare_main_depth(feed([away, home, deepcopy(away)]), 'nfl', sources=sources(), now=NOW)
        self.assertEqual(list(details['data']['nv'][GAME]['spread']), ['1.5'])
        self.assertEqual(len(compact['data']), 3)
        self.assertEqual(list(compact['mainDepthAvailable'][GAME]['spread']), ['1.5'])

    def test_only_unblurred_existing_exact_alternates_are_published_without_changing_rows(self):
        rows = [row(handicap='-1.5'), row('ml', '.5', blurred=True), row('total', '48.5'),
                row('1p_total', '1.5'), row('away_total', '22.5')]
        payload = feed(rows)
        payload['mainDepthAvailable'] = {'stale': {'old': True}}
        before = deepcopy(payload)
        compact, details = main_depth.prepare_main_depth(payload, 'nfl', sources=sources(), now=NOW)
        self.assertEqual(payload, before)
        self.assertEqual(compact['data'], rows)
        self.assertEqual(set(details['data']['nv'][GAME]), {'total'})
        self.assertEqual(set(compact['mainDepthAvailable'][GAME]), {'total'})
        self.assertNotIn('orders', str(compact['mainDepthAvailable']))
        self.assertEqual(compact['updated'], payload['updated'])

    def test_grouped_orders_count_level_contracts_once_and_ignore_cumulative_amounts(self):
        snapshot = novig_snapshot()
        levels = snapshot['main_depth'][GAME]['spread']['1.5']['sides'][1]
        levels.append({**deepcopy(levels[0]), 'contracts': 10000,
                       'cumulative_stake_usd': '999999999', 'stake_usd': '999999999'})
        result = main_depth.novig_main_depth(snapshot, feed()['times'], 'nfl', NOW)[GAME]['spread']['1.5']
        orders = result['sides'][0]['orders']
        self.assertEqual(len(orders), 2)
        self.assertEqual(orders[0]['contracts'], 30000)
        self.assertEqual(orders[0]['stake_usd'], '165.00000')
        self.assertEqual(orders[0]['opposite_stake_usd'], '135.00000')
        self.assertEqual(sum(Decimal(order['stake_usd']) for order in orders), Decimal('665'))

    def test_fourteen_minute_depth_is_available_until_original_expiry(self):
        data = sources()
        entry = data['nv'][GAME]['spread']['1.5']
        entry.update(updated=(NOW - timedelta(minutes=14)).isoformat(),
                     expires_at=(NOW + timedelta(minutes=1)).isoformat())
        compact, details = main_depth.prepare_main_depth(feed(), 'nfl', sources=data, now=NOW)
        self.assertTrue(compact['mainDepthAvailable'])
        self.assertEqual(details['data']['nv'][GAME]['spread']['1.5']['updated'], entry['updated'])
        compact, _ = main_depth.prepare_main_depth(feed(), 'nfl', sources=data, now=NOW + timedelta(minutes=1))
        self.assertFalse(compact['mainDepthAvailable'])

    def test_stale_future_expired_and_started_entries_are_rejected(self):
        for change in [
            {'updated': (NOW - timedelta(seconds=900)).isoformat()},
            {'updated': (NOW + timedelta(seconds=1)).isoformat()},
            {'expires_at': NOW.isoformat()}, {'expires_at': (NOW + timedelta(seconds=901)).isoformat()},
            {'expires_at': (START + timedelta(seconds=1)).isoformat()},
            {'starts_at': NOW.isoformat()}, {'starts_at': (START + timedelta(minutes=21)).isoformat()},
            {'updated': NOW.replace(tzinfo=None).isoformat()},
        ]:
            with self.subTest(change=change):
                data = sources()
                data['nv'][GAME]['spread']['1.5'].update(change)
                compact, details = main_depth.prepare_main_depth(feed(), 'nfl', sources=data, now=NOW)
                self.assertEqual(compact['mainDepthAvailable'], {})
                self.assertEqual(details['data']['nv'], {})
        compact, _ = main_depth.prepare_main_depth(feed(), 'nfl', sources=sources(), now=START)
        self.assertFalse(compact['mainDepthAvailable'])

    def test_timestamp_tolerance_cannot_cross_eastern_calendar_date(self):
        data = sources()
        entry = data['nv'][GAME]['spread']['1.5']
        entry['starts_at'] = '2026-10-20T04:01:00+00:00'
        payload = feed()
        payload['times'][GAME] = '2026-10-20T03:59:00+00:00'
        compact, _ = main_depth.prepare_main_depth(payload, 'nfl', sources=data, now=NOW)
        self.assertFalse(compact['mainDepthAvailable'])

    def test_malformed_quantities_and_identity_fail_closed(self):
        def set_field(field, value):
            return lambda entry: entry.update({field: value})
        def set_order(field, value):
            return lambda entry: entry['sides'][0]['orders'][0].update({field: value})
        mutations = [set_field('schema_version', True), set_field('prop', 'total'), set_field('line', '-1.5'),
                     set_field('market_id', ''), set_field('sides', []),
                     lambda entry: entry['sides'][0].update(side='over'),
                     lambda entry: entry['sides'][0].update(outcome_id=entry['sides'][1]['outcome_id']),
                     set_order('probability', '1'), set_order('probability', 'nan'),
                     set_order('stake_usd', '-1'), set_order('stake_usd', '999'),
                     set_order('opposite_stake_usd', '999'), set_order('payout_usd', '999'),
                     set_order('contracts', 1), set_order('odds', 10),
                     lambda entry: entry['sides'][0]['orders'].append(deepcopy(entry['sides'][0]['orders'][0]))]
        for mutation in mutations:
            data = sources()
            mutation(data['nv'][GAME]['spread']['1.5'])
            compact, details = main_depth.prepare_main_depth(feed(), 'nfl', sources=data, now=NOW)
            self.assertEqual(compact['mainDepthAvailable'], {})
            self.assertFalse(details['data']['nv'])

    def test_per_book_contract_payout_units_and_order_caps(self):
        for book in ['nv', 'kal', 'px']:
            entry = deepcopy(sources()['nv'][GAME]['spread']['1.5'])
            if book != 'nv':
                for side in entry['sides']:
                    for order in side['orders']:
                        order['contracts'] /= 100
            data = {book: {GAME: {'spread': {'1.5': entry}}}}
            _, details = main_depth.prepare_main_depth(feed(), 'nfl', sources=data, now=NOW)
            self.assertIn(GAME, details['data'][book])
            entry['sides'][0]['orders'] *= 101
            self.assertFalse(main_depth.prepare_main_depth(feed(), 'nfl', sources=data, now=NOW)[1]['data'][book])

    def test_duplicate_source_market_aliases_are_removed_without_affecting_other_props(self):
        snapshot = novig_snapshot()
        snapshot['sport'] = 'nhl'
        raw = snapshot['main_depth'].pop(GAME)
        snapshot['main_depth'] = {'vgs @ clb': raw, 'vgk @ cbj': {'spread': deepcopy(raw['spread'])}}
        snapshot['times'] = {game: START.isoformat() for game in snapshot['main_depth']}
        result = main_depth.novig_main_depth(snapshot, {'vgk @ cbj': START.isoformat()}, 'nhl', NOW)
        self.assertFalse(result['vgk @ cbj']['spread'])
        self.assertIn('48.5', result['vgk @ cbj']['total'])

    def test_mlb_doubleheader_matches_start_and_rejects_ambiguous_schedule(self):
        snapshot = novig_snapshot()
        snapshot['sport'] = 'mlb'
        times = {GAME: (START - timedelta(hours=5)).isoformat(), 'away-gm2 @ home-gm2': START.isoformat()}
        result = main_depth.novig_main_depth(snapshot, times, 'mlb', NOW)
        self.assertEqual(set(result), {'away-gm2 @ home-gm2'})
        times[GAME] = START.isoformat()
        self.assertEqual(main_depth.novig_main_depth(snapshot, times, 'mlb', NOW), {})

    def test_publish_orders_details_before_compact_upload_and_copies_stored_entry(self):
        data = sources()
        payload = feed()
        before = deepcopy(payload)
        calls = []
        compact = main_depth.publish_main_depth(payload, 'nfl', lambda name, value: calls.append((name, value)),
                                               sources=data, now=NOW)
        calls.append(('nfl_main', compact))
        self.assertEqual([name for name, _ in calls], ['nfl_main_depth', 'nfl_main'])
        self.assertEqual(payload, before)
        calls[0][1]['data']['nv'][GAME]['spread']['1.5']['market_id'] = 'mutated'
        self.assertEqual(data['nv'][GAME]['spread']['1.5']['market_id'], 'market-spread')

    def test_local_sources_load_independently_when_one_snapshot_is_missing_or_broken(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / 'static/nfl'
            path.mkdir(parents=True)
            (path / 'novig.json').write_text(json.dumps(novig_snapshot()), encoding='utf-8')
            (path / 'kalshi_main_depth.json').write_text('{bad', encoding='utf-8')
            result = main_depth.load_main_depth(feed()['times'], 'nfl', root=directory, now=NOW)
            self.assertIn(GAME, result['nv'])
            self.assertNotIn('kal', result)
            self.assertNotIn('px', result)
            compact, details = main_depth.prepare_main_depth(feed(), 'nfl', root=directory, now=NOW)
            self.assertIn(GAME, compact['mainDepthAvailable'])
            self.assertIn(GAME, details['data']['nv'])
            with self.assertRaises(ValueError):
                main_depth.load_main_depth({}, 'soccer', root=directory, now=NOW)

    def test_external_snapshots_remap_was_wsh_by_start_and_drop_ambiguous_aliases(self):
        source_game, target_game = 'was @ ny', 'wsh @ ny'
        with TemporaryDirectory() as directory:
            path = Path(directory) / 'static/nfl'
            path.mkdir(parents=True)
            props = deepcopy(sources()['nv'][GAME])
            for lines in props.values():
                for entry in lines.values():
                    for side in entry['sides']:
                        for order in side['orders']:
                            order['contracts'] /= 100
            snapshot = dict(schemaVersion=1, sport='nfl', times={source_game: START.isoformat()},
                            data={source_game: props})
            times = {target_game: START.isoformat()}
            for book, name in [('kal', 'kalshi'), ('px', 'prophetx')]:
                filename = path / (name + '_main_depth.json')
                filename.write_text(json.dumps(snapshot), encoding='utf-8')
                loaded = main_depth.load_main_depth(times, 'nfl', root=directory, now=NOW)
                self.assertEqual(set(loaded[book]), {target_game})
                payload = feed()
                payload['times'] = times
                payload['data'][0]['game'] = target_game
                compact, _ = main_depth.prepare_main_depth(payload, 'nfl', root=directory, now=NOW)
                self.assertIn(book, compact['mainDepthAvailable'][target_game]['spread']['1.5'])
                duplicate = deepcopy(snapshot)
                duplicate['data'][target_game] = props
                duplicate['times'][target_game] = START.isoformat()
                filename.write_text(json.dumps(duplicate), encoding='utf-8')
                self.assertEqual(main_depth.load_main_depth(times, 'nfl', root=directory, now=NOW)[book], {})


if __name__ == '__main__':
    unittest.main()
