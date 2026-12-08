"""Kalshi NHL depth keeps exact dollar units, side meaning and event identity."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from kalshi_atgs_depth import build_depth_map, load_depth_map
from kalshi_depth import buy_levels


NOW = datetime(2026, 10, 28, 22, 0, tzinfo=timezone.utc)
START = NOW + timedelta(hours=2)
GAME = 'bos @ buf'
PLAYER = 'david pastrnak'
EVENT = 'KXNHLGOAL-26OCT28BOSBUF'
MARKET = EVENT + '-BOSDPASTRNAK88-1'


def fixture():
    book = {'orderbook_fp': {
        'yes_dollars': [['.3', '100'], ['.4', '200']],
        'no_dollars': [['.75', '100']],
    }}
    entry = {
        'market_id': MARKET, 'event_id': EVENT,
        'observed_at': (NOW - timedelta(seconds=30)).isoformat(),
        'outcome_ids': [MARKET + ':yes', MARKET + ':no'],
        'sides': [buy_levels(book, 'yes'), buy_levels(book, 'no')],
    }
    return {'sport': 'nhl', 'source': 'kalshi', 'updated': NOW.isoformat(),
            'times': {GAME: START.isoformat()},
            'depth': {GAME: {'atgs': {PLAYER: {'0.5': entry}}}}}


def depth(snapshot):
    return snapshot['depth'][GAME]['atgs'][PLAYER]['0.5']


def set_identity(entry, market, event):
    entry.update(market_id=market, event_id=event,
                 outcome_ids=[market + ':yes', market + ':no'])


class KalshiATGSDepthTests(unittest.TestCase):
    def build(self, snapshot=None, **kwargs):
        return build_depth_map(fixture() if snapshot is None else snapshot,
                               {GAME: START}, now=NOW, **kwargs)

    def test_opposite_buy_ladders_restore_resting_bids_without_double_counting(self):
        snapshot = fixture()
        # Display fields from executable buys are not resting stakes or odds.
        depth(snapshot)['sides'][1][0].update(stake_usd='99999', odds='1', payout_usd='1')
        before = deepcopy(snapshot)
        entry = self.build(snapshot)[GAME][PLAYER]
        self.assertEqual(snapshot, before)
        self.assertEqual(entry['schema_version'], 1)
        self.assertEqual((entry['market_id'], entry['event_id']), (MARKET, EVENT))
        self.assertEqual(entry['updated'], (NOW - timedelta(seconds=30)).isoformat())
        self.assertEqual(entry['expires_at'], (NOW + timedelta(seconds=870)).isoformat())
        self.assertEqual(entry['starts_at'], START.isoformat())
        over, under = entry['sides']
        self.assertEqual((over['side'], over['label'], over['outcome_id']),
                         ('over', 'To score', MARKET + ':yes'))
        self.assertEqual(over['orders'], [
            {'probability': '0.4', 'odds': '150', 'stake_usd': '80',
             'opposite_odds': '-150', 'opposite_stake_usd': '120',
             'contracts': '200', 'payout_usd': '200'},
            {'probability': '0.3', 'odds': '233', 'stake_usd': '30',
             'opposite_odds': '-233', 'opposite_stake_usd': '70',
             'contracts': '100', 'payout_usd': '100'},
        ])
        self.assertEqual((under['side'], under['label'], under['outcome_id']),
                         ('under', 'Not to score', MARKET + ':no'))
        self.assertEqual(under['orders'], [
            {'probability': '0.75', 'odds': '-300', 'stake_usd': '75',
             'opposite_odds': '300', 'opposite_stake_usd': '25',
             'contracts': '100', 'payout_usd': '100'},
        ])
        self.assertEqual(sum(len(side['orders']) for side in entry['sides']), 3)
        self.assertEqual(json.loads(json.dumps(entry, allow_nan=False)), entry)

    def test_fractional_contracts_and_subcent_stakes_are_exact_dollar_amounts(self):
        snapshot = fixture()
        depth(snapshot)['sides'][1] = [{'probability': '.6650', 'contracts': '110.0100'}]
        order, = self.build(snapshot)[GAME][PLAYER]['sides'][0]['orders']
        self.assertEqual(order, {
            'probability': '0.335', 'odds': '199', 'stake_usd': '36.85335',
            'opposite_odds': '-199', 'opposite_stake_usd': '73.15665',
            'contracts': '110.01', 'payout_usd': '110.01',
        })
        self.assertEqual(Decimal(order['stake_usd']) + Decimal(order['opposite_stake_usd']),
                         Decimal(order['payout_usd']))

    def test_very_fine_ticks_and_fractional_contracts_are_not_rounded(self):
        snapshot = fixture()
        depth(snapshot)['sides'][1] = [{'probability': '0.' + '0' * 69 + '1',
                                      'contracts': '0.01'}]
        order, = self.build(snapshot)[GAME][PLAYER]['sides'][0]['orders']
        self.assertEqual(order['probability'], '0.' + '9' * 70)
        self.assertEqual(order['stake_usd'], '0.00' + '9' * 70)
        self.assertEqual(order['opposite_stake_usd'], '0.' + '0' * 71 + '1')
        self.assertEqual((order['contracts'], order['payout_usd']), ('0.01', '0.01'))

    def test_freshness_uses_market_observation_with_exact_boundary(self):
        for age, usable in [(0, True), (600, True), (899, True), (900, True), (900.001, False), (-.001, False)]:
            with self.subTest(age=age):
                snapshot = fixture()
                depth(snapshot)['observed_at'] = (NOW - timedelta(seconds=age)).isoformat()
                self.assertEqual(bool(self.build(snapshot)), usable)
        snapshot = fixture()
        snapshot['updated'] = (NOW - timedelta(days=1)).isoformat()
        self.assertTrue(self.build(snapshot), 'per-market observation determines freshness')
        for invalid in [None, '', 'bad', NOW.replace(tzinfo=None).isoformat()]:
            with self.subTest(observed_at=invalid):
                depth(snapshot)['observed_at'] = invalid
                self.assertEqual(self.build(snapshot), {})
        depth(snapshot).pop('observed_at')
        self.assertEqual(self.build(snapshot), {})

    def test_both_event_starts_must_be_future_same_eastern_date_and_match(self):
        for source, expected, usable in [
                (START, START, True), (START, START + timedelta(minutes=20), True),
                (START, START + timedelta(minutes=20, seconds=1), False),
                (NOW, NOW + timedelta(minutes=10), False),
                (NOW + timedelta(minutes=10), NOW, False),
                (START, START + timedelta(days=1), False),
                (datetime(2026, 10, 29, 3, 55, tzinfo=timezone.utc),
                 datetime(2026, 10, 29, 4, 5, tzinfo=timezone.utc), False),
                (START.replace(tzinfo=None), START, False),
                (START, START.replace(tzinfo=None), False)]:
            with self.subTest(source=source, expected=expected):
                snapshot = fixture()
                snapshot['times'][GAME] = source.isoformat()
                self.assertEqual(bool(build_depth_map(snapshot, {GAME: expected}, now=NOW)), usable)

    def test_ticker_date_is_eastern_game_date_not_utc_date(self):
        self.assertTrue(self.build(), 'Oct 29 UTC start is the Oct 28 Eastern event')
        for event in ['KXNHLGOAL-26OCT27BOSBUF', 'KXNHLGOAL-26OCT29BOSBUF',
                      'KXNHLGOAL-26FEB30BOSBUF', 'KXNHLGOAL-26XXX28BOSBUF']:
            with self.subTest(event=event):
                snapshot = fixture()
                set_identity(depth(snapshot), event + '-BOSDPASTRNAK88-1', event)
                self.assertEqual(self.build(snapshot), {})

    def test_expiry_is_capped_at_earliest_game_start(self):
        snapshot = fixture()
        snapshot['times'][GAME] = (NOW + timedelta(seconds=100)).isoformat()
        expected = NOW + timedelta(seconds=90)
        entry = build_depth_map(snapshot, {GAME: expected}, now=NOW)[GAME][PLAYER]
        self.assertEqual(entry['expires_at'], expected.isoformat())

    def test_exact_game_identity_and_nhl_kalshi_atgs_half_goal_only(self):
        snapshot = fixture()
        self.assertEqual(build_depth_map(snapshot, {'buf @ bos': START}, now=NOW), {})
        for key, value in [('sport', 'nfl'), ('sport', None), ('source', 'novig'), ('source', None)]:
            with self.subTest(key=key, value=value):
                changed = deepcopy(snapshot)
                changed[key] = value
                self.assertEqual(self.build(changed), {})
        entry = depth(snapshot)
        snapshot['depth'][GAME]['atgs'][PLAYER] = {'1.5': entry}
        snapshot['depth'][GAME]['fgs'] = {PLAYER: {'0.5': entry}}
        self.assertEqual(self.build(snapshot), {})
        snapshot = fixture()
        depth(snapshot)['line'] = '1.5'
        self.assertEqual(self.build(snapshot), {})

    def test_market_event_membership_and_outcome_identifiers_are_exact(self):
        changes = [
            {'market_id': ''}, {'market_id': 1}, {'market_id': ' ' + MARKET},
            {'event_id': None}, {'event_id': ''}, {'event_id': []},
            {'event_id': 'KXNHLGOAL-26OCT28NYRNYI'},
            {'outcome_ids': [MARKET + ':no', MARKET + ':yes']},
            {'outcome_ids': [MARKET + ':yes', MARKET + ':yes']},
            {'outcome_ids': [MARKET + ':YES', MARKET + ':NO']},
            {'outcome_ids': ['other:yes', MARKET + ':no']},
            {'outcome_ids': ['', MARKET + ':no']}, {'outcome_ids': [MARKET + ':yes']},
        ]
        for change in changes:
            with self.subTest(change=change):
                snapshot = fixture()
                depth(snapshot).update(change)
                self.assertEqual(self.build(snapshot), {})
        for event, market in [
                ('KXNBAPTS-26OCT28BOSBUF', 'KXNBAPTS-26OCT28BOSBUF-BOSDPASTRNAK88-1'),
                (EVENT, EVENT + 'EXTRA-BOSDPASTRNAK88-1'),
                (EVENT, EVENT),
                (EVENT, EVENT + '-BOSDPASTRNAK88-2')]:
            with self.subTest(event=event, market=market):
                snapshot = fixture()
                set_identity(depth(snapshot), market, event)
                self.assertEqual(self.build(snapshot), {})

    def test_empty_sides_zero_counts_and_one_sided_books_stay_honest(self):
        snapshot = fixture()
        depth(snapshot)['sides'] = [[], [{'probability': '.7', 'contracts': '0.000'}]]
        entry = self.build(snapshot)[GAME][PLAYER]
        self.assertEqual([side['orders'] for side in entry['sides']], [[], []])
        self.assertEqual([side['truncated'] for side in entry['sides']], [False, False])
        depth(snapshot)['sides'] = [[], [{'probability': '.7', 'contracts': '1.25'}]]
        over, under = self.build(snapshot)[GAME][PLAYER]['sides']
        self.assertEqual(over['orders'][0]['contracts'], '1.25')
        self.assertEqual(under['orders'], [])

    def test_duplicate_aggregated_prices_reject_market_instead_of_adding_counts(self):
        for quantities in [('1', '2'), ('0', '2')]:
            for side in [0, 1]:
                with self.subTest(quantities=quantities, side=side):
                    snapshot = fixture()
                    depth(snapshot)['sides'][side] = [
                        {'probability': '.60', 'contracts': quantities[0]},
                        {'probability': '.6', 'contracts': quantities[1]},
                    ]
                    self.assertEqual(self.build(snapshot), {})

    def test_default_hundred_levels_are_sorted_and_truncation_is_explicit(self):
        snapshot = fixture()
        depth(snapshot)['sides'][1] = [
            {'probability': str(Decimal(i) / 1000), 'contracts': '0.01'}
            for i in range(101, 0, -1)
        ]
        side = self.build(snapshot)[GAME][PLAYER]['sides'][0]
        self.assertEqual(len(side['orders']), 100)
        self.assertTrue(side['truncated'])
        self.assertEqual(side['orders'][0]['probability'], '0.999')
        self.assertEqual(side['orders'][-1]['probability'], '0.9')
        self.assertEqual(sum(Decimal(order['contracts']) for order in side['orders']), Decimal('1'))
        side = self.build(snapshot, max_levels=1)[GAME][PLAYER]['sides'][0]
        self.assertEqual(len(side['orders']), 1)
        self.assertTrue(side['truncated'])
        depth(snapshot)['sides'][1].pop(0)
        self.assertFalse(self.build(snapshot)[GAME][PLAYER]['sides'][0]['truncated'])

    def test_invalid_or_duplicate_levels_beyond_display_limit_reject_whole_market(self):
        for last in [{'probability': '.9', 'contracts': '-1'},
                     {'probability': '.500', 'contracts': '2'}]:
            with self.subTest(last=last):
                snapshot = fixture()
                depth(snapshot)['sides'][1] = [{'probability': '.5', 'contracts': '1'}, last]
                self.assertEqual(self.build(snapshot, max_levels=1), {})

    def test_malformed_either_side_rejects_only_the_affected_player_market(self):
        invalid_levels = [None, {}, [None], [{}],
                          [{'probability': '.5', 'contracts': '-1'}],
                          [{'probability': '.5', 'contracts': True}],
                          [{'probability': '.5', 'contracts': 'Infinity'}],
                          [{'probability': '.5', 'contracts': 'NaN'}],
                          [{'probability': '.5', 'contracts': None}]]
        invalid_levels += [[{'probability': price, 'contracts': '1'}]
                           for price in ['0', '1', '-.1', '1.1', 'NaN', 'Infinity', True, None]]
        for levels in invalid_levels:
            for side in [0, 1]:
                with self.subTest(levels=levels, side=side):
                    snapshot = fixture()
                    other = deepcopy(depth(snapshot))
                    set_identity(other, EVENT + '-BUFTTHOMPSON72-1', EVENT)
                    snapshot['depth'][GAME]['atgs']['tage thompson'] = {'0.5': other}
                    depth(snapshot)['sides'][side] = levels
                    self.assertEqual(set(self.build(snapshot)[GAME]), {'tage thompson'})

    def test_invalid_snapshot_shapes_and_parameters_return_empty(self):
        snapshots = [None, [], {}, {**fixture(), 'times': []},
                     {**fixture(), 'depth': []}, {**fixture(), 'depth': {GAME: []}},
                     {**fixture(), 'depth': {GAME: {'atgs': []}}}]
        for snapshot in snapshots:
            with self.subTest(snapshot=snapshot):
                self.assertEqual(build_depth_map(snapshot, {GAME: START}, now=NOW), {})
        for sides in [None, {}, [], [[]], [[], [], []]]:
            with self.subTest(sides=sides):
                snapshot = fixture()
                depth(snapshot)['sides'] = sides
                self.assertEqual(self.build(snapshot), {})
        for game_times in [None, [], {}, {GAME: None}, {GAME: 'bad'}]:
            with self.subTest(game_times=game_times):
                self.assertEqual(build_depth_map(fixture(), game_times, now=NOW), {})
        for kwargs in [{'max_age_seconds': float('nan')}, {'max_age_seconds': float('inf')},
                       {'max_age_seconds': -1}, {'max_age_seconds': 0}, {'max_age_seconds': True},
                       {'max_levels': 0}, {'max_levels': 101}, {'max_levels': True},
                       {'max_levels': 1.5}, {'now': NOW.replace(tzinfo=None)}]:
            with self.subTest(kwargs=kwargs):
                self.assertEqual(build_depth_map(fixture(), {GAME: START}, **{'now': NOW, **kwargs}), {})

    def test_local_loader_handles_missing_invalid_and_valid_json_without_network_or_writes(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch('socket.socket', side_effect=AssertionError('Depth loading must stay local')):
            path = Path(directory) / 'kalshi_depth.json'
            self.assertEqual(load_depth_map({GAME: START}, path, now=NOW), {})
            for raw in (b'{', b'\xff', b'[]'):
                path.write_bytes(raw)
                self.assertEqual(load_depth_map({GAME: START}, path, now=NOW), {})
            original = json.dumps(fixture()).encode()
            path.write_bytes(original)
            self.assertEqual(load_depth_map({GAME: START}, path, now=NOW), self.build())
            self.assertEqual(path.read_bytes(), original)

    def test_default_snapshot_path_is_absolute_and_anchored_at_module(self):
        with patch.object(Path, 'open', autospec=True,
                          return_value=StringIO(json.dumps(fixture()))) as opener:
            self.assertEqual(load_depth_map({GAME: START}, now=NOW), self.build())
        opened = Path(opener.call_args.args[0])
        self.assertTrue(opened.is_absolute())
        self.assertEqual(opened, Path(__file__).resolve().parent / 'static' / 'nhl' / 'kalshi_depth.json')


if __name__ == '__main__':
    unittest.main()
