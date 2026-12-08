"""Fill missing NFL ATTD quotes from fresh, locally collected Kalshi books."""
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from decimal import localcontext
import math

from atgs_depth import _entry_matches
from kalshi_atgs_depth import ZONE, _stamp
from kalshi_depth import _contracts, _precision, _probability, american_from_probability
from kalshi_orderbook import event_date, ticker_value


def quote_sides(value):
    """Preserve usable American prices; an absent side stays absent."""
    if not isinstance(value, str):
        return ['', '']
    parts = value.split('/')
    if len(parts) > 2:
        return ['', '']
    result = []
    for part in (parts + [''])[:2]:
        try:
            valid = abs(int(part)) >= 100
        except (ValueError, TypeError):
            valid = False
        result.append(part if valid else '')
    return result


def _game(value):
    if not isinstance(value, str) or value.count(' @ ') != 1:
        return None
    aliases = {'wsh': 'was', 'arz': 'ari', 'jac': 'jax', 'la': 'lar'}
    return ' @ '.join(aliases.get(team, team) for team in value.lower().split(' @ '))


def _get(tree, *keys):
    for key in keys:
        if not isinstance(tree, Mapping):
            return None
        tree = tree.get(key)
    return tree


def align_depth_games(depth_map, data):
    """Reuse existing fixture aliases for both quotes and the depth panel."""
    if not isinstance(depth_map, Mapping):
        return {}
    result = {}
    for source_game, players in depth_map.items():
        canonical = _game(source_game)
        if canonical is None:
            continue
        if sum(_game(game) == canonical for game in depth_map) != 1:
            continue
        matches = [game for game in data if _game(game) == canonical]
        if len(matches) > 1:
            continue
        result[matches[0] if matches else source_game] = players
    return result


def _set(tree, keys, value):
    for key in keys[:-1]:
        if not isinstance(tree.get(key), dict):
            tree[key] = {}
        tree = tree[key]
    tree[keys[-1]] = value


def _positive(value):
    return (not isinstance(value, bool) and isinstance(value, (int, float))
            and math.isfinite(value) and value > 0)


def _has_kalshi_quotes(tree, remaining=4):
    if not isinstance(tree, Mapping):
        return False
    if remaining == 0:
        return any(quote_sides(tree.get('kal')))
    return any(_has_kalshi_quotes(value, remaining - 1) for value in tree.values())


def _best_buy(orders):
    """A resting opposite bid at p supplies buys at 1-p, before fees."""
    levels = {}
    for order in orders:
        if not isinstance(order, Mapping):
            raise ValueError('Invalid resting order')
        price, quantity = _probability(order.get('probability')), _contracts(order.get('contracts'))
        if price in levels:
            raise ValueError('Repeated price')
        levels[price] = quantity
    active = [(price, quantity) for price, quantity in levels.items() if quantity]
    if not active:
        return None
    maker, quantity = max(active)
    with localcontext() as context:
        context.prec = _precision([maker, quantity])
        take = 1 - maker
        amount = float(take * quantity)
        if not _positive(amount):
            raise ValueError('Invalid available stake')
        return american_from_probability(take), amount


def _quotes(entry, expected, now):
    if not _entry_matches(entry, expected):
        return None
    observed, expires, starts = (_stamp(entry[field]) for field in ('updated', 'expires_at', 'starts_at'))
    if not (timedelta(0) <= now - observed <= timedelta(minutes=15)
            and now <= expires and now < min(starts, expected)):
        return None
    market, event = ticker_value(entry['market_id']), ticker_value(entry['event_id'])
    threshold = market.rsplit('-', 1)[-1]
    if (event.split('-', 1)[0] != 'KXNFLTD' or not market.startswith(event + '-')
            or event_date(event) != starts.astimezone(ZONE).date()
            or threshold.isdigit() and int(threshold) > 1):
        return None
    sides = {side['side']: side for side in entry['sides']}
    if (sides['over'].get('outcome_id') != market + ':yes'
            or sides['under'].get('outcome_id') != market + ':no'):
        return None
    # The normalized depth panel contains maker bids, not executable asks.
    return [_best_buy(sides['under']['orders']), _best_buy(sides['over']['orders'])]


def merge_depth_quotes(data, updated, links, liquidity, depth_map, game_times, *, now=None):
    """Fill only missing ATTD 0.5 sides and matching best-price USD liquidity.

    Inputs are the normalized map from kalshi_atgs_depth.load_depth_map. No
    requests or snapshot writes occur. Existing prices and their nonempty
    liquidity stay intact; liquidity never comes from a different price.
    """
    now = _stamp(now if now is not None else datetime.now(timezone.utc))
    if not isinstance(depth_map, Mapping):
        return False
    existing_quotes = _has_kalshi_quotes(data)
    applied, changed = [], False
    for source_game, players in depth_map.items():
        canonical = _game(source_game)
        if canonical is None or not isinstance(players, Mapping):
            continue
        candidates = [game for game in data if _game(game) == canonical]
        if len(candidates) > 1:
            continue  # Never assign an ambiguous fixture to one alias at random.
        game = candidates[0] if candidates else source_game
        try:
            starts = {_stamp(start) for name, start in game_times.items() if _game(name) == canonical}
            if len(starts) != 1:
                continue
            expected = next(iter(starts))
        except (TypeError, ValueError, OverflowError):
            continue
        for player, entry in players.items():
            if not isinstance(player, str) or not player.strip():
                continue
            try:
                offers = _quotes(entry, expected, now)
                if not offers or not any(offers):
                    continue
            except (ValueError, TypeError, KeyError, ArithmeticError):
                continue
            selection = (game, 'attd', player, '0.5', 'kal')
            previous = _get(data, *selection)
            prices = quote_sides(previous)
            previous_amounts = _get(liquidity, *selection)
            amounts = list(previous_amounts) if isinstance(previous_amounts, (list, tuple)) and len(previous_amounts) == 2 else [0, 0]
            amounts = [amount if prices[index] and _positive(amount) else 0
                       for index, amount in enumerate(amounts)]
            price_changed = amount_changed = False
            for index, offer in enumerate(offers):
                if offer is None:
                    continue
                price, amount = offer
                if not prices[index]:
                    prices[index] = price
                    # Orphan liquidity has no known price; use the same book level.
                    amounts[index] = amount
                    price_changed = amount_changed = True
                elif (int(prices[index]) == int(price)
                      or {int(prices[index]), int(price)} == {-100, 100}) and not _positive(amounts[index]):
                    amounts[index] = amount
                    amount_changed = True
            if not price_changed and not amount_changed:
                continue
            if price_changed:
                _set(data, selection, '/'.join(prices) if prices[1] else prices[0])
                applied.append(_stamp(entry['updated']))
            if amount_changed:
                _set(liquidity, selection, amounts)
            if not _get(links, *selection):
                _set(links, selection, 'https://kalshi.com/markets_by_ticker/' + entry['market_id'].lower())
            game_times.setdefault(game, expected)
            changed = True
    if applied:
        # Mixed API/depth quotes share a book timestamp. Keep it conservative;
        # adding a missing quote must not make preserved API prices look newer.
        stamp = min(applied)
        try:
            if existing_quotes and _stamp(updated['kal']) <= stamp:
                return changed
        except (KeyError, ValueError, TypeError, OverflowError):
            pass
        updated['kal'] = stamp.isoformat()
    return changed
