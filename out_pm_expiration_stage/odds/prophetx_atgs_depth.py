"""Expose fresh ProphetX 1+ scorer depth using currently available USD stakes.

The source value is taker dollars, never original maker stake or contracts.
Money and American prices are preserved as decimal strings, before fees.
"""
from collections.abc import Mapping
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, localcontext
import json
import math
from pathlib import Path
from zoneinfo import ZoneInfo

from novig_atgs_depth import _identifier, _number, _plain


ZONE = ZoneInfo('America/New_York')
SNAPSHOT = Path(__file__).resolve().parent / 'static/nhl/prophetx_depth.json'
PROPS = {'nhl': 'atgs', 'mlb': 'hr', 'nfl': 'attd'}


def _stamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError('An aware timestamp is required')
    return value.astimezone(timezone.utc)


def _resting_orders(levels, max_levels):
    if not isinstance(levels, list):
        raise ValueError('Each executable side must be a list')
    prices = {}
    with localcontext() as context:
        context.prec = 40
        for level in levels:
            if not isinstance(level, Mapping):
                raise ValueError('Invalid executable level')
            odds = _number(level.get('odds'))
            stake = _number(level.get('stake_usd'))
            if abs(odds) < 100 or stake < 0:
                raise ValueError('Invalid American price or available stake')
            # Normalize even money to a single aggregated price.
            odds = Decimal(100) if odds == -100 else odds
            if odds in prices:
                raise ValueError('Duplicate aggregated price')
            prices[odds] = stake
        orders = []
        for odds, stake in prices.items():
            if not stake:
                continue
            take = 100 / (100 + odds) if odds > 0 else -odds / (100 - odds)
            maker = 1 - take
            maker_stake = stake * odds / 100 if odds > 0 else stake * 100 / -odds
            maker_odds = -odds if odds != 100 else Decimal(100)
            orders.append(dict(probability=_plain(maker), odds=_plain(maker_odds),
                               stake_usd=_plain(maker_stake), opposite_odds=_plain(odds),
                               opposite_stake_usd=_plain(stake), payout_usd=_plain(stake + maker_stake)))
        orders.sort(key=lambda order: Decimal(order['probability']), reverse=True)
        return orders[:max_levels], len(orders) > max_levels


def build_depth_map(snapshot, game_times, now=None, max_age_seconds=900, max_levels=100, sport='nhl'):
    """Return uniquely identified, dated 1+ scorer depth without any requests."""
    result = {}
    try:
        now = _stamp(now if now is not None else datetime.now(timezone.utc))
        if (isinstance(max_age_seconds, bool) or not math.isfinite(max_age_seconds)
                or max_age_seconds <= 0 or type(max_levels) is not int or not 1 <= max_levels <= 100
                or sport not in PROPS or not isinstance(snapshot, Mapping) or snapshot.get('sport') != sport
                or snapshot.get('source') != 'prophetx' or snapshot.get('schema_version') != 1
                or not isinstance(game_times, Mapping)
                or not isinstance(snapshot.get('depth'), Mapping)
                or not isinstance(snapshot.get('times'), Mapping)):
            return result
        lifetime = timedelta(seconds=max_age_seconds)
    except (ValueError, TypeError, ArithmeticError, OverflowError):
        return result

    for game, props in snapshot['depth'].items():
        try:
            if not isinstance(game, str) or not isinstance(props, Mapping):
                continue
            start = _stamp(snapshot['times'][game])
            target_game = game
            if sport == 'mlb':
                matches = []
                for candidate, timestamp in game_times.items():
                    if not isinstance(candidate, str) or candidate.replace('-gm2', '') != game.replace('-gm2', ''):
                        continue
                    try:
                        expected = _stamp(timestamp)
                    except (ValueError, TypeError):
                        continue
                    if (start.astimezone(ZONE).date() == expected.astimezone(ZONE).date()
                            and abs(start - expected) <= timedelta(minutes=20)):
                        matches.append((candidate, expected))
                if len(matches) != 1:
                    continue
                target_game, expected = matches[0]
            else:
                expected = _stamp(game_times[game])
            snapshot_day = date.fromisoformat(snapshot.get('date'))
            game_day = start.astimezone(ZONE).date()
            if sport == 'nfl':
                last_day = date.fromisoformat(snapshot['end_date']) if 'end_date' in snapshot else snapshot_day + timedelta(days=6)
                allowed_date = snapshot_day <= game_day <= last_day
            else:
                allowed_date = game_day == snapshot_day
            if (not allowed_date
                    or start <= now or expected <= now
                    or start.astimezone(ZONE).date() != expected.astimezone(ZONE).date()
                    or abs(start - expected) > timedelta(minutes=20)):
                continue
            players = props.get(PROPS[sport])
            if not isinstance(players, Mapping):
                continue
        except (ValueError, TypeError, KeyError, ArithmeticError):
            continue
        for player, lines in players.items():
            try:
                if not isinstance(player, str) or not player.strip() or not isinstance(lines, Mapping):
                    continue
                entry = lines.get('0.5')
                if not isinstance(entry, Mapping) or entry.get('line', '0.5') != '0.5':
                    continue
                market_id = _identifier(entry.get('market_id'))
                event_id = _identifier(entry.get('event_id'))
                ids = entry.get('outcome_ids')
                if (not isinstance(ids, list) or len(ids) != 2
                        or len({_identifier(value) for value in ids}) != 2):
                    continue
                take_sides = entry.get('sides')
                if not isinstance(take_sides, list) or len(take_sides) != 2:
                    continue
                observed = _stamp(entry.get('observed_at'))
                if not timedelta(0) <= now - observed <= lifetime:
                    continue
                sides = []
                labels = ('Home run', 'No home run') if sport == 'mlb' else ('To score', 'Not to score')
                for index, (side, label) in enumerate(zip(('over', 'under'), labels)):
                    orders, truncated = _resting_orders(take_sides[1 - index], max_levels)
                    sides.append(dict(side=side, label=label, outcome_id=entry['outcome_ids'][index],
                                      orders=orders, truncated=truncated))
                result.setdefault(target_game, {})[player] = dict(
                    schema_version=1, market_id=market_id, event_id=event_id,
                    updated=observed.isoformat(), expires_at=min(observed + lifetime, start, expected).isoformat(),
                    starts_at=start.isoformat(), sides=sides)
            except (ValueError, TypeError, KeyError, ArithmeticError):
                continue
    return result


def load_depth_map(game_times, path=None, now=None, sport='nhl'):
    """Read the local snapshot; missing or invalid caches expose no depth."""
    try:
        if sport not in PROPS:
            return {}
        path = path or SNAPSHOT.parents[2] / f'static/{sport}/prophetx_depth.json'
        with Path(path).open(encoding='utf-8') as stream:
            snapshot = json.load(stream)
    except (OSError, ValueError, TypeError, UnicodeError):
        return {}
    return build_depth_map(snapshot, game_times, now=now, sport=sport)
