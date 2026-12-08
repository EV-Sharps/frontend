"""NHL depth preserves side meaning, exact units and schedule freshness."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest

from novig_atgs_depth import build_depth_map, load_depth_map


NOW = datetime(2026, 10, 27, 22, 0, tzinfo=timezone.utc)
START = NOW + timedelta(hours=2)
GAME = 'bos @ buf'
PLAYER = 'david pastrnak'


def fixture():
    entry = {'market_id': 'goals-market', 'event_id': 'bruins-sabres',
             'observed_at': (NOW - timedelta(seconds=30)).isoformat(),
             'outcome_ids': ['score-outcome', 'no-score-outcome'],
             'sides': [
                 [{'probability': '.25', 'contracts': 10000, 'stake_usd': '99999', 'odds': '1'}],
                 [{'probability': '.70', 'contracts': 10000},
                  {'probability': '.60', 'contracts': 20000}],
             ]}
    return {'sport': 'nhl', 'updated': NOW.isoformat(), 'times': {GAME: START.isoformat()},
            'depth': {GAME: {'atgs': {PLAYER: {'0.5': entry}}}}}


def depth(snapshot):
    return snapshot['depth'][GAME]['atgs'][PLAYER]['0.5']


class NovigATGSDepthTests(unittest.TestCase):
    def build(self, snapshot=None, **kwargs):
        return build_depth_map(snapshot or fixture(), {GAME: START}, now=NOW, **kwargs)

    def test_opposite_take_ladder_becomes_resting_interest_with_exact_money(self):
        snapshot = fixture()
        before = deepcopy(snapshot)
        entry = self.build(snapshot)[GAME][PLAYER]
        self.assertEqual(snapshot, before)
        self.assertEqual(entry['schema_version'], 1)
        self.assertEqual((entry['market_id'], entry['event_id']), ('goals-market', 'bruins-sabres'))
        self.assertEqual(entry['updated'], (NOW - timedelta(seconds=30)).isoformat())
        self.assertEqual(entry['expires_at'], (NOW + timedelta(seconds=270)).isoformat())
        over, under = entry['sides']
        self.assertEqual((over['side'], over['label'], over['outcome_id']),
                         ('over', 'To score', 'score-outcome'))
        self.assertEqual(over['orders'], [
            {'probability': '0.4', 'odds': '150', 'stake_usd': '80.00000',
             'opposite_odds': '-150', 'opposite_stake_usd': '120.00000',
             'contracts': 20000, 'payout_usd': '200.00000'},
            {'probability': '0.3', 'odds': '233', 'stake_usd': '30.00000',
             'opposite_odds': '-233', 'opposite_stake_usd': '70.00000',
             'contracts': 10000, 'payout_usd': '100.00000'},
        ])
        self.assertEqual((under['side'], under['label'], under['outcome_id']),
                         ('under', 'Not to score', 'no-score-outcome'))
        self.assertEqual(under['orders'][0], {
            'probability': '0.75', 'odds': '-300', 'stake_usd': '75.00000',
            'opposite_odds': '300', 'opposite_stake_usd': '25.00000',
            'contracts': 10000, 'payout_usd': '100.00000'})
        self.assertEqual(json.loads(json.dumps(entry, allow_nan=False)), entry)

    def test_subcent_contract_costs_are_not_rounded_to_whole_dollars(self):
        snapshot = fixture()
        depth(snapshot)['sides'][1] = [{'probability': '.665', 'contracts': 110}]
        order, = self.build(snapshot)[GAME][PLAYER]['sides'][0]['orders']
        self.assertEqual((order['probability'], order['stake_usd'], order['opposite_stake_usd']),
                         ('0.335', '0.36850', '0.73150'))
        self.assertEqual(order['payout_usd'], '1.10000')

    def test_legacy_observation_fallback_but_present_invalid_timestamp_is_rejected(self):
        snapshot = fixture()
        depth(snapshot).pop('observed_at')
        depth(snapshot).pop('event_id')
        entry = self.build(snapshot)[GAME][PLAYER]
        self.assertEqual(entry['updated'], NOW.isoformat())
        self.assertIsNone(entry['event_id'])
        depth(snapshot)['observed_at'] = None
        self.assertEqual(self.build(snapshot), {})

    def test_freshness_uses_actual_market_observation_with_exact_boundary(self):
        for age, usable in [(0, True), (600, True), (899, True), (900, True), (900.001, False), (-.001, False)]:
            with self.subTest(age=age):
                snapshot = fixture()
                depth(snapshot)['observed_at'] = (NOW - timedelta(seconds=age)).isoformat()
                self.assertEqual(bool(self.build(snapshot)), usable)
        snapshot = fixture()
        snapshot['updated'] = (NOW - timedelta(days=1)).isoformat()
        self.assertTrue(self.build(snapshot), 'fresh per-market time should be authoritative')

    def test_both_event_starts_must_be_future_matching_date_and_within_twenty_minutes(self):
        for source, expected, usable in [
                (START, START, True), (START, START + timedelta(minutes=20), True),
                (START, START + timedelta(minutes=20, seconds=1), False),
                (NOW, NOW + timedelta(minutes=10), False),
                (NOW + timedelta(minutes=10), NOW, False),
                (START, START + timedelta(days=1), False),
                # Close in UTC, but opposite sides of Eastern midnight.
                (datetime(2026, 10, 28, 3, 55, tzinfo=timezone.utc),
                 datetime(2026, 10, 28, 4, 5, tzinfo=timezone.utc), False),
                (START.replace(tzinfo=None), START, False),
                (START, START.replace(tzinfo=None), False)]:
            with self.subTest(source=source, expected=expected):
                snapshot = fixture()
                snapshot['times'][GAME] = source.isoformat()
                result = build_depth_map(snapshot, {GAME: expected}, now=NOW)
                self.assertEqual(bool(result), usable)

    def test_expiry_is_capped_at_earliest_matched_game_start(self):
        snapshot = fixture()
        snapshot['times'][GAME] = (NOW + timedelta(seconds=100)).isoformat()
        expected = NOW + timedelta(seconds=90)
        entry = build_depth_map(snapshot, {GAME: expected}, now=NOW)[GAME][PLAYER]
        self.assertEqual(entry['expires_at'], expected.isoformat())

    def test_exact_game_identity_and_nhl_atgs_half_goal_only(self):
        snapshot = fixture()
        self.assertEqual(build_depth_map(snapshot, {'buf @ bos': START}, now=NOW), {})
        snapshot['sport'] = 'nfl'
        self.assertEqual(self.build(snapshot), {})
        snapshot = fixture()
        entry = depth(snapshot)
        snapshot['depth'][GAME]['atgs'][PLAYER] = {'1.5': entry}
        snapshot['depth'][GAME]['fgs'] = {PLAYER: {'0.5': entry}}
        self.assertEqual(self.build(snapshot), {})

    def test_empty_sides_and_zero_contract_levels_remain_honest(self):
        snapshot = fixture()
        depth(snapshot)['sides'] = [[], [{'probability': '.7', 'contracts': 0}]]
        entry = self.build(snapshot)[GAME][PLAYER]
        self.assertEqual([side['orders'] for side in entry['sides']], [[], []])
        self.assertEqual([side['truncated'] for side in entry['sides']], [False, False])

    def test_grouping_sorting_and_truncation_do_not_inflate_levels(self):
        snapshot = fixture()
        depth(snapshot)['sides'][1] = [
            {'probability': '.7', 'contracts': 100},
            {'probability': '.60', 'contracts': 200},
            {'probability': '.6', 'contracts': 300},
            {'probability': '.5', 'contracts': 0},
        ]
        side = self.build(snapshot, max_levels=1)[GAME][PLAYER]['sides'][0]
        self.assertTrue(side['truncated'])
        self.assertEqual(len(side['orders']), 1)
        self.assertEqual((side['orders'][0]['probability'], side['orders'][0]['contracts']), ('0.4', 500))
        self.assertFalse(self.build(snapshot, max_levels=2)[GAME][PLAYER]['sides'][0]['truncated'])

    def test_bad_levels_or_identifiers_reject_only_the_affected_market(self):
        changes = [
            {'market_id': ''}, {'market_id': 1}, {'event_id': []},
            {'outcome_ids': ['same', 'same']}, {'outcome_ids': ['', 'under']},
            {'outcome_ids': ['over']}, {'sides': [[], None]},
            {'sides': [[{'probability': 'nan', 'contracts': 10}], []]},
            {'sides': [[{'probability': '0', 'contracts': 10}], []]},
            {'sides': [[{'probability': '1', 'contracts': 10}], []]},
            {'sides': [[{'probability': '.5', 'contracts': -1}], []]},
            {'sides': [[{'probability': '.5', 'contracts': '1.1'}], []]},
            {'sides': [[{'probability': '.5', 'contracts': True}], []]},
            {'sides': [[{'probability': '.5', 'contracts': 'Infinity'}], []]},
        ]
        for change in changes:
            with self.subTest(change=change):
                snapshot = fixture()
                snapshot['depth'][GAME]['atgs']['other player'] = deepcopy(snapshot['depth'][GAME]['atgs'][PLAYER])
                depth(snapshot).update(change)
                self.assertEqual(set(self.build(snapshot)[GAME]), {'other player'})

    def test_invalid_snapshot_shapes_and_parameters_return_empty(self):
        for snapshot in [None, [], {}, {'sport': 'nhl', 'depth': []},
                         {**fixture(), 'times': []}, {**fixture(), 'depth': {GAME: []}}]:
            with self.subTest(snapshot=snapshot):
                self.assertEqual(build_depth_map(snapshot, {GAME: START}, now=NOW), {})
        for kwargs in [{'max_age_seconds': float('nan')}, {'max_age_seconds': -1},
                       {'max_levels': 0}, {'max_levels': 21}, {'max_levels': True},
                       {'now': NOW.replace(tzinfo=None)}]:
            with self.subTest(kwargs=kwargs):
                self.assertEqual(build_depth_map(fixture(), {GAME: START}, **{'now': NOW, **kwargs}), {})

    def test_local_loader_handles_missing_invalid_and_valid_json_without_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'novig.json'
            self.assertEqual(load_depth_map({GAME: START}, path, now=NOW), {})
            for raw in (b'{', b'\xff', b'[]'):
                path.write_bytes(raw)
                self.assertEqual(load_depth_map({GAME: START}, path, now=NOW), {})
            original = json.dumps(fixture()).encode()
            path.write_bytes(original)
            self.assertEqual(load_depth_map({GAME: START}, path, now=NOW), self.build())
            self.assertEqual(path.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
