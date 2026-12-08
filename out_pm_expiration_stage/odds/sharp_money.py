"""Compare sportsbook scorer prices with qualifying resting exchange interest.

Local only by default: python sharp_money.py
Explicit publication: python sharp_money.py --upload
No odds requests, bets, or account actions occur during report construction.
"""
from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, localcontext
import gzip
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from zoneinfo import ZoneInfo
from sport_activity import active_sports


ROOT = Path(__file__).resolve().parent
EASTERN = ZoneInfo('America/New_York')
SPORTS = {'nhl': 'atgs', 'nfl': 'attd', 'mlb': 'hr'}
VENUES = ('nv', 'kal', 'px')
BETTING_BOOKS = frozenset(('fd', 'dk', 'fn', 'mgm', 'espn', 'hr', 'cz', 'b365',
                         'br', 'kambi', 'bol', 'bv', 're', 'fl'))
MAX_AGE_SECONDS = 300
DEPTH_MAX_AGE_SECONDS = 900
INTERVAL_SECONDS = 180
INPUTS = {'nhl': 'static/nhl/atgs.json', 'nfl': 'static/nfl/ev.json',
          'mlb': 'static/dingers/ev.json'}


def _stamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if not isinstance(value, datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError('An aware timestamp is required')
    return value.astimezone(timezone.utc)


def _number(value):
    if isinstance(value, bool):
        raise ValueError('Boolean number')
    result = Decimal(str(value))
    if not result.is_finite() or abs(result) > Decimal('1e15'):
        raise ValueError('Nonfinite number')
    return result


def _price(value):
    result = _number(value)
    if abs(result) < 100:
        raise ValueError('Invalid American price')
    return result


def _decimal(odds):
    return 1 + (odds / 100 if odds > 0 else 100 / -odds)


def _american(probability):
    return 100 * (1 - probability) / probability if probability <= Decimal('.5') else -100 * probability / (1 - probability)


def _float(value):
    return round(float(value), 6)


def _fresh(value, now, max_age_seconds=MAX_AGE_SECONDS):
    stamp = _stamp(value)
    if not 0 <= (now - stamp).total_seconds() <= max_age_seconds:
        raise ValueError('Stale or future observation')
    return stamp


def _url(value):
    # Placeholder links need the site's region/betslip renderer; omit them here.
    return value if isinstance(value, str) and value.startswith('https://') and not any(c in value for c in '{}\r\n') else None


def _summary(stake, opposite, offered_decimal):
    probability = stake / (stake + opposite)
    return dict(supportStake=_float(stake), oppositeStake=_float(opposite),
                weightedOdds=_float(_american(probability)),
                priceAdvantagePct=_float((offered_decimal * probability - 1) * 100))


def _support(entry, side, odds, start, now, venue):
    """Use the requested side's resting orders, never the opposing stake as support."""
    if (not isinstance(entry, dict) or type(entry.get('schema_version')) is not int
            or entry['schema_version'] != 1 or not isinstance(entry.get('market_id'), str) or not entry['market_id']):
        return None
    try:
        observed = _fresh(entry.get('updated'), now, DEPTH_MAX_AGE_SECONDS)
        expires, actual_start = _stamp(entry.get('expires_at')), _stamp(entry.get('starts_at'))
        if (actual_start <= now or actual_start.astimezone(EASTERN).date() != start.astimezone(EASTERN).date()
                or abs(actual_start - start) > timedelta(minutes=20)
                or not observed < expires <= min(actual_start, observed + timedelta(seconds=DEPTH_MAX_AGE_SECONDS))
                or expires <= now):
            return None
        sides = entry.get('sides')
        if (not isinstance(sides, list) or len(sides) != 2
                or any(not isinstance(s, dict) for s in sides)
                or {s.get('side') for s in sides} != {'over', 'under'}):
            return None
        selected = next(s for s in sides if s['side'] == side)
        if not isinstance(selected.get('orders'), list):
            return None
        decimal = _decimal(odds)
        stake = opposite = Decimal(0)
        levels, seen = 0, set()
        for order in selected['orders']:
            if not isinstance(order, dict):
                return None
            p = _number(order.get('probability'))
            amount, counterparty = _number(order.get('stake_usd')), _number(order.get('opposite_stake_usd'))
            if not 0 < p < 1 or amount < 0 or counterparty < 0 or p in seen:
                return None
            seen.add(p)
            payout = amount + counterparty
            # Permit five-decimal currency rounding from normalized Novig ladders.
            if abs(amount - p * payout) > max(Decimal('.00002'), payout * Decimal('.00000001')):
                return None
            if amount and p * decimal > 1:
                stake += amount
                opposite += counterparty
                levels += 1
        if not stake or not opposite or _float(stake) <= 0 or _float(opposite) <= 0:
            return None
        return dict(book=venue, **_summary(stake, opposite, decimal),
                    updated=observed.isoformat(), expiresAt=min(expires, start).isoformat(),
                    levels=levels, truncated=bool(selected.get('truncated', False)))
    except (ValueError, TypeError, KeyError, InvalidOperation, ArithmeticError):
        return None


def build_report(feeds, depths, now=None, *, sports=None):
    """Pure report builder. All monetary comparisons happen before fees.

    Identical over/under source rows share bookOdds; merge them once, and reject
    contradictory duplicates instead of selecting whichever price looks better.
    """
    now = _stamp(now or datetime.now(timezone.utc))
    sports = list(SPORTS) if sports is None else list(sports)
    report = dict(schemaVersion=1, generatedAt=now.isoformat(),
                  expiresAt=(now + timedelta(seconds=MAX_AGE_SECONDS)).isoformat(),
                  sports=sports, coverage=[], data=[], beforeFees=True,
                  metric='Price advantage versus resting orders; not estimated EV.')
    with localcontext() as context:
        context.prec = 40
        for sport in sports:
            prop = SPORTS[sport]
            feed = feeds.get(sport)
            if not isinstance(feed, dict) or not isinstance(feed.get('data'), list) or not isinstance(feed.get('times'), dict):
                report['coverage'].append(dict(sport=sport, status='missing', rows=0))
                continue
            updated = feed.get('updated', {})
            if not isinstance(updated, dict):
                updated = {}
            selections, invalid = {}, set()
            for row in feed['data']:
                if not isinstance(row, dict) or row.get('blurred') or row.get('prop') != prop:
                    continue
                try:
                    if _number(row.get('handicap')) != Decimal('.5'):
                        continue
                    game, player = row.get('game'), row.get('player')
                    if not isinstance(game, str) or not game or not isinstance(player, str) or not player.strip():
                        continue
                    start = _stamp(feed['times'].get(game))
                    if start <= now:
                        continue
                    if any(row.get(key) and row[key] != start.astimezone(EASTERN).date().isoformat() for key in ('dt', 'date')):
                        continue
                    books = row.get('bookOdds')
                    if not isinstance(books, dict):
                        continue
                    source_side = 'under' if row.get('under') or row.get('ouIdx') == 1 else 'over'
                    for book, quote in books.items():
                        if book not in BETTING_BOOKS or not isinstance(quote, (str, int, float)) or isinstance(quote, bool):
                            continue
                        parts = str(quote).split('/')
                        if len(parts) > 2:
                            continue
                        for index, raw in enumerate(parts):
                            try:
                                odds = _price(raw)
                                stamp = _fresh(updated.get(book), now)
                            except (ValueError, TypeError, InvalidOperation):
                                continue
                            side = ('over', 'under')[index]
                            key = game, player, side
                            selection = selections.setdefault(key, dict(start=start, books={}, links={}))
                            if book in selection['books'] and selection['books'][book][0] != odds:
                                invalid.add((*key, book))
                            selection['books'][book] = odds, stamp
                            links = row.get('links')
                            if side == source_side and isinstance(links, dict):
                                selection['links'][book] = _url(links.get(book))
                except (ValueError, TypeError, KeyError, InvalidOperation):
                    continue
            sport_rows = []
            sport_depth = depths.get(sport, {})
            for (game, player, side), selection in selections.items():
                offers, start = [], selection['start']
                for book, (odds, stamp) in selection['books'].items():
                    if (game, player, side, book) in invalid:
                        continue
                    venues = []
                    for venue in VENUES:
                        source = sport_depth.get(venue, {}) if isinstance(sport_depth, dict) else {}
                        players = source.get(game, {}) if isinstance(source, dict) else {}
                        entry = players.get(player) if isinstance(players, dict) else None
                        support = _support(entry, side, odds, start, now, venue)
                        if support is not None:
                            venues.append(support)
                    if not venues:
                        continue
                    stake = sum((_number(v['supportStake']) for v in venues), Decimal(0))
                    opposite = sum((_number(v['oppositeStake']) for v in venues), Decimal(0))
                    expires = min(start, stamp + timedelta(seconds=MAX_AGE_SECONDS),
                                  *(_stamp(v['expiresAt']) for v in venues))
                    if expires <= now:
                        continue
                    offers.append(dict(book=book, odds=_float(odds), url=selection['links'].get(book),
                                       updated=stamp.isoformat(), expiresAt=expires.isoformat(),
                                       **_summary(stake, opposite, _decimal(odds)), venues=venues))
                if offers:
                    identity = [sport, game, start.isoformat(), player, prop, '0.5', side]
                    key = hashlib.sha256(json.dumps(identity, separators=(',', ':')).encode()).hexdigest()[:24]
                    offers.sort(key=lambda o: (-float(_decimal(_price(o['odds']))), o['book']))
                    sport_rows.append(dict(id=key, sport=sport, prop=prop, game=game, player=player,
                                           side=side, line=.5, startsAt=start.isoformat(), offers=offers))
            report['data'].extend(sport_rows)
            fresh_books = []
            for book in BETTING_BOOKS:
                try:
                    _fresh(updated.get(book), now)
                    fresh_books.append(book)
                except (ValueError, TypeError):
                    pass
            status = 'ready' if sport_rows else 'no_current_signals' if fresh_books else 'stale_prices'
            report['coverage'].append(dict(sport=sport, status=status, rows=len(sport_rows), freshBooks=sorted(fresh_books)))
    report['data'].sort(key=lambda row: (-max(o['supportStake'] for o in row['offers']), row['id']))
    return report


def observe_report(report, state, now=None):
    """Attach daily observations, preserving first prices without counting re-renders.

    Mutates only report to attach history, returning a new state. A price level
    observed in successive snapshots is not proof the same order remained live.
    """
    now = _stamp(now or datetime.now(timezone.utc))
    day = now.astimezone(EASTERN).date().isoformat()
    state = deepcopy(state) if isinstance(state, dict) and state.get('date') == day else {}
    state.update(schemaVersion=1, date=day)
    entries = state.setdefault('signals', {})
    for row in report['data']:
        for offer in row['offers']:
            key = row['id'] + ':' + offer['book']
            versions = {v['book']: v['updated'] for v in offer['venues']}
            record = entries.get(key)
            if not isinstance(record, dict):
                record = dict(firstSeen=now.isoformat(), lastSeen=now.isoformat(), observations=0,
                              firstOdds=offer['odds'], firstSupportStake=offer['supportStake'], points=[], versions={},
                              selection={k: row[k] for k in ('sport', 'game', 'player', 'prop', 'side', 'line', 'startsAt')},
                              book=offer['book'])
                entries[key] = record
            new_versions = {venue: stamp for venue, stamp in versions.items()
                            if venue not in record['versions'] or _stamp(stamp) > _stamp(record['versions'][venue])}
            is_new = bool(new_versions)
            if is_new:
                record['observations'] += 1
                record['lastSeen'] = now.isoformat()
            record['versions'].update(new_versions)
            point = dict(at=now.isoformat(), odds=offer['odds'], supportStake=offer['supportStake'],
                         priceAdvantagePct=offer['priceAdvantagePct'])
            last = record['points'][-1] if record['points'] else None
            if is_new or last is None or any(last[k] != point[k] for k in ('odds', 'supportStake', 'priceAdvantagePct')):
                record['lastSeen'] = now.isoformat()
                record['points'].append(point)
                record['points'] = record['points'][-120:]
            offer['history'] = {key: deepcopy(record[key]) for key in
                                ('firstSeen', 'lastSeen', 'observations', 'firstOdds', 'firstSupportStake', 'points')}
    state['updated'] = now.isoformat()
    return state


def _atomic_write(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    body = json.dumps(value, separators=(',', ':'), allow_nan=False).encode()
    if path.suffix == '.gz':
        body = gzip.compress(body, mtime=0)
    temporary = None
    try:
        with NamedTemporaryFile(dir=path.parent, suffix='.tmp', delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(body)
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def _read(path):
    with (gzip.open(path, 'rt', encoding='utf-8') if Path(path).suffix == '.gz' else Path(path).open(encoding='utf-8')) as stream:
        return json.load(stream)


def load_inputs(root=ROOT, now=None):
    """Read existing local EV feeds and normalized books without any network I/O."""
    from kalshi_atgs import _team
    from novig_atgs_depth import load_depth_map as novig_depth
    from kalshi_atgs_depth import load_depth_map as kalshi_depth
    from prophetx_atgs_depth import load_depth_map as prophetx_depth
    root = Path(root)
    now = _stamp(now or datetime.now(timezone.utc))
    feeds, depths = {}, {}
    for sport in active_sports(INPUTS):
        path = INPUTS[sport]
        try:
            feed = _read(root / path)
            if not isinstance(feed, dict):
                continue
            feed = dict(feed)
            if isinstance(feed.get('data'), dict):
                feed['data'] = list(feed['data'].values())
            if not isinstance(feed.get('times'), dict):
                # The NFL analysis cache stores rows but no game-start map.
                events = _read(root / f'static/{sport}/events.json')
                times, ambiguous = {}, set()
                for event in events:
                    start = _stamp(event['commence_time'])
                    if start <= now:
                        continue
                    away, home = _team(event['away_team'], sport), _team(event['home_team'], sport)
                    if not away or not home:
                        continue
                    game = f'{away} @ {home}'
                    if game in times:
                        ambiguous.add(game)
                    times[game] = start.isoformat()
                feed['times'] = {game: stamp for game, stamp in times.items() if game not in ambiguous}
            try:
                links = _read(root / f'static/{sport}/links.json')
            except (OSError, ValueError):
                links = {}
            for row in feed.get('data', []):
                if isinstance(row, dict) and not row.get('links'):
                    try:
                        row['links'] = links[row['game']][row['prop']][row['player']][str(row['handicap'])]
                    except (KeyError, TypeError):
                        pass
            feeds[sport] = feed
            times = {game: _stamp(value) for game, value in feed['times'].items()}
            depths[sport] = {}
            for venue, loader, name in (('nv', novig_depth, 'novig.json'), ('kal', kalshi_depth, 'kalshi_depth.json'),
                                         ('px', prophetx_depth, 'prophetx_depth.json')):
                depths[sport][venue] = loader(times, path=root / f'static/{sport}/{name}', now=now, sport=sport)
        except (OSError, ValueError, TypeError, KeyError):
            continue  # Other sports remain available when one local cache is incomplete.
    return feeds, depths


def writeSharpMoney(*, root=ROOT, output=None, now=None, upload=False, feeds=None, depths=None):
    root = Path(root)
    now = _stamp(now or datetime.now(timezone.utc))
    day = now.astimezone(EASTERN).date().isoformat()
    from nfl_updates import nfl_build_lock
    with nfl_build_lock(root / 'logs/sharp_money_history.lock') as acquired:
        if not acquired:
            return None
        if feeds is None or depths is None:
            feeds, depths = load_inputs(root, now)
        report = build_report(feeds, depths, now, sports=active_sports(SPORTS))
        state_path = root / f'logs/sharp_money/{day}.json.gz'
        try:
            state = _read(state_path)
            if (not isinstance(state, dict) or state.get('schemaVersion') != 1
                    or state.get('date') != day or not isinstance(state.get('signals'), dict)):
                raise ValueError('Invalid Sharp Money history archive')
        except FileNotFoundError:
            state = {}
        # A damaged history should surface, not silently erase first-seen prices.
        state = observe_report(report, state, now)
        _atomic_write(state_path, state)
        _atomic_write(output or root / 'static/sharp_money.json', report)
        if upload:
            from shared import uploadFile
            uploadFile('sharp_money', report)
        return report


def demo_report(now=None):
    """Synthetic, explicitly labelled local preview. Never used as a live fallback."""
    now = _stamp(now or datetime.now(timezone.utc))
    state = {}
    for offset in (240, 120, 0):
        observed = now - timedelta(seconds=offset)
        feeds, depths = {}, {}
        for index, (sport, prop) in enumerate(SPORTS.items()):
            game = ('sea @ van', 'car @ gb', 'mil @ tb')[index]
            player = ('example skater', 'example receiver', 'example hitter')[index]
            start = now + timedelta(hours=4 + index)
            prices = {'fd': str(800 - index * 100), 'dk': str(850 - index * 100), 'b365': str(900 - index * 100)}
            feeds[sport] = dict(updated={book: observed.isoformat() for book in prices}, times={game: start.isoformat()},
                                data=[dict(game=game, player=player, prop=prop, handicap='.5', bookOdds=prices)])
            depths[sport] = {}
            for venue, probability in (('kal', Decimal('.12')), ('px', Decimal('.14'))):
                p = probability + Decimal(index) / 100
                payout = Decimal(2000 + (240 - offset) * 5)
                entry = dict(schema_version=1, market_id=f'demo-{sport}-{venue}', updated=observed.isoformat(),
                             expires_at=(observed + timedelta(seconds=300)).isoformat(), starts_at=start.isoformat(),
                             sides=[dict(side='over', orders=[dict(probability=str(p), stake_usd=str(p * payout),
                                                                 opposite_stake_usd=str((1 - p) * payout))]),
                                    dict(side='under', orders=[])])
                depths[sport][venue] = {game: {player: entry}}
        report = build_report(feeds, depths, now=observed)
        state = observe_report(report, state, now=observed)
    report['demo'] = True
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT, help='Local input/cache root')
    parser.add_argument('--output', type=Path, help='Default: static/sharp_money.json under root')
    parser.add_argument('--upload', action='store_true', help='Explicitly publish the Sharp-only feed')
    parser.add_argument('--silent', action='store_true')
    parser.add_argument('--demo', action='store_true', help='Write synthetic local preview; cannot upload')
    args = parser.parse_args(argv)
    if args.demo and args.upload:
        parser.error('Synthetic demo data cannot be uploaded')
    if args.demo:
        report = demo_report()
        args.output = args.output or args.root / 'out_sharp_money/demo.json'
        _atomic_write(args.output, report)
    else:
        report = writeSharpMoney(root=args.root, output=args.output, upload=args.upload)
    if report is not None and not args.silent:
        print(f"Sharp Money: {len(report['data'])} selections; saved {args.output or args.root / 'static/sharp_money.json'}")
        for row in report['coverage']:
            print(f"  {row['sport'].upper()}: {row['status']} ({row['rows']})")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
