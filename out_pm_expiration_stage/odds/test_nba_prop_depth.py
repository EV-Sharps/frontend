"""Exact player-line identity, money units and real NBA publication regressions."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import nba_prop_depth as depth
import test_nba_career as writer_tests

GAME, PLAYER = writer_tests.GAME, 'test player'
START = writer_tests.START
NOW = START - timedelta(hours=2)


def entry(prop='pts', line='20.5', player=PLAYER, book='kal'):
    orders = [dict(probability='0.4', odds='150', stake_usd='5', opposite_odds='-150',
                   opposite_stake_usd='7.5', payout_usd='12.5', contracts='1250' if book == 'nv' else '12.5')]
    return dict(schema_version=1, player=player, prop=prop, line=line, market_id='market-' + prop,
                event_id='event-1', updated=NOW.isoformat(), expires_at=(NOW + timedelta(seconds=300)).isoformat(),
                starts_at=START.isoformat(), sides=[
                    dict(side='over', label='Over ' + line, outcome_id='over', orders=orders, truncated=False),
                    dict(side='under', label='Under ' + line, outcome_id='under', orders=[], truncated=False)])


def row(prop='pts', line='20.5', player=PLAYER, **kwargs):
    return dict(game=GAME, prop=prop, player=player, handicap=line, under=False, **kwargs)


def payload(rows=None):
    return dict(times={GAME: START.isoformat()}, data=rows if rows is not None else [row()], updated={'fd': NOW.isoformat()})


def sources():
    return {book: {GAME: {prop: {PLAYER: {line: entry(prop, line, book=book)}}
                          for prop, line in [('pts', '20.5'), ('ast', '5.5'), ('reb', '7.5'), ('3ptm', '2.5')]}}
            for book in depth.SOURCES}


def producer_fixture():
    return depth.prepare_nba_prop_depth(payload([row(p, l) for p, l in
        [('pts', '20.5'), ('ast', '5.5'), ('reb', '7.5'), ('3ptm', '2.5')]]), sources=sources(), now=NOW)[1]


class PropDepthTests(unittest.TestCase):
    def test_publishes_exact_supported_lines_once_for_both_sides(self):
        over = row()
        under = dict(over, under=True, handicap='20.500')
        original = payload([over, under, deepcopy(over)])
        before = deepcopy(original)
        compact, detail = depth.prepare_nba_prop_depth(original, sources=sources(), now=NOW)
        self.assertEqual(original, before)
        self.assertEqual(compact['data'], original['data'])
        for book in depth.SOURCES:
            saved = detail['data'][book][GAME]['pts'][PLAYER]
            self.assertEqual(list(saved), ['20.5'])
            self.assertEqual(saved['20.5']['sides'][0]['orders'][0]['stake_usd'], '5')
        self.assertEqual(set(compact['propDepthAvailable'][GAME]['pts'][PLAYER]['20.5']), set(depth.SOURCES))
        self.assertNotIn('orders', json.dumps(compact))

    def test_different_players_props_alternates_and_blurred_rows_never_alias(self):
        rows = [row(line='21.5'), row(player='other player'), row('dd', '.5'),
                row('ast', '20.5'), row('pts', '20.5', blurred=True), row('3ptm', '2.5')]
        compact, detail = depth.prepare_nba_prop_depth(payload(rows), sources=sources(), now=NOW)
        self.assertEqual(set(compact['propDepthAvailable'][GAME]), {'3ptm'})
        self.assertEqual(set(detail['data']['kal'][GAME]), {'3ptm'})

    def test_rejects_malformed_and_cross_market_entries(self):
        mutations = [lambda e: e.update(player='other player'), lambda e: e.update(prop='ast'),
            lambda e: e.update(line='19.5'), lambda e: e.update(schema_version=True),
            lambda e: e['sides'][0].update(side='away'),
            lambda e: e['sides'][0]['orders'][0].update(stake_usd='500'),
            lambda e: e['sides'][0]['orders'][0].update(contracts='99'),
            lambda e: e['sides'][0]['orders'][0].update(probability='NaN'),
            lambda e: e['sides'][1].update(outcome_id='over')]
        for mutate in mutations:
            src = sources()
            mutate(src['kal'][GAME]['pts'][PLAYER]['20.5'])
            compact, detail = depth.prepare_nba_prop_depth(payload(), sources=src, now=NOW)
            self.assertNotIn('kal', compact['propDepthAvailable'][GAME]['pts'][PLAYER]['20.5'])
            self.assertEqual(detail['data']['kal'], {})

    def test_stale_future_started_and_overlong_expiry_rejected(self):
        changes = [dict(updated=(NOW - timedelta(seconds=900)).isoformat()),
            dict(updated=(NOW + timedelta(seconds=1)).isoformat()), dict(expires_at=NOW.isoformat()),
            dict(expires_at=(NOW + timedelta(seconds=301)).isoformat()), dict(starts_at=NOW.isoformat()),
            dict(starts_at=(START + timedelta(minutes=21)).isoformat()),
            dict(starts_at=START.replace(tzinfo=None).isoformat())]
        for change in changes:
            src = sources()
            src['kal'][GAME]['pts'][PLAYER]['20.5'].update(change)
            self.assertEqual(depth.prepare_nba_prop_depth(payload(), sources={'kal': src['kal']}, now=NOW)[1]['data']['kal'], {})
        self.assertEqual(depth.prepare_nba_prop_depth(payload(), sources=sources(), now=START)[0]['propDepthAvailable'], {})

    def test_source_start_tolerance_and_fractional_kalshi_contracts(self):
        src = sources()
        src['kal'][GAME]['pts'][PLAYER]['20.5']['starts_at'] = (START - timedelta(minutes=7)).isoformat()
        _, detail = depth.prepare_nba_prop_depth(payload(), sources=src, now=NOW)
        saved = detail['data']['kal'][GAME]['pts'][PLAYER]['20.5']
        self.assertEqual(saved['sides'][0]['orders'][0]['contracts'], '12.5')
        self.assertEqual(saved['sides'][0]['orders'][0]['payout_usd'], '12.5')

    def test_only_half_point_lines_and_canonical_players(self):
        for handicap in (True, 'nan', '-.5', '20', '0', None, '200.5', '1000.5'):
            self.assertIsNone(depth.row_key(row(line=handicap)))
        self.assertIsNone(depth.row_key(row(player='Test Player')))
        self.assertIsNone(depth.row_key(row(player='prototype')))
        self.assertEqual(depth.row_key(row(line='20.500')), (GAME, 'pts', PLAYER, '20.5'))

    def test_details_are_copied_and_subfeeds_and_free_feed_do_not_leak(self):
        src = sources()
        compact, detail = depth.prepare_nba_prop_depth(payload([row(), row('3ptm', '2.5')]), sources=src, now=NOW)
        detail['data']['kal'][GAME]['pts'][PLAYER]['20.5']['market_id'] = 'changed'
        self.assertNotEqual(src['kal'][GAME]['pts'][PLAYER]['20.5']['market_id'], 'changed')
        threes = depth.restrict_prop_depth(payload([row('3ptm', '2.5')]), compact['propDepthAvailable'])
        self.assertEqual(set(threes['propDepthAvailable'][GAME]), {'3ptm'})
        self.assertNotIn('propDepthAvailable', depth.without_prop_depth(threes))
        self.assertEqual(depth.without_prop_depth(threes)['data'], threes['data'])

    def test_loads_independent_venue_snapshots_and_rejects_wrong_source(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp) / 'static/nba'
            folder.mkdir(parents=True)
            snapshot = dict(schemaVersion=1, source='kalshi', sport='nba', times=payload()['times'], data=sources()['kal'])
            (folder / 'kalshi_props_depth.json').write_text(json.dumps(snapshot), encoding='utf-8')
            (folder / 'novig_props_depth.json').write_text('{bad', encoding='utf-8')
            self.assertEqual(set(depth.load_nba_prop_depth(payload()['times'], root=tmp)), {'kal'})
            snapshot['source'] = 'novig'
            (folder / 'kalshi_props_depth.json').write_text(json.dumps(snapshot), encoding='utf-8')
            self.assertEqual(depth.load_nba_prop_depth(payload()['times'], root=tmp), {})

    def test_alias_matching_requires_unique_scheduled_game_and_start(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp) / 'static/nba'
            folder.mkdir(parents=True)
            raw = sources()['kal'][GAME]
            snapshot = dict(schemaVersion=1, source='kalshi', sport='nba',
                            times={'wsh @ nyk': START.isoformat()}, data={'wsh @ nyk': raw})
            path = folder / 'kalshi_props_depth.json'
            path.write_text(json.dumps(snapshot), encoding='utf-8')
            self.assertIn('was @ ny', depth.load_nba_prop_depth({'was @ ny': START.isoformat()}, root=tmp)['kal'])
            snapshot['data']['was @ ny'] = raw
            snapshot['times']['was @ ny'] = START.isoformat()
            path.write_text(json.dumps(snapshot), encoding='utf-8')
            self.assertEqual(depth.load_nba_prop_depth({'was @ ny': START.isoformat()}, root=tmp)['kal'], {})


class WriterIntegrationTests(unittest.TestCase):
    run_ev = writer_tests.NBACareerTests.run_ev

    def test_actual_writer_publishes_details_first_without_changing_prices_or_analysis(self):
        clock = Mock(wraps=datetime)
        clock.now.return_value = NOW
        source = sources()
        source['kal'][GAME]['dd'] = {PLAYER: {'0.5': entry('dd', '0.5')}}
        with patch.object(depth, 'load_nba_prop_depth', return_value=source), patch.object(depth, 'datetime', clock):
            rows, feeds = self.run_ev(props={'pts': ['20.5', '21.5'], '3ptm': ['2.5'], 'dd': ['0.5']})
        names = list(feeds)
        self.assertLess(names.index('nba_props_depth'), names.index('nba'))
        self.assertEqual(set(feeds['nba']['propDepthAvailable'][GAME]), {'pts', '3ptm', 'dd'})
        self.assertEqual(set(feeds['nba']['propDepthAvailable'][GAME]['dd'][PLAYER]['0.5']), {'kal'})
        self.assertEqual(set(feeds['pts']['propDepthAvailable'][GAME]), {'pts'})
        self.assertEqual(set(feeds['threes']['propDepthAvailable'][GAME]), {'3ptm'})
        for name in ('nba_free', 'pts_free', 'threes_free'):
            self.assertNotIn('propDepthAvailable', feeds[name])
        for value in self.compact_rows.values():
            self.assertNotIn('orders', value)
        for value in rows.values():
            self.assertEqual(value['bookOdds'], {'dk': '120/-140', 'fd': '125/-145', 'mgm': '130/-150'})


if __name__ == '__main__':
    unittest.main()
