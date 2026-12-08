"""Sharp Money reports resting support without confusing it with taker risk."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
import unittest

from sharp_money import build_report, observe_report


NOW = datetime(2026, 10, 28, 22, 0, tzinfo=timezone.utc)
START = NOW + timedelta(hours=2)
GAME = 'sea @ van'
PLAYER = 'ryan winterton'
PROPS = {'nhl': 'atgs', 'mlb': 'hr', 'nfl': 'attd'}


def level(probability='0.12', payout='1000'):
    """The displayed NO price is backed by risk on the resting YES order."""
    probability, payout = Decimal(probability), Decimal(payout)
    odds = (100 * (1 - probability) / probability if probability <= Decimal('.5')
            else -100 * probability / (1 - probability))
    return {'probability': str(probability), 'odds': str(odds),
            'stake_usd': str(payout * probability),
            'opposite_stake_usd': str(payout * (1 - probability)),
            'opposite_odds': str(-odds), 'payout_usd': str(payout)}


def entry(over=None, under=None, **changes):
    value = {'schema_version': 1, 'market_id': 'synthetic-scorer-market',
             'updated': (NOW - timedelta(seconds=30)).isoformat(),
             'expires_at': (NOW + timedelta(seconds=270)).isoformat(),
             'starts_at': START.isoformat(),
             'sides': [{'side': 'over', 'orders': [level()] if over is None else over},
                       {'side': 'under', 'orders': [] if under is None else under}]}
    value.update(changes)
    return value


def fixture(sport='nhl', prices=None):
    prices = {'fd': '800/-1200'} if prices is None else prices
    row = {'game': GAME, 'player': PLAYER, 'prop': PROPS[sport],
           'handicap': '0.5', 'under': False, 'dt': '2026-10-28',
           'bookOdds': deepcopy(prices),
           'links': {book: 'https://example.test/' + book for book in prices}}
    feed = {'updated': {book: NOW.isoformat() for book in prices},
            'times': {GAME: START.isoformat()}, 'data': [row]}
    return {sport: feed}, {sport: {'kal': {GAME: {PLAYER: entry()}}}}


def number(value):
    return float(Decimal(str(value)))


class SharpMoneyReportTests(unittest.TestCase):
    def report(self, feeds=None, depths=None, **kwargs):
        if feeds is None or depths is None:
            feeds, depths = fixture()
        return build_report(feeds, depths, now=kwargs.pop('now', NOW), **kwargs)

    def only_offer(self, report):
        self.assertEqual(len(report['data']), 1)
        self.assertEqual(len(report['data'][0]['offers']), 1)
        return report['data'][0], report['data'][0]['offers'][0]

    def test_winterton_800_counts_12_percent_bid_but_not_11_percent_bid(self):
        feeds, depths = fixture()
        depths['nhl']['kal'][GAME][PLAYER] = entry(over=[level('.12'), level('.11')])
        row, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual((row['sport'], row['prop'], row['game'], row['player'], row['side']),
                         ('nhl', 'atgs', GAME, PLAYER, 'over'))
        self.assertEqual(number(row['line']), .5)
        self.assertEqual(datetime.fromisoformat(row['startsAt'].replace('Z', '+00:00')), START)
        self.assertEqual(offer['book'], 'fd')
        self.assertEqual(number(offer['odds']), 800)
        self.assertEqual(offer['url'], 'https://example.test/fd')
        self.assertAlmostEqual(number(offer['supportStake']), 120)
        self.assertAlmostEqual(number(offer['oppositeStake']), 880)
        self.assertAlmostEqual(number(offer['weightedOdds']), 733.3333333333, places=3)
        self.assertAlmostEqual(number(offer['priceAdvantagePct']), 8, places=3)
        self.assertEqual([venue['book'] for venue in offer['venues']], ['kal'])
        self.assertEqual(offer['venues'][0]['levels'], 1)

    def test_equal_price_has_no_edge_and_is_not_support(self):
        feeds, depths = fixture(prices={'fd': '400'})
        depths['nhl']['kal'][GAME][PLAYER] = entry(over=[level('.2'), level('.19')])
        self.assertEqual(self.report(feeds, depths)['data'], [])

    def test_only_qualifying_risk_is_summed_and_weighting_uses_total_payout(self):
        feeds, depths = fixture()
        depths['nhl']['kal'][GAME][PLAYER] = entry(over=[level('.12'), level('.2'), level('.10', '100000')])
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertAlmostEqual(number(offer['supportStake']), 320)
        self.assertAlmostEqual(number(offer['oppositeStake']), 1680)
        self.assertAlmostEqual(number(offer['weightedOdds']), 525, places=3)
        self.assertAlmostEqual(number(offer['priceAdvantagePct']), 44, places=3)
        self.assertEqual(offer['venues'][0]['levels'], 2)

    def test_three_venues_combine_explicitly_without_duplicate_feed_rows(self):
        feeds, depths = fixture()
        feeds['nhl']['data'] += [deepcopy(feeds['nhl']['data'][0]),
                               dict(deepcopy(feeds['nhl']['data'][0]), under=True)]
        depths['nhl']['nv'] = {GAME: {PLAYER: entry(over=[level('.2')])}}
        depths['nhl']['px'] = {GAME: {PLAYER: entry(over=[level('.15')])}}
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual({venue['book'] for venue in offer['venues']}, {'kal', 'nv', 'px'})
        self.assertAlmostEqual(number(offer['supportStake']), 470)
        self.assertAlmostEqual(number(offer['oppositeStake']), 2530)

    def test_offers_qualify_independently_for_each_sportsbook(self):
        feeds, depths = fixture(prices={'fd': '800', 'dk': '700', 'mgm': '600'})
        depths['nhl']['kal'][GAME][PLAYER] = entry(over=[level('.12'), level('.13')])
        row, = self.report(feeds, depths)['data']
        offers = {offer['book']: offer for offer in row['offers']}
        self.assertEqual(set(offers), {'fd', 'dk'})
        self.assertAlmostEqual(number(offers['fd']['supportStake']), 250)
        self.assertAlmostEqual(number(offers['dk']['supportStake']), 130)
        self.assertEqual(offers['dk']['url'], 'https://example.test/dk')

    def test_reference_and_exchange_prices_are_not_betting_offers(self):
        feeds, depths = fixture(prices={book: '800' for book in ('pn', 'circa', 'nv', 'kal', 'px', 'fd')})
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual(offer['book'], 'fd')

    def test_conflicting_duplicate_prices_fail_closed_for_only_that_book(self):
        feeds, depths = fixture(prices={'fd': '800', 'dk': '800'})
        changed = deepcopy(feeds['nhl']['data'][0])
        changed['bookOdds']['fd'] = '900'
        feeds['nhl']['data'].append(changed)
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual(offer['book'], 'dk')
        self.assertAlmostEqual(number(offer['supportStake']), 120)

    def test_both_explicit_prices_produce_at_most_one_row_per_side(self):
        feeds, depths = fixture(prices={'fd': '800/-700'})
        feeds['nhl']['data'].append(dict(deepcopy(feeds['nhl']['data'][0]), under=True))
        depths['nhl']['kal'][GAME][PLAYER] = entry(under=[level('.9')])
        rows = self.report(feeds, depths)['data']
        self.assertEqual(len(rows), 2)
        self.assertEqual({row['side'] for row in rows}, {'over', 'under'})
        self.assertEqual(len({row['id'] for row in rows}), 2)
        under = next(row for row in rows if row['side'] == 'under')
        self.assertEqual(number(under['offers'][0]['odds']), -700)
        self.assertAlmostEqual(number(under['offers'][0]['supportStake']), 900)

    def test_single_price_does_not_fabricate_an_under_offer(self):
        feeds, depths = fixture(prices={'fd': '800'})
        depths['nhl']['kal'][GAME][PLAYER] = entry(under=[level('.9')])
        rows = self.report(feeds, depths)['data']
        self.assertEqual([row['side'] for row in rows], ['over'])

    def test_one_sided_depth_does_not_invent_the_other_side(self):
        feeds, depths = fixture(prices={'fd': '800/-700'})
        depths['nhl']['kal'][GAME][PLAYER] = entry(over=[], under=[level('.9')])
        rows = self.report(feeds, depths)['data']
        self.assertEqual([row['side'] for row in rows], ['under'])

    def test_each_sport_accepts_only_its_scorer_half_line(self):
        for sport in PROPS:
            with self.subTest(sport=sport):
                feeds, depths = fixture(sport)
                row, _ = self.only_offer(self.report(feeds, depths))
                self.assertEqual((row['sport'], row['prop']), (sport, PROPS[sport]))
                for changes in ({'prop': 'ftd'}, {'prop': 'pts'}, {'handicap': '1.5'}, {'handicap': True}):
                    bad = deepcopy(feeds)
                    bad[sport]['data'][0].update(changes)
                    self.assertEqual(self.report(bad, depths)['data'], [])

    def test_row_ids_separate_sports_games_and_sides_and_are_stable(self):
        feeds, depths = {}, {}
        for sport in PROPS:
            one_feed, one_depth = fixture(sport)
            feeds.update(one_feed)
            depths.update(one_depth)
        first = self.report(feeds, depths)
        self.assertEqual(len(first['data']), 3)
        self.assertEqual(len({row['id'] for row in first['data']}), 3)
        second = self.report(dict(reversed(list(feeds.items()))), dict(reversed(list(depths.items()))))
        self.assertEqual({row['id'] for row in first['data']}, {row['id'] for row in second['data']})

    def test_mlb_doubleheader_games_remain_distinct(self):
        feeds, depths = fixture('mlb')
        second_game = 'sea-gm2 @ van-gm2'
        second_start = START + timedelta(hours=3)
        second_row = dict(deepcopy(feeds['mlb']['data'][0]), game=second_game)
        feeds['mlb']['data'].append(second_row)
        feeds['mlb']['times'][second_game] = second_start.isoformat()
        depths['mlb']['kal'][second_game] = {PLAYER: entry(starts_at=second_start.isoformat())}
        rows = self.report(feeds, depths)['data']
        self.assertEqual({row['game'] for row in rows}, {GAME, second_game})
        self.assertEqual(len({row['id'] for row in rows}), 2)

    def test_all_exchange_depth_lasts_fifteen_minutes_while_book_prices_still_expire_at_five(self):
        for venue in ('nv', 'kal', 'px'):
            with self.subTest(venue=venue):
                feeds, depths = fixture()
                original = depths['nhl']['kal'][GAME][PLAYER]
                original.update(updated=(NOW - timedelta(minutes=14)).isoformat(),
                                expires_at=(NOW + timedelta(minutes=1)).isoformat())
                depths['nhl'] = {venue: {GAME: {PLAYER: original}}}
                _, offer = self.only_offer(self.report(feeds, depths))
                self.assertEqual(offer['venues'][0]['updated'], original['updated'])
                self.assertEqual(offer['expiresAt'], original['expires_at'])
                original['updated'] = (NOW - timedelta(minutes=15)).isoformat()
                self.assertFalse(self.report(feeds, depths)['data'])

    def test_quote_freshness_is_per_book_with_strict_future_rejection(self):
        for age, expected in [(0, True), (299, True), (300, False), (300.001, False), (-.001, False)]:
            with self.subTest(age=age):
                feeds, depths = fixture(prices={'fd': '800', 'dk': '800'})
                feeds['nhl']['updated']['fd'] = (NOW - timedelta(seconds=age)).isoformat()
                row, = self.report(feeds, depths)['data']
                self.assertEqual({offer['book'] for offer in row['offers']}, {'dk', 'fd'} if expected else {'dk'})

    def test_missing_invalid_or_naive_book_timestamp_fails_closed(self):
        for stamp in (None, '', 'bad', NOW.replace(tzinfo=None).isoformat()):
            with self.subTest(stamp=stamp):
                feeds, depths = fixture()
                feeds['nhl']['updated']['fd'] = stamp
                self.assertEqual(self.report(feeds, depths)['data'], [])
        feeds, depths = fixture()
        feeds['nhl']['updated'].pop('fd')
        self.assertEqual(self.report(feeds, depths)['data'], [])

    def test_offer_expiry_never_outlives_book_quote_depth_or_game(self):
        feeds, depths = fixture()
        feeds['nhl']['updated']['fd'] = (NOW - timedelta(seconds=290)).isoformat()
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual(datetime.fromisoformat(offer['expiresAt']), NOW + timedelta(seconds=10))
        feeds['nhl']['updated']['fd'] = NOW.isoformat()
        depths['nhl']['kal'][GAME][PLAYER]['expires_at'] = (NOW + timedelta(seconds=20)).isoformat()
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual(datetime.fromisoformat(offer['expiresAt']), NOW + timedelta(seconds=20))
        near_start = NOW + timedelta(seconds=15)
        feeds['nhl']['times'][GAME] = near_start.isoformat()
        depths['nhl']['kal'][GAME][PLAYER].update(starts_at=near_start.isoformat(), expires_at=near_start.isoformat())
        _, offer = self.only_offer(self.report(feeds, depths))
        self.assertEqual(datetime.fromisoformat(offer['expiresAt']), near_start)

    def test_expired_or_future_venue_does_not_hide_fresh_other_venue(self):
        invalids = [{'expires_at': NOW.isoformat()},
                    {'updated': (NOW + timedelta(milliseconds=1)).isoformat()},
                    {'updated': (NOW - timedelta(seconds=901)).isoformat()},
                    {'starts_at': (START + timedelta(minutes=21)).isoformat()},
                    {'starts_at': (START + timedelta(days=1)).isoformat()},
                    {'schema_version': True}, {'market_id': ''}]
        for changes in invalids:
            with self.subTest(changes=changes):
                feeds, depths = fixture()
                depths['nhl']['nv'] = {GAME: {PLAYER: entry(over=[level('.2')])}}
                depths['nhl']['kal'][GAME][PLAYER].update(changes)
                _, offer = self.only_offer(self.report(feeds, depths))
                self.assertEqual([venue['book'] for venue in offer['venues']], ['nv'])
                self.assertAlmostEqual(number(offer['supportStake']), 200)

    def test_start_must_be_future_and_match_depth_on_eastern_game_day(self):
        for stamp in (None, '', 'bad', START.replace(tzinfo=None).isoformat(),
                      NOW.isoformat(), (NOW - timedelta(seconds=1)).isoformat(),
                      (START + timedelta(days=1)).isoformat()):
            with self.subTest(stamp=stamp):
                feeds, depths = fixture()
                feeds['nhl']['times'][GAME] = stamp
                self.assertEqual(self.report(feeds, depths)['data'], [])

    def test_explicit_row_dates_must_match_eastern_not_utc_start_date(self):
        feeds, depths = fixture()
        self.assertTrue(self.report(feeds, depths)['data'])  # START is Oct 29 UTC / Oct 28 Eastern.
        for field in ('dt', 'date'):
            with self.subTest(field=field):
                bad = deepcopy(feeds)
                bad['nhl']['data'][0][field] = '2026-10-29'
                self.assertEqual(self.report(bad, depths)['data'], [])

    def test_reversed_game_wrong_player_and_wrong_sport_never_join(self):
        feeds, depths = fixture()
        for bad in ({'nhl': {'kal': {'van @ sea': {PLAYER: entry()}}}},
                    {'nhl': {'kal': {GAME: {'another player': entry()}}}},
                    {'mlb': deepcopy(depths['nhl'])}):
            with self.subTest(depths=bad):
                self.assertEqual(self.report(feeds, bad)['data'], [])

    def test_invalid_numeric_levels_do_not_leak_nonfinite_or_negative_money(self):
        for field, values in [('probability', ['NaN', 'Infinity', '0', '1', '-.1', True]),
                              ('stake_usd', ['NaN', 'Infinity', '-1', '0', True]),
                              ('opposite_stake_usd', ['NaN', 'Infinity', '-1', True])]:
            for value in values:
                with self.subTest(field=field, value=value):
                    feeds, depths = fixture()
                    depths['nhl']['kal'][GAME][PLAYER]['sides'][0]['orders'][0][field] = value
                    self.assertEqual(self.report(feeds, depths)['data'], [])

    def test_invalid_sportsbook_prices_are_not_offers(self):
        for odds in ('0', '99', '-99', 'NaN', 'Infinity', '', None, True):
            with self.subTest(odds=odds):
                feeds, depths = fixture(prices={'fd': odds})
                self.assertEqual(self.report(feeds, depths)['data'], [])

    def test_inconsistent_counterparty_units_are_not_treated_as_probability(self):
        feeds, depths = fixture()
        depths['nhl']['kal'][GAME][PLAYER]['sides'][0]['orders'][0]['opposite_stake_usd'] = '8800'
        self.assertEqual(self.report(feeds, depths)['data'], [])

    def test_subprecision_liquidity_cannot_crash_or_create_zero_dollar_support(self):
        for payout in ('.000001', '.0000001'):
            with self.subTest(payout=payout):
                feeds, depths = fixture()
                depths['nhl']['kal'][GAME][PLAYER] = entry(over=[level('.12', payout)])
                self.assertEqual(self.report(feeds, depths)['data'], [])
                depths['nhl']['nv'] = {GAME: {PLAYER: entry()}}
                _, offer = self.only_offer(self.report(feeds, depths))
                self.assertAlmostEqual(number(offer['supportStake']), 120)
                self.assertEqual([venue['book'] for venue in offer['venues']], ['nv'])

    def test_build_does_not_mutate_inputs_and_emits_finite_json(self):
        feeds, depths = fixture()
        original = deepcopy((feeds, depths))
        report = self.report(feeds, depths)
        self.assertEqual((feeds, depths), original)
        self.assertEqual(json.loads(json.dumps(report, allow_nan=False)), report)
        self.assertEqual(self.report({}, {})['data'], [])


class SharpMoneyHistoryTests(unittest.TestCase):
    def capture(self, feeds, depths, state, now=NOW):
        report = build_report(feeds, depths, now=now)
        new_state = observe_report(report, state, now=now)
        return report, new_state

    def history(self, report, book='fd'):
        row, = report['data']
        return next(offer['history'] for offer in row['offers'] if offer['book'] == book)

    def test_first_observation_and_repeated_latest_snapshot_do_not_count_as_new_money(self):
        feeds, depths = fixture()
        original_state = {}
        report, state = self.capture(feeds, depths, original_state)
        first = deepcopy(self.history(report))
        self.assertEqual(original_state, {})
        self.assertEqual(first['observations'], 1)
        self.assertEqual(len(first['points']), 1)
        before = deepcopy(state)
        report, second = self.capture(feeds, depths, state, NOW + timedelta(seconds=10))
        self.assertEqual(state, before)
        self.assertIsNot(second, state)
        self.assertEqual(self.history(report)['observations'], 1)
        self.assertEqual(len(self.history(report)['points']), 1)
        self.assertEqual(self.history(report)['firstSeen'], first['firstSeen'])

    def test_sportsbook_timestamp_refresh_does_not_increment_depth_observations(self):
        feeds, depths = fixture()
        _, state = self.capture(feeds, depths, {})
        feeds['nhl']['updated']['fd'] = (NOW + timedelta(seconds=10)).isoformat()
        report, _ = self.capture(feeds, depths, state, NOW + timedelta(seconds=10))
        self.assertEqual(self.history(report)['observations'], 1)
        self.assertEqual(len(self.history(report)['points']), 1)

    def test_actual_price_change_adds_point_but_not_a_new_depth_capture(self):
        feeds, depths = fixture()
        _, state = self.capture(feeds, depths, {})
        feeds['nhl']['data'][0]['bookOdds']['fd'] = '900/-1200'
        report, _ = self.capture(feeds, depths, state, NOW + timedelta(seconds=10))
        history = self.history(report)
        self.assertEqual(history['observations'], 1)
        self.assertEqual(len(history['points']), 2)
        self.assertEqual(number(history['firstOdds']), 800)
        self.assertEqual(number(history['firstSupportStake']), 120)

    def test_new_venue_snapshot_increments_observation_even_with_unchanged_sizes(self):
        feeds, depths = fixture()
        _, state = self.capture(feeds, depths, {})
        later = NOW + timedelta(seconds=20)
        depths['nhl']['kal'][GAME][PLAYER]['updated'] = later.isoformat()
        depths['nhl']['kal'][GAME][PLAYER]['expires_at'] = (later + timedelta(seconds=300)).isoformat()
        report, _ = self.capture(feeds, depths, state, later)
        self.assertEqual(self.history(report)['observations'], 2)
        self.assertEqual(len(self.history(report)['points']), 2)

    def test_replayed_older_depth_does_not_count_again_or_replace_latest_version(self):
        feeds, depths = fixture()
        old_depths = deepcopy(depths)
        first, state = self.capture(feeds, depths, {})
        first_history = deepcopy(self.history(first))
        later = NOW + timedelta(seconds=20)
        depths['nhl']['kal'][GAME][PLAYER]['updated'] = later.isoformat()
        depths['nhl']['kal'][GAME][PLAYER]['expires_at'] = (later + timedelta(seconds=300)).isoformat()
        _, state = self.capture(feeds, depths, state, later)
        replay, state = self.capture(feeds, old_depths, state, later + timedelta(seconds=1))
        self.assertEqual(self.history(replay)['observations'], 2)
        self.assertEqual(len(self.history(replay)['points']), 2)
        latest, _ = self.capture(feeds, depths, state, later + timedelta(seconds=2))
        self.assertEqual(self.history(latest)['observations'], 2)
        self.assertEqual(self.history(latest)['firstOdds'], first_history['firstOdds'])
        self.assertEqual(self.history(latest)['firstSeen'], first_history['firstSeen'])

    def test_history_keeps_first_observation_when_chart_points_are_bounded(self):
        feeds, depths = fixture()
        state = {}
        for index in range(125):
            observed = NOW + timedelta(seconds=index)
            depths['nhl']['kal'][GAME][PLAYER]['updated'] = observed.isoformat()
            depths['nhl']['kal'][GAME][PLAYER]['expires_at'] = (observed + timedelta(seconds=300)).isoformat()
            report, state = self.capture(feeds, depths, state, observed)
        history = self.history(report)
        self.assertEqual(history['observations'], 125)
        self.assertEqual(len(history['points']), 120)
        self.assertEqual(datetime.fromisoformat(history['firstSeen']), NOW)
        self.assertEqual(number(history['firstOdds']), 800)
        self.assertEqual(number(history['firstSupportStake']), 120)

    def test_offer_histories_do_not_cross_books(self):
        feeds, depths = fixture(prices={'fd': '800', 'dk': '800'})
        report, state = self.capture(feeds, depths, {})
        self.assertEqual(self.history(report, 'fd')['observations'], 1)
        self.assertEqual(self.history(report, 'dk')['observations'], 1)
        feeds['nhl']['data'][0]['bookOdds']['fd'] = '900'
        report, _ = self.capture(feeds, depths, state, NOW + timedelta(seconds=10))
        self.assertEqual(len(self.history(report, 'fd')['points']), 2)
        self.assertEqual(len(self.history(report, 'dk')['points']), 1)


if __name__ == '__main__':
    unittest.main()
