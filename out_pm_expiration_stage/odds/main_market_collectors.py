"""Public, scheduled full-game Kalshi / ProphetX main-market depth.

Anonymous GETs only. Output uses RESTING stake, not executable opposite cash.
Integer/push lines, period markets and three-way outcomes are excluded. Kalshi
NFL moneylines are excluded because NO(team wins) can include a tied game.
Public semantics: https://docs.kalshi.com/getting_started/orderbook_responses
and https://docs.prophetx.co/docs/websocket-events .
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from collections.abc import Mapping
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import json
import math
from pathlib import Path
import re
import time

import requests

from kalshi_atgs import _GuardedPublicClient, _team as scorer_team, ZONE
from kalshi_atgs_depth import _resting_orders as kalshi_orders, _stamp
from kalshi_depth import buy_levels
from kalshi_orderbook import MONTHS, ticker_value
from novig_orderbook import write_report
from prophetx_atgs_depth import _resting_orders as prophetx_orders
from prophetx_orderbook import PublicClient as ProphetXClient, numeric_id, decimal_value, plain
from depth_request_pacing import PROPHETX_REFRESH_BUDGET_SECONDS

ROOT = Path(__file__).resolve().parent
SPORTS = ('nhl', 'nba', 'nfl', 'mlb')
PROPS = ('ml', 'spread', 'total', 'away_total', 'home_total')
TOURNAMENTS = {'nhl': 234, 'nba': 132, 'nfl': 31, 'mlb': 109}
SPORT_KEYS = {'nhl': 'icehockey_nhl', 'nba': 'basketball_nba',
              'nfl': 'americanfootball_nfl', 'mlb': 'baseball_mlb'}
NBA_TEAMS = dict(zip(
    'atl bos bkn cha chi cle dal den det gs hou ind lac lal mem mia mil min no ny okc orl phi phx por sac sa tor utah was'.split(),
    ('Atlanta Hawks|Boston Celtics|Brooklyn Nets|Charlotte Hornets|Chicago Bulls|Cleveland Cavaliers|'
     'Dallas Mavericks|Denver Nuggets|Detroit Pistons|Golden State Warriors|Houston Rockets|Indiana Pacers|'
     'Los Angeles Clippers|Los Angeles Lakers|Memphis Grizzlies|Miami Heat|Milwaukee Bucks|Minnesota Timberwolves|'
     'New Orleans Pelicans|New York Knicks|Oklahoma City Thunder|Orlando Magic|Philadelphia 76ers|Phoenix Suns|'
     'Portland Trail Blazers|Sacramento Kings|San Antonio Spurs|Toronto Raptors|Utah Jazz|Washington Wizards').lower().split('|')))
NBA_ALIASES = {'brk': 'bkn', 'nyk': 'ny', 'nop': 'no', 'gsw': 'gs', 'sas': 'sa',
               'uta': 'utah', 'wsh': 'was', 'pho': 'phx', 'la clippers': 'lac'}


def team(value, sport):
    if sport != 'nba':
        return scorer_team(value, sport)
    key = ' '.join(str(value).lower().replace('.', '').split())
    return ({**{name: code for code, name in NBA_TEAMS.items()},
             **{code: code for code in NBA_TEAMS}, **NBA_ALIASES}).get(key)


def canonical_line(value):
    return plain(decimal_value(value, 'line'))


def canonical_game(value, sport):
    if not isinstance(value, str) or value.count(' @ ') != 1:
        return None
    parts = value.lower().split(' @ ')
    suffixes = [part.endswith('-gm2') for part in parts]
    if suffixes[0] != suffixes[1]:
        return None
    codes = [team(part.removesuffix('-gm2'), sport) for part in parts]
    if not all(codes) or codes[0] == codes[1]:
        return None
    return ' @ '.join(code + ('-gm2' if suffixes[0] else '') for code in codes)


def half_line(value):
    number = decimal_value(value, 'line')
    if abs(number) % 1 != Decimal('.5') or abs(number) > 1000:
        raise ValueError('Only half-point lines have compatible binary settlement')
    return plain(number)


def schedule_times(schedule, sport, day, now, end_date=None):
    """Use dated schedules, retaining game-one identity after it has started."""
    if sport not in SPORTS or not isinstance(schedule, list):
        raise ValueError('Unsupported main-market schedule')
    first = date.fromisoformat(day)
    last = date.fromisoformat(end_date) if end_date else first + timedelta(days=6 if sport == 'nfl' else 0)
    if last < first or (last - first).days > 14:
        raise ValueError('Main-market window must be 1 through 15 days')
    grouped = defaultdict(list)
    for event in schedule:
        if not isinstance(event, Mapping):
            raise ValueError('Invalid schedule event')
        start = _stamp(event.get('commence_time'))
        if not first <= start.astimezone(ZONE).date() <= last:
            continue
        if event.get('sport_key', SPORT_KEYS[sport]) != SPORT_KEYS[sport]:
            continue
        away, home = team(event.get('away_team'), sport), team(event.get('home_team'), sport)
        if not away or not home or away == home:
            raise ValueError('Unmapped main-market schedule teams')
        grouped[f'{away} @ {home}'].append(start)
    result = {}
    for game, starts in grouped.items():
        if len(starts) != len(set(starts)) or len(starts) > (2 if sport == 'mlb' else 1):
            raise ValueError('Ambiguous main-market schedule game')
        for index, start in enumerate(sorted(starts)):
            if start > now:
                key = game if index == 0 else ' @ '.join(t + '-gm2' for t in game.split(' @ '))
                result[key] = start
    return result


def _entry(market_id, event_id, prop, line, start, observed, sides):
    return dict(schema_version=1, market_id=str(market_id), event_id=str(event_id), prop=prop, line=line,
                updated=observed.isoformat(), expires_at=min(start, observed + timedelta(minutes=15)).isoformat(),
                starts_at=start.isoformat(), sides=sides)


def _labels(game, prop, line):
    away, home = (part.replace('-gm2', '').upper() for part in game.split(' @ '))
    if prop == 'ml':
        return {'away': away, 'home': home}
    if prop == 'spread':
        return {'away': f'{away} {Decimal(line):+g}', 'home': f'{home} {-Decimal(line):+g}'}
    prefix = away + ' ' if prop == 'away_total' else home + ' ' if prop == 'home_total' else ''
    return {'over': prefix + 'Over ' + line, 'under': prefix + 'Under ' + line}


def _kalshi_game(event, sport, times):
    ticker = event.get('event_ticker', '')
    match = re.fullmatch(r'KX[A-Z]+-(\d{2})([A-Z]{3})(\d{2})(\d{4})?([A-Z]+)', ticker)
    subtitle = re.match(r'^([A-Za-z]{2,4})\s+(?:vs\.?|at|@)\s+([A-Za-z]{2,4})\b', str(event.get('sub_title', '')), re.I)
    if not match or not subtitle or match[2] not in MONTHS:
        return None
    local_day = date(2000 + int(match[1]), MONTHS[match[2]], int(match[3]))
    away, home = team(subtitle[1], sport), team(subtitle[2], sport)
    game = f'{away} @ {home}'
    candidates = [key for key, start in times.items() if key.replace('-gm2', '') == game
                  and start.astimezone(ZONE).date() == local_day]
    if match[4]:
        observed_start = datetime.combine(local_day, datetime.min.time(), tzinfo=ZONE).replace(
            hour=int(match[4][:2]), minute=int(match[4][2:]))
        candidates = [key for key in candidates if abs(times[key] - observed_start) <= timedelta(minutes=20)]
    elif sport == 'mlb':
        # An untimed ticker cannot identify a doubleheader, even after game one starts.
        return None
    return candidates[0] if len(candidates) == 1 else None


def kalshi_market(market, event, game, sport, family):
    """Return prop, away-based line and YES/NO identities from ONE binary."""
    ticker, event_id = ticker_value(market.get('ticker')), ticker_value(event.get('event_ticker'))
    if (market.get('event_ticker') != event_id or not ticker.startswith(event_id + '-')
            or market.get('status') not in ('open', 'active') or market.get('market_type') != 'binary'
            or Decimal(str(market.get('notional_value_dollars', '1'))) != 1):
        raise ValueError('Unrelated or incompatible Kalshi market')
    away, home = game.replace('-gm2', '').split(' @ ')
    suffix = ticker[len(event_id) + 1:]
    code_match = re.fullmatch(r'([A-Z]+)(\d+)?', suffix)
    code = team(code_match[1], sport) if code_match else None
    if family == 'ml':
        # Only one team binary is used. Do not double-count both team contracts.
        if sport == 'nfl' or code != away or market.get('strike_type') != 'structured':
            raise ValueError('Unsupported two-way winner settlement')
        return 'ml', '0.5', ('away', 'home')
    number = decimal_value(market.get('floor_strike'), 'strike')
    kind = market.get('strike_type')
    if kind == 'greater_or_equal' and number % 1 == 0:
        number -= Decimal('.5')
    elif kind == 'greater' and number % 1 == 0:
        number += Decimal('.5')
    elif kind != 'greater':
        raise ValueError('Unsupported Kalshi strike settlement')
    line = half_line(number)
    if number < 0:
        raise ValueError('Negative threshold')
    if family == 'spread':
        if code not in (away, home):
            raise ValueError('Unknown spread team')
        return family, canonical_line(-number if code == away else number), ('away', 'home') if code == away else ('home', 'away')
    if family == 'team_total':
        if code not in (away, home):
            raise ValueError('Unknown total team')
        family = 'away_total' if code == away else 'home_total'
    return family, line, ('over', 'under')


def build_kalshi(client, sport, times, current_time, desired=None):
    candidates, duplicates = {}, set()
    for suffix, family in (('GAME', 'ml'), ('SPREAD', 'spread'), ('TOTAL', 'total'), ('TEAMTOTAL', 'team_total')):
        if family == 'ml' and sport == 'nfl':
            continue
        series = 'KX' + sport.upper() + suffix
        for event in client.events(series):
            game = _kalshi_game(event, sport, times)
            if not game or event['event_ticker'].split('-')[0] != series:
                continue
            for market in event.get('markets', []):
                try:
                    prop, line, identities = kalshi_market(market, event, game, sport, family)
                except (ValueError, TypeError, ArithmeticError):
                    continue
                key = game, prop, line
                if desired is not None and game in desired and (prop, line) not in desired[game]:
                    continue
                if key in candidates:
                    duplicates.add(key)
                candidates[key] = market, event, identities
    output = {}
    for (game, prop, line), (market, event, identities) in candidates.items():
        if (game, prop, line) in duplicates or times[game] <= current_time():
            continue
        book = client.book(market['ticker'], depth=0)
        observed = current_time()
        if times[game] <= observed:
            continue
        if not isinstance(book, Mapping) or book.get('ticker', market['ticker']) != market['ticker']:
            raise ValueError('Unrelated Kalshi order book')
        sides, labels = [], _labels(game, prop, line)
        for identity, take_side, resting_side in zip(identities, ('no', 'yes'), ('yes', 'no')):
            orders, truncated = kalshi_orders(buy_levels(book, take_side), 100)
            sides.append(dict(side=identity, label=labels[identity], outcome_id=market['ticker'] + ':' + resting_side,
                              orders=orders, truncated=truncated))
        output.setdefault(game, {}).setdefault(prop, {})[line] = _entry(
            market['ticker'], event['event_ticker'], prop, line, times[game], observed, sides)
    return output


class MainProphetXClient(ProphetXClient):
    def events(self, sport='nhl'):
        data = self.get(f'/trade/public/api/v1/tournaments/{TOURNAMENTS[sport]}/events').get('data')
        if not isinstance(data, list) or not all(isinstance(row, Mapping) for row in data):
            raise ValueError('Invalid ProphetX events')
        return data

    def main_book(self, event_id, market_id, line):
        event_id, market_id = numeric_id(event_id), numeric_id(market_id)
        path = f'/trade/public/api/v2/events/{event_id}/markets/{market_id}/order-book'
        payload = self.get(path, params={'line': line} if line is not None else None).get('data')
        market = payload.get('market') if isinstance(payload, Mapping) else None
        if (not isinstance(market, Mapping) or numeric_id(market.get('id')) != market_id
                or numeric_id(market.get('sportEventId')) != event_id):
            raise ValueError('Unrelated ProphetX main book')
        return market


def _prophetx_event(event, sport, times):
    if (not isinstance(event, Mapping) or event.get('status') != 'not_started'
            or event.get('tournament', {}).get('id') != TOURNAMENTS[sport]):
        return None
    name = re.fullmatch(r'(.+?)\s+(?:at|@)\s+(.+)', str(event.get('name', '')), re.I)
    if not name:
        return None
    away, home = team(name[1], sport), team(name[2], sport)
    start = _stamp(event.get('scheduled'))
    matches = [game for game, expected in times.items()
               if game.replace('-gm2', '') == f'{away} @ {home}'
               and start.astimezone(ZONE).date() == expected.astimezone(ZONE).date()
               and abs(start - expected) <= timedelta(minutes=20)]
    competitors = event.get('competitors', [])
    ids = {numeric_id(row['id']): team(row.get('name'), sport) for row in competitors}
    if len(matches) != 1 or len(competitors) != 2 or len(ids) != 2 or set(ids.values()) != {away, home}:
        return None
    return matches[0], {key: 'away' if value == away else 'home' for key, value in ids.items()}


def prophetx_prop(market, game, sport):
    if market.get('status') != 'active':
        return None
    kind, subtype = market.get('type'), market.get('subType')
    if kind == subtype and kind in ('moneyline', 'spread', 'total'):
        # Public full-game primary markets have these exact names. Periods do not.
        names = {'moneyline': {'moneyline'}, 'spread': {'run line'} if sport == 'mlb' else {'spread'},
                 'total': {'total'} if sport == 'nhl' else {'total runs'} if sport == 'mlb' else {'total points'}}
        if str(market.get('name', '')).lower() not in names[kind]:
            return None
        return 'ml' if kind == 'moneyline' else kind
    units = {'nhl': 'goals', 'nba': 'points', 'nfl': 'points', 'mlb': 'runs'}
    if kind == 'total' and subtype == 'team_total_' + units[sport]:
        name = re.fullmatch(r'(.+?): Team Total ' + units[sport], str(market.get('name', '')), re.I)
        if name:
            code = team(name[1], sport)
            away, home = game.replace('-gm2', '').split(' @ ')
            return 'away_total' if code == away else 'home_total' if code == home else None
    return None


def prophetx_lines(market, prop, competitors):
    """Yield canonical away handicap and API home handicap, with explicit IDs."""
    rows = [market] if prop == 'ml' else market.get('marketLines', [])
    for row in rows:
        outcomes = row.get('outcomes')
        if not isinstance(outcomes, list) or len(outcomes) != 2:
            continue
        try:
            identities, lines = {}, {}
            for outcome in outcomes:
                if prop in ('ml', 'spread'):
                    side = competitors[numeric_id(outcome.get('competitorId'))]
                else:
                    match = re.fullmatch(r'(over|under)\s+([0-9]+(?:\.[0-9]+)?)', str(outcome.get('name', '')).lower())
                    if not match or Decimal(match[2]) != decimal_value(outcome.get('line'), 'line'):
                        raise ValueError('Unidentified total side')
                    side = match[1]
                oid, lid = numeric_id(outcome.get('id')), outcome.get('lineID')
                if side in identities or not isinstance(lid, str) or not re.fullmatch(r'[A-Za-z0-9:_-]+', lid):
                    raise ValueError('Ambiguous ProphetX outcome')
                identities[side] = oid, lid
                lines[side] = Decimal(0) if prop == 'ml' else decimal_value(outcome.get('line'), 'line')
            expected = {'away', 'home'} if prop in ('ml', 'spread') else {'over', 'under'}
            if set(identities) != expected or len({v[0] for v in identities.values()}) != 2 or len({v[1] for v in identities.values()}) != 2:
                raise ValueError('Ambiguous ProphetX outcomes')
            if prop == 'ml':
                line, query = '0.5', None
            elif prop == 'spread':
                if lines['away'] != -lines['home']:
                    raise ValueError('Non-complementary spread')
                line, query = half_line(lines['away']), half_line(lines['home'])
            else:
                if lines['over'] != lines['under'] or lines['over'] < 0:
                    raise ValueError('Non-complementary total')
                line = query = half_line(lines['over'])
            yield line, query, row, identities, lines
        except (ValueError, KeyError, TypeError, ArithmeticError):
            continue


def prophetx_sides(row, identities, lines, game, prop, line):
    selections = row.get('selections')
    if not isinstance(selections, list) or len(selections) != 2:
        raise ValueError('Invalid full ProphetX selection groups')
    by_id = {value: side for side, value in identities.items()}
    executable = {side: [] for side in identities}
    seen_groups = set()
    for group in selections:
        if group is None:
            continue
        if not isinstance(group, list):
            raise ValueError('Invalid ProphetX selections')
        group_side = None
        for level in group:
            key = numeric_id(level.get('id')), level.get('lineID')
            side = by_id.get(key)
            if not side or group_side not in (None, side) or decimal_value(level.get('line'), 'line') != lines[side]:
                raise ValueError('Unrelated ProphetX selection')
            group_side = side
            amount = decimal_value(level.get('value'), 'available cash')
            if amount < 0:
                raise ValueError('Negative ProphetX depth')
            if amount:
                executable[side].append({'odds': level.get('odds'), 'stake_usd': str(amount)})
        if group_side is not None:
            if group_side in seen_groups:
                raise ValueError('Repeated ProphetX selection side')
            seen_groups.add(group_side)
    sides, labels = [], _labels(game, prop, line)
    names = ('away', 'home') if prop in ('ml', 'spread') else ('over', 'under')
    for side, opposite in zip(names, reversed(names)):
        orders, truncated = prophetx_orders(executable[opposite], 100)
        sides.append(dict(side=side, label=labels[side], outcome_id=identities[side][1], orders=orders, truncated=truncated))
    return sides


def build_prophetx(client, sport, times, current_time, desired=None):
    events, ambiguous = {}, set()
    for event in client.events(sport):
        try:
            match = _prophetx_event(event, sport, times)
        except (ValueError, TypeError, KeyError):
            continue
        if match:
            game, competitors = match
            if game in events:
                ambiguous.add(game)
            events[game] = event, competitors
    output = {}
    for game, (event, competitors) in events.items():
        times[game] = min(times[game], _stamp(event['scheduled']))
        if game in ambiguous or times[game] <= current_time():
            continue
        event_id = numeric_id(event['id'])
        candidates, duplicate = {}, set()
        for market in client.markets(event_id):
            prop = prophetx_prop(market, game, sport)
            if prop is None or numeric_id(market.get('sportEventId')) != event_id:
                continue
            for line, query, _, identities, _ in prophetx_lines(market, prop, competitors):
                if desired is not None and game in desired and (prop, line) not in desired[game]:
                    continue
                key = prop, line
                if key in candidates:
                    duplicate.add(key)
                candidates[key] = numeric_id(market['id']), query, identities
        for (prop, line), (mid, query, expected_ids) in candidates.items():
            if (prop, line) in duplicate or times[game] <= current_time():
                continue
            book = client.main_book(event_id, mid, query)
            observed = current_time()
            if times[game] <= observed:
                continue
            if prophetx_prop(book, game, sport) != prop:
                raise ValueError('Unrelated ProphetX main-market type')
            rows = [x for x in prophetx_lines(book, prop, competitors) if x[0] == line and x[1] == query]
            if len(rows) != 1 or rows[0][3] != expected_ids:
                raise ValueError('Unrelated ProphetX full-book line/outcomes')
            _, _, row, identities, lines = rows[0]
            sides = prophetx_sides(row, identities, lines, game, prop, line)
            output.setdefault(game, {}).setdefault(prop, {})[line] = _entry(mid, event_id, prop, line, times[game], observed, sides)
    return output


def build_snapshot(source, client, sport, day, schedule, *, now=None, end_date=None, desired=None):
    if source not in ('kalshi', 'prophetx'):
        raise ValueError('Unsupported public main-market source')
    clock = (lambda: _stamp(now)) if now is not None else lambda: datetime.now(timezone.utc)
    times = schedule_times(schedule, sport, day, clock(), end_date)
    if desired is not None:
        times = {game: start for game, start in times.items() if desired.get(game)}
    data = (build_kalshi if source == 'kalshi' else build_prophetx)(client, sport, times, clock, desired) if times else {}
    finished = clock()
    # Earlier responses can expire while a larger slate is being fetched.
    for game, props in list(data.items()):
        for prop, lines in list(props.items()):
            for line, entry in list(lines.items()):
                if _stamp(entry['expires_at']) <= finished:
                    del lines[line]
            if not lines:
                del props[prop]
        if not props:
            del data[game]
    return dict(schemaVersion=1, source=source, sport=sport, updated=finished.isoformat(),
                times={game: times[game].isoformat() for game in data}, data=data)


def collect(source, sport, day, *, end_date=None, output=None, schedule_path=None,
            cancel_event=None, max_seconds=None):
    """Atomically replace a complete snapshot; any transport failure preserves it."""
    if max_seconds is None:
        max_seconds = PROPHETX_REFRESH_BUDGET_SECONDS if source == 'prophetx' else 180
    if isinstance(max_seconds, bool) or not math.isfinite(max_seconds) or max_seconds <= 0:
        raise ValueError('Refresh deadline must be positive')
    if sport not in SPORTS or source not in ('kalshi', 'prophetx'):
        raise ValueError('Unsupported public main-market source/sport')
    deadline = time.monotonic() + max_seconds

    def check():
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError('Main depth refresh cancelled')
        # Pacing waits check frequently; checks are not HTTP request counts.
        # The shared venue rate already bounds requests within this deadline.
        if time.monotonic() >= deadline:
            raise TimeoutError('Main depth refresh budget exceeded')

    path = Path(schedule_path or ROOT / f'static/{sport}/events.json')
    schedule = json.loads(path.read_text(encoding='utf-8'))
    # Scope alternate ladders to the lines our main table actually offers.
    desired = {}
    odds_path = path.with_name('odds.json')
    if odds_path.exists():
        odds = json.loads(odds_path.read_text(encoding='utf-8')).get('data', {})
        desired = {}
        for raw_game, props in odds.items():
            game = canonical_game(raw_game, sport)
            if not game or not isinstance(props, Mapping):
                continue
            target = desired.setdefault(game, set())
            if 'ml' in props:
                target.add(('ml', '0.5'))
            for prop in PROPS[1:]:
                for line in props.get(prop, {}):
                    try:
                        target.add((prop, half_line(line)))
                    except (ValueError, TypeError):
                        continue
    check()
    if source == 'kalshi':
        with requests.Session() as session:
            session.headers['Accept'] = 'application/json'
            snapshot = build_snapshot(source, _GuardedPublicClient(session, check), sport, day, schedule,
                                      end_date=end_date, desired=desired)
    else:
        with MainProphetXClient(check=check) as client:
            snapshot = build_snapshot(source, client, sport, day, schedule, end_date=end_date, desired=desired)
    check()
    target = Path(output or ROOT / f'static/{sport}/{source}_main_depth.json')
    write_report(snapshot, target)
    count = sum(len(lines) for props in snapshot['data'].values() for lines in props.values())
    print(f'{sport.upper()} {source} main depth: {count} markets across {len(snapshot["data"])} games', flush=True)
    return snapshot


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', choices=('kalshi', 'prophetx'), required=True)
    parser.add_argument('--sport', choices=SPORTS, default='nhl')
    parser.add_argument('--date', default=datetime.now(ZONE).date().isoformat())
    parser.add_argument('--end-date')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args(argv)
    collect(args.source, args.sport, args.date, end_date=args.end_date, output=args.output)


if __name__ == '__main__':
    main()
