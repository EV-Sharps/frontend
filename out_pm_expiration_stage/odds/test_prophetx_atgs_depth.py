"""ProphetX must size from executable dollars, preserving sides and freshness."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from pathlib import Path
import tempfile
import unittest

from prophetx_atgs_depth import build_depth_map, load_depth_map, _resting_orders

NOW = datetime(2026, 10, 28, 17, tzinfo=timezone.utc)
GAME = 'edm @ utah'
START = (NOW + timedelta(hours=6)).isoformat()


def fixture():
    return dict(schema_version=1, sport='nhl', source='prophetx', date='2026-10-28',
                times={GAME: START}, depth={GAME: {'atgs': {'leon draisaitl': {'0.5': dict(
                    line='0.5', market_id='1700082200', event_id='1704703224',
                    outcome_ids=['yes-id', 'no-id'], observed_at=NOW.isoformat(), sides=[
                        [dict(odds='-121', probability='0.5475113122171946', stake_usd='121', stake='9999'),
                         dict(odds='-122', stake_usd='159.22')],
                        [dict(odds='-350', stake_usd='210')]])}}}})


class DepthTests(unittest.TestCase):
    def build(self, snapshot=None, **kwargs):
        return build_depth_map(snapshot if snapshot is not None else fixture(), {GAME: START}, now=NOW, **kwargs)

    def test_real_quote_uses_available_value_and_flips_resting_sides(self):
        snapshot = fixture()
        before = deepcopy(snapshot)
        entry = self.build(snapshot)[GAME]['leon draisaitl']
        self.assertEqual(entry['sides'][0]['orders'][0]['stake_usd'], '60')
        no = entry['sides'][1]['orders'][0]
        self.assertEqual(no['opposite_stake_usd'], '121')
        self.assertEqual(no['stake_usd'], '100')
        self.assertEqual(no['payout_usd'], '221')
        self.assertEqual(no['odds'], '121')
        self.assertEqual(no['opposite_odds'], '-121')
        self.assertNotIn('contracts', no)
        self.assertEqual(entry['expires_at'], (NOW + timedelta(minutes=15)).isoformat())
        self.assertEqual(before, snapshot)

    def test_positive_prices_even_money_fractional_stakes_and_truncation(self):
        orders, truncated = _resting_orders([dict(odds='300', stake_usd='100'), dict(odds='-100', stake_usd='0.29'), dict(odds='200', stake_usd='0')], 1)
        self.assertTrue(truncated)
        self.assertEqual(orders[0]['stake_usd'], '300')
        self.assertEqual(orders[0]['opposite_stake_usd'], '100')
        self.assertEqual(orders[0]['payout_usd'], '400')
        self.assertEqual(orders[0]['odds'], '-300')
        orders, truncated = _resting_orders([dict(odds='-100', stake_usd='0.29')], 100)
        self.assertFalse(truncated)
        self.assertEqual(orders[0]['stake_usd'], '0.29')
        self.assertEqual(orders[0]['odds'], '100')

    def test_source_original_stake_never_substitutes_missing_value(self):
        snapshot=fixture()
        snapshot['depth'][GAME]['atgs']['leon draisaitl']['0.5']['sides'][0] = [dict(odds='200', stake='100', quantity='100')]
        self.assertEqual(self.build(snapshot), {})

    def test_depth_outlives_ten_minute_refresh_and_expires_from_original_observation(self):
        for age, usable in [(600, True), (899, True), (901, False)]:
            with self.subTest(age=age):
                snapshot = fixture()
                snapshot['depth'][GAME]['atgs']['leon draisaitl']['0.5']['observed_at'] = (NOW - timedelta(seconds=age)).isoformat()
                result = self.build(snapshot)
                self.assertEqual(bool(result), usable)
                if usable:
                    self.assertEqual(result[GAME]['leon draisaitl']['expires_at'],
                                     (NOW + timedelta(seconds=900 - age)).isoformat())

    def test_invalid_market_is_rejected(self):
        for field, value in [('line', '1.5'), ('outcome_ids', ['same', 'same']), ('outcome_ids', [True, 'no']),
                             ('market_id', ''), ('sides', [[], None]), ('observed_at', '2026-10-28T17:00:00'),
                             ('observed_at', (NOW + timedelta(seconds=1)).isoformat()),
                             ('observed_at', (NOW - timedelta(minutes=16)).isoformat())]:
            with self.subTest(field=field, value=value):
                snapshot=fixture()
                snapshot['depth'][GAME]['atgs']['leon draisaitl']['0.5'][field] = value
                self.assertEqual(self.build(snapshot), {})

    def test_invalid_prices_and_amounts_or_duplicate_levels_rejected(self):
        for odds, stake in [('99', '10'), ('NaN','1'), ('300', '-1'), ('300', True), ('300', 'Infinity')]:
            with self.subTest(odds=odds, stake=stake), self.assertRaises((ValueError, ArithmeticError)):
                _resting_orders([dict(odds=odds, stake_usd=stake)], 100)
        with self.assertRaises(ValueError):
            _resting_orders([dict(odds='100', stake_usd='1'), dict(odds='-100', stake_usd='2')], 100)

    def test_wrong_sport_source_date_start_or_schema_fail_closed(self):
        for key,value in [('sport','nba'), ('source','kalshi'), ('schema_version',2), ('date','2026-10-27'),
                          ('times',{GAME:(NOW-timedelta(seconds=1)).isoformat()}),
                          ('times',{GAME:(NOW+timedelta(hours=7)).isoformat()})]:
            with self.subTest(key=key):
                snapshot=fixture(); snapshot[key]=value
                self.assertEqual(self.build(snapshot), {})
        self.assertEqual(build_depth_map(fixture(), {}, now=NOW), {})

    def test_zero_sides_empty_and_no_network_loading(self):
        snapshot=fixture()
        snapshot['depth'][GAME]['atgs']['leon draisaitl']['0.5']['sides'] = [[],[]]
        self.assertEqual(self.build(snapshot)[GAME]['leon draisaitl']['sides'][0]['orders'], [])
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'depth.json'
            self.assertEqual(load_depth_map({GAME:START},path,now=NOW), {})
            path.write_text(json.dumps(fixture()))
            self.assertEqual(load_depth_map({GAME:START},path,now=NOW), self.build())
            path.write_text('broken json')
            self.assertEqual(load_depth_map({GAME:START},path,now=NOW), {})


if __name__ == '__main__':
    unittest.main()
