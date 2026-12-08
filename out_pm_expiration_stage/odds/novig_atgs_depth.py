"""Turn saved scorer ladders into dated, pre-fee resting interest."""
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP, localcontext
import json
import math
from pathlib import Path
from zoneinfo import ZoneInfo

from novig_depth import american_from_probability


ZONE = ZoneInfo('America/New_York')
CENT = Decimal('.01')
USD_PLACES = Decimal('.00001')


def _stamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError('An aware timestamp is required')
    return value.astimezone(timezone.utc)


def _identifier(value):
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise ValueError('A nonempty identifier is required')
    return value


def _number(value):
    if isinstance(value, bool):
        raise ValueError('Boolean amounts are invalid')
    number = Decimal(str(value))
    if not number.is_finite():
        raise ValueError('Amounts must be finite')
    return number


def _plain(value):
    result = format(value, 'f')
    return result.rstrip('0').rstrip('.') if '.' in result else result


def _usd(value):
    return format(value.quantize(USD_PLACES, rounding=ROUND_HALF_UP), '.5f')


def _resting_orders(opposite_levels, max_levels):
    if not isinstance(opposite_levels, list):
        raise ValueError('Each executable side must be a list')
    quantities = {}
    with localcontext() as context:
        context.prec = 60
        for level in opposite_levels:
            if not isinstance(level, Mapping):
                raise ValueError('Invalid executable level')
            take = _number(level.get('probability'))
            contracts = _number(level.get('contracts'))
            if not 0 < take < 1 or contracts < 0 or contracts != contracts.to_integral_value():
                raise ValueError('Invalid probability or contract count')
            if contracts:
                maker = 1 - take
                quantities[maker] = quantities.get(maker, 0) + int(contracts)
        orders = []
        for maker, contracts in sorted(quantities.items(), reverse=True)[:max_levels]:
            take = 1 - maker
            payout = contracts * CENT
            orders.append(dict(probability=_plain(maker), odds=american_from_probability(maker),
                               stake_usd=_usd(maker * payout),
                               opposite_odds=american_from_probability(take),
                               opposite_stake_usd=_usd(take * payout),
                               contracts=contracts, payout_usd=_usd(payout)))
        return orders, len(quantities) > max_levels


def build_depth_map(snapshot, game_times, now=None, max_age_seconds=900, max_levels=20, sport='nhl'):
    """Return only fresh, uniquely identified 0.5 scorer depth for matching games.

    An Over resting bid appears as executable Under liquidity and vice versa.
    Both money amounts are recomputed from probability and cent-payout contract
    quantity. No sportsbook quote, fee-adjusted value, or trading signal is inferred.
    """
    result = {}
    prop = {'nhl': 'atgs', 'mlb': 'hr', 'nfl': 'attd'}.get(sport)
    try:
        now = _stamp(now if now is not None else datetime.now(timezone.utc))
        if (isinstance(max_age_seconds, bool) or not math.isfinite(max_age_seconds)
                or max_age_seconds <= 0 or type(max_levels) is not int or not 1 <= max_levels <= 20
                or prop is None or not isinstance(snapshot, Mapping) or snapshot.get('sport') != sport
                or not isinstance(game_times, Mapping)
                or not isinstance(snapshot.get('depth'), Mapping)
                or not isinstance(snapshot.get('times'), Mapping)):
            return result
        lifetime = timedelta(seconds=max_age_seconds)
    except (ValueError, TypeError, ArithmeticError):
        return result

    for source_game, props in snapshot['depth'].items():
        try:
            if not isinstance(source_game, str) or not isinstance(props, Mapping):
                continue
            start = _stamp(snapshot['times'][source_game])
            game = source_game
            if sport == 'mlb':
                from novig import match_mlb_game
                # Match the actual start, including when only game two remains.
                game = match_mlb_game(source_game, start, game_times)
            elif sport == 'nfl':
                matches = [key for key in game_times
                           if key.replace('wsh', 'was') == source_game.replace('wsh', 'was')]
                if len(matches) == 1:
                    game = matches[0]
            if game not in game_times:
                continue
            expected = _stamp(game_times[game])
            if (start <= now or expected <= now
                    or start.astimezone(ZONE).date() != expected.astimezone(ZONE).date()
                    or abs(start - expected) > timedelta(minutes=20)):
                continue
            players = props.get(prop)
            if not isinstance(players, Mapping):
                continue
        except (ValueError, TypeError, KeyError, ArithmeticError):
            continue

        for player, lines in players.items():
            try:
                if not isinstance(player, str) or not player.strip() or not isinstance(lines, Mapping):
                    continue
                entry = lines.get('0.5')
                if not isinstance(entry, Mapping):
                    continue
                market_id = _identifier(entry.get('market_id'))
                event_id = entry.get('event_id')
                if event_id is not None:
                    event_id = _identifier(event_id)
                ids, take_sides = entry.get('outcome_ids'), entry.get('sides')
                if not isinstance(ids, list) or len(ids) != 2 or len({_identifier(i) for i in ids}) != 2:
                    continue
                if not isinstance(take_sides, list) or len(take_sides) != 2:
                    continue
                observed = _stamp(entry.get('observed_at', snapshot.get('updated')))
                if not timedelta(0) <= now - observed <= lifetime:
                    continue
                sides = []
                labels = (('over', 'Home run'), ('under', 'No home run')) if sport == 'mlb' else (('over', 'To score'), ('under', 'Not to score'))
                for index, (side, label) in enumerate(labels):
                    orders, truncated = _resting_orders(take_sides[1 - index], max_levels)
                    sides.append(dict(side=side, label=label, outcome_id=ids[index],
                                      orders=orders, truncated=truncated))
                result.setdefault(game, {})[player] = dict(
                    schema_version=1, market_id=market_id, event_id=event_id,
                    updated=observed.isoformat(), expires_at=min(observed + lifetime, start, expected).isoformat(),
                    starts_at=start.isoformat(), sides=sides)
            except (ValueError, TypeError, KeyError, ArithmeticError):
                # Reject the whole market when one side is malformed. Other
                # independently identified player markets remain usable.
                continue
    return result


def load_depth_map(game_times, path=None, now=None, sport='nhl'):
    """Read the local snapshot without downloads or changes to caller data."""
    try:
        if sport not in ('nhl', 'mlb', 'nfl'):
            return {}
        with Path(path or f'static/{sport}/novig.json').open(encoding='utf-8') as stream:
            snapshot = json.load(stream)
    except (OSError, ValueError, TypeError, UnicodeError):
        return {}
    return build_depth_map(snapshot, game_times, now=now, sport=sport)
