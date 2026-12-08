"""Fresh, exact-line main-market depth; EV builds read local snapshots only."""
from collections.abc import Mapping
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from pathlib import Path

from novig_atgs_depth import _stamp, _number, _plain, _identifier, _resting_orders, ZONE

ROOT = Path(__file__).resolve().parent
SPORTS = ('nba', 'nhl', 'nfl', 'mlb', 'ncaaf', 'wnba')
PROPS = ('ml', 'spread', 'total', 'away_total', 'home_total')
SOURCES = {'nv': 'novig', 'kal': 'kalshi', 'px': 'prophetx'}
MAX_AGE = timedelta(minutes=15)


def line_key(value, prop):
    if prop not in PROPS:
        raise ValueError('Unsupported main market')
    number = _number(value)
    if abs(number) > 10000 or (prop == 'ml' and number != Decimal('.5')) or ('total' in prop and number < 0):
        raise ValueError('Invalid main line')
    return '0' if number == 0 else _plain(number)


def row_key(row):
    if not isinstance(row, Mapping) or row.get('blurred') or row.get('prop') not in PROPS:
        return None
    try:
        game, prop = _identifier(row.get('game')), row['prop']
        if len(game.split(' @ ')) != 2 or row.get('under') not in (True, False, None):
            return None
        line = _number(row.get('handicap'))
        if prop == 'spread' and row.get('under'):
            line = -line
        return game, prop, line_key(line, prop)
    except (ValueError, TypeError, ArithmeticError):
        return None


def _game_base(game, sport):
    aliases = {'was': 'wsh'} if sport != 'ncaaf' else {}
    if sport == 'nba':
        aliases.update(gsw='gs', nyk='ny', nop='no', sas='sa', uta='utah')
    if sport == 'nhl':
        aliases.update(vgs='vgk', mon='mtl', clb='cbj', sjs='sj', lak='la', tbl='tb')
    if sport == 'mlb':
        aliases.update(chw='cws', kcr='kc', sdp='sd', sfg='sf', wsn='wsh')
    return ' @ '.join(aliases.get(t, t) for t in game.replace('-gm2', '').split(' @ '))


def match_game(game, start, game_times, sport):
    matches = []
    for candidate, raw in game_times.items():
        try:
            expected = _stamp(raw)
            if (_game_base(candidate, sport) == _game_base(game, sport)
                    and start.astimezone(ZONE).date() == expected.astimezone(ZONE).date()
                    and abs(start - expected) <= timedelta(minutes=20)):
                matches.append(candidate)
        except (ValueError, TypeError, ArithmeticError):
            continue
    return matches[0] if len(matches) == 1 else None


def _side_names(prop):
    return ('away', 'home') if prop in ('ml', 'spread') else ('over', 'under')


def _labels(game, prop, line):
    away, home = game.split(' @ ')
    if prop == 'ml':
        return away.upper(), home.upper()
    if prop == 'spread':
        return f'{away.upper()} {Decimal(line):+g}', f'{home.upper()} {-Decimal(line):+g}'
    team = away.upper() + ' ' if prop == 'away_total' else home.upper() + ' ' if prop == 'home_total' else ''
    return f'{team}Over {line}', f'{team}Under {line}'


def valid_entry(entry, prop, line, start, now, book):
    """Reject malformed sides, stale quotes and conflicting contract quantities."""
    try:
        if (not isinstance(entry, Mapping) or type(entry.get('schema_version')) is not int
                or entry['schema_version'] != 1 or entry.get('prop') != prop
                or line_key(entry.get('line'), prop) != line):
            return False
        _identifier(entry.get('market_id'))
        if entry.get('event_id') is not None:
            _identifier(entry['event_id'])
        observed, expires, actual = (_stamp(entry.get(k)) for k in ('updated', 'expires_at', 'starts_at'))
        if (not timedelta(0) <= now - observed < MAX_AGE
                or not observed < expires <= min(actual, start, observed + MAX_AGE)
                or now >= expires or start <= now
                or actual.astimezone(ZONE).date() != start.astimezone(ZONE).date()
                or abs(actual - start) > timedelta(minutes=20)):
            return False
        sides = entry['sides']
        if (not isinstance(sides, list) or len(sides) != 2
                or {s['side'] for s in sides} != set(_side_names(prop))
                or len({_identifier(s['outcome_id']) for s in sides}) != 2):
            return False
        for side in sides:
            _identifier(side['label'])
            orders = side['orders']
            if type(side.get('truncated')) is not bool or not isinstance(orders, list) or len(orders) > (20 if book == 'nv' else 100):
                return False
            probabilities = set()
            for order in orders:
                p, stake, opposite, payout = (_number(order[k]) for k in ('probability', 'stake_usd', 'opposite_stake_usd', 'payout_usd'))
                odds, opposite_odds = (_number(order[k]) for k in ('odds', 'opposite_odds'))
                if (not 0 < p < 1 or p in probabilities or min(stake, opposite) < 0 or payout <= 0
                        or max(stake, opposite, payout) > Decimal('1e12')
                        or abs(stake - p * payout) > Decimal('.00002')
                        or abs(opposite - (1 - p) * payout) > Decimal('.00002')
                        or abs(odds) < 100 or abs(opposite_odds) < 100):
                    return False
                probabilities.add(p)
                if 'contracts' in order:
                    contracts = _number(order['contracts'])
                    if contracts <= 0 or abs(contracts * (Decimal('.01') if book == 'nv' else 1) - payout) > Decimal('.00002'):
                        return False
        return any(side['orders'] for side in sides)
    except (KeyError, ValueError, TypeError, ArithmeticError):
        return False


