"""Read saved Kalshi scorer books as fresh, before-fee resting interest.

Kalshi contracts pay $1. Both contract quantities and money remain exact
decimal strings; executable YES/NO ladders represent opposite resting bids.
"""
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from decimal import localcontext
import json
import math
from pathlib import Path
from zoneinfo import ZoneInfo

from kalshi_depth import _contracts, _plain, _precision, _probability, american_from_probability
from kalshi_orderbook import SPORT_SERIES, SPORT_PROPS, event_date, ticker_value


ZONE = ZoneInfo('America/New_York')
SNAPSHOT = Path(__file__).resolve().parent / 'static/nhl/kalshi_depth.json'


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
    for level in levels:
        if not isinstance(level, Mapping):
            raise ValueError('Invalid executable level')
        price = _probability(level.get('probability'))
        quantity = _contracts(level.get('contracts'))
        if price in prices:
            raise ValueError('Duplicate aggregated price')
        prices[price] = quantity
    active = [(price, quantity) for price, quantity in sorted(prices.items()) if quantity]
    with localcontext() as context:
        context.prec = _precision([value for pair in active for value in pair])
        orders = []
        for take, quantity in active[:max_levels]:
            maker = 1 - take
            orders.append(dict(probability=_plain(maker), odds=american_from_probability(maker),
                               stake_usd=_plain(maker * quantity),
                               opposite_odds=american_from_probability(take),
                               opposite_stake_usd=_plain(take * quantity),
                               contracts=_plain(quantity), payout_usd=_plain(quantity)))
    return orders, len(active) > max_levels


def build_depth_map(snapshot, game_times, now=None, max_age_seconds=900, max_levels=100, sport='nhl'):
    """Return uniquely identified 1+ scorer depth without any requests."""
    result = {}
    try:
        now = _stamp(now if now is not None else datetime.now(timezone.utc))
        if (isinstance(max_age_seconds, bool) or not math.isfinite(max_age_seconds)
                or max_age_seconds <= 0 or type(max_levels) is not int or not 1 <= max_levels <= 100
                or sport not in SPORT_PROPS
                or not isinstance(snapshot, Mapping) or snapshot.get('sport') != sport
                or snapshot.get('source') != 'kalshi' or not isinstance(game_times, Mapping)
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
                matches = [candidate for candidate, value in game_times.items()
                           if isinstance(candidate, str)
                           and candidate.replace('-gm2', '') == game.replace('-gm2', '')
                           and abs(_stamp(value) - start) <= timedelta(minutes=20)]
                target_game = matches[0] if len(matches) == 1 else None
            if target_game not in game_times:
                continue
            expected = _stamp(game_times[target_game])
            if (start <= now or expected <= now
                    or start.astimezone(ZONE).date() != expected.astimezone(ZONE).date()
                    or abs(start - expected) > timedelta(minutes=20)):
                continue
            players = props.get(SPORT_PROPS[sport])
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
                market_id = ticker_value(entry.get('market_id'))
                event_id = ticker_value(entry.get('event_id'))
                threshold = market_id.rsplit('-', 1)[-1]
                if (not market_id.startswith(event_id + '-')
                        or event_id.split('-', 1)[0] not in SPORT_SERIES[sport]
                        or (threshold.isdigit() and int(threshold) > 1)
                        or event_date(event_id) != start.astimezone(ZONE).date()
                        or entry.get('outcome_ids') != [market_id + ':yes', market_id + ':no']):
                    continue
                take_sides = entry.get('sides')
                if not isinstance(take_sides, list) or len(take_sides) != 2:
                    continue
                observed = _stamp(entry.get('observed_at'))
                if not timedelta(0) <= now - observed <= lifetime:
                    continue
                sides = []
                labels = (('over', 'To hit a home run'), ('under', 'No home run')) if sport == 'mlb' else (
                    ('over', 'To score'), ('under', 'Not to score'))
                for index, (side, label) in enumerate(labels):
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
        if sport not in SPORT_PROPS:
            return {}
        with Path(path or SNAPSHOT.parent.parent / sport / 'kalshi_depth.json').open(encoding='utf-8') as stream:
            snapshot = json.load(stream)
    except (OSError, ValueError, TypeError, UnicodeError):
        return {}
    return build_depth_map(snapshot, game_times, now=now, sport=sport)