def novig_main_depth(snapshot, game_times, sport, now):
    result, ambiguous = {}, set()
    if not isinstance(snapshot, Mapping) or snapshot.get('sport') != sport or not isinstance(snapshot.get('main_depth'), Mapping):
        return result
    for source_game, props in snapshot['main_depth'].items():
        try:
            start = _stamp(snapshot['times'][source_game])
            game = match_game(source_game, start, game_times, sport)
            if game is None or not isinstance(props, Mapping):
                continue
            expected = _stamp(game_times[game])
        except (KeyError, TypeError, ValueError, ArithmeticError):
            continue
        for prop, lines in props.items():
            if prop not in PROPS or not isinstance(lines, Mapping):
                continue
            for raw_line, raw in lines.items():
                try:
                    line = line_key(raw_line, prop)
                    observed = _stamp(raw.get('observed_at', snapshot.get('updated')))
                    ids, takes = raw['outcome_ids'], raw['sides']
                    if not isinstance(ids, list) or len(ids) != 2 or not isinstance(takes, list) or len(takes) != 2:
                        continue
                    sides = []
                    for i, (side, label) in enumerate(zip(_side_names(prop), _labels(game, prop, line))):
                        orders, truncated = _resting_orders(takes[1-i], 20)
                        sides.append(dict(side=side, label=label, outcome_id=ids[i], orders=orders, truncated=truncated))
                    entry = dict(schema_version=1, market_id=raw['market_id'], event_id=raw.get('event_id'),
                                 prop=prop, line=line, updated=observed.isoformat(), starts_at=start.isoformat(),
                                 expires_at=min(observed + MAX_AGE, start, expected).isoformat(), sides=sides)
                    if not valid_entry(entry, prop, line, expected, now, 'nv'):
                        continue
                    target = result.setdefault(game, {}).setdefault(prop, {})
                    key = game, prop, line
                    if line in target:
                        ambiguous.add(key)
                    target[line] = entry
                except (KeyError, ValueError, TypeError, ArithmeticError, AttributeError):
                    continue
    for game, prop, line in ambiguous:
        result[game][prop].pop(line, None)
    return result


def load_main_depth(game_times, sport, *, root=ROOT, now=None):
    if sport not in SPORTS:
        raise ValueError('Unsupported main depth sport')
    now = _stamp(now or datetime.now(timezone.utc))
    result = {}
    for book, name in SOURCES.items():
        try:
            path = Path(root) / f'static/{sport}/{"novig.json" if book == "nv" else name + "_main_depth.json"}'
            snapshot = json.loads(path.read_text(encoding='utf-8'))
            if book == 'nv':
                result[book] = novig_main_depth(snapshot, game_times, sport, now)
            elif (type(snapshot.get('schemaVersion')) is int and snapshot['schemaVersion'] == 1
                  and snapshot.get('sport') == sport and isinstance(snapshot.get('data'), dict)):
                games, duplicates = {}, set()
                for source_game, props in snapshot['data'].items():
                    try:
                        start = _stamp(snapshot['times'][source_game])
                        game = match_game(source_game, start, game_times, sport)
                        if game is None or not isinstance(props, dict):
                            continue
                        if game in games:
                            duplicates.add(game)
                        games[game] = props
                    except (KeyError, ValueError, TypeError):
                        continue
                result[book] = {game: props for game, props in games.items() if game not in duplicates}
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    return result


def prepare_main_depth(payload, sport, *, root=ROOT, now=None, sources=None):
    """Return small availability metadata and separate exact-line detail snapshot."""
    if sport not in SPORTS:
        raise ValueError('Unsupported main depth sport')
    now = _stamp(now or datetime.now(timezone.utc))
    times = payload.get('times', {})
    sources = load_main_depth(times, sport, root=root, now=now) if sources is None else sources
    compact = {key: value for key, value in payload.items() if key != 'mainDepthAvailable'}
    details = dict(schemaVersion=1, sport=sport, times={}, data={book: {} for book in SOURCES})
    eligible, available = set(), {}
    for row in payload.get('data', []):
        key = row_key(row)
        if key:
            eligible.add(key)
    for game, prop, line in sorted(eligible):
        try:
            start = _stamp(times[game])
        except (KeyError, TypeError, ValueError):
            continue
        for book in SOURCES:
            try:
                entry = sources[book][game][prop][line]
            except (KeyError, TypeError):
                continue
            if not valid_entry(entry, prop, line, start, now, book):
                continue
            details['data'][book].setdefault(game, {}).setdefault(prop, {})[line] = deepcopy(entry)
            details['times'][game] = times[game]
            available.setdefault(game, {}).setdefault(prop, {}).setdefault(line, {})[book] = {
                'updated': entry['updated'], 'expires_at': entry['expires_at']}
    compact['mainDepthAvailable'] = available
    return compact, details


def publish_main_depth(payload, sport, upload, **kwargs):
    compact, details = prepare_main_depth(payload, sport, **kwargs)
    upload(sport + '_main_depth', details)
    return compact
