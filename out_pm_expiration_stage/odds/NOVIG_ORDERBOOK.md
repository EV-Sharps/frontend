# Novig order-book depth

`novig_orderbook.py` reads the anonymous v3 REST catalog directly from Novig.
It shows several executable odds levels, available cash stake at each level,
cumulative stake, and the blended odds for a requested amount. It only makes
GET requests; no API key or account setup is needed for these public reads.

```bash
# Find today's NFL touchdown markets for a player and size a $100 stake.
python novig_orderbook.py --sport nfl --date 2026-10-19 --market-type TOUCHDOWNS --search McCaffrey --amount 100

# List matching market IDs without fetching their books.
python novig_orderbook.py --sport nba --date 2026-10-20 --list --limit 20

# Read one market and save both the raw orders and calculated levels.
python novig_orderbook.py --market-id YOUR_MARKET_UUID --amount 100 --trades 5 --output out_novig/book.json
```

Without `--date`, discovery covers upcoming pregame events over seven days.
`--days`, `--market-type`, `--event-id`, and `--search` narrow it further.
Dates use America/New_York, including games starting after UTC midnight.
`--limit` defaults to five matching markets and can be raised to 100.
Use `--include-live` to include games already in progress. `--market-id`
directly reads that market and bypasses discovery filters.

The reader supports whatever leagues/market types the public catalog returns;
it does not require the older scraper's sport-specific mappings. A list run
can legitimately return no markets when the venue has no matching open board.

## What the numbers mean

- **Take odds:** price available by accepting resting opposing orders now.
- **At this price:** the cash stake available at exactly this price.
- **Cumulative:** total stake through this level, including better prices.
- **Payout:** the winning payout represented by this level's contracts.
- **Blended odds:** total potential payout divided by the total filled stake,
  converted to American odds after walking the levels from best to worst.

For example, if $25 is available at +900 and the next level is +809, a $100
stake cannot all fill at +900. The script calculates the combined payout and
reports whether the returned book can fill the requested amount.

Novig's v3 book contains **bids**. To buy one outcome, take the other outcome's
bid at `1 - price`. Outcome IDs identify the two sides; their array order is
not meaningful. Novig's raw quantity is in **cent-payout contracts**:

```text
winning payout = quantity Ã— $0.01
cash stake     = executable probability Ã— quantity Ã— $0.01
```

The default API request returns its maximum **20 price levels per outcome**.
Every order at a retained price is included. This is deeper than the best
quote, but it is not a guarantee of the entire exchange book. Reaching the
requested depth produces a truncation warning; an amount that cannot be
filled is described as insufficient *returned* depth. Smaller `--depth`
values range from 1 through 20.

Calculations use whole contracts and decimal arithmetic. JSON retains
five-decimal-place dollar values. A residual smaller than one contract is
identified as rounding dust; larger unfilled amounts are depth shortfalls.
All calculations are **before fees**. Raw market fee metadata is saved,
including when fees apply. Live/futures net odds need those fees applied
before use in EV, hedge, or arb decisions. Available orders can change between
reading the book and placing an order.

`--trades N` separately reads recent **completed executions**; these do not
add to available liquidity. The saved trade page retains its `next` cursor.

## Existing collection loop

The existing `novig.py` already downloads raw ladders from the app's batch
endpoint. It now preserves their available levels in `depth` and `main_depth`
inside `static/<sport>/novig.json`, using the same game/prop/player/line keys
as its current prices. No additional requests or faster polling were added.

```json
{
  "market_id": "market UUID",
  "outcome_ids": ["first outcome UUID", "second outcome UUID"],
  "sides": [
    [{"probability": "0.1", "odds": "900", "contracts": 25000,
      "payout_usd": "250.00000", "stake_usd": "25.00000",
      "cumulative_stake_usd": "25.00000", "order_count": 1}],
    []
  ]
}
```

For props/totals the side order is over/under; main moneyline/spread uses
away/home. Use the stored outcome IDs as well. Existing `liquidity` and
`main_liquidity` retain **only stake at the best displayed price**. The added
depth does not change existing EV, hedge/arb, or top-price capacity calculations.
Fresh NHL ATGS depth is published separately for the frontend order-interest popup.

## Loading NHL depth on demand

The `atgs` and `atgs_free` feeds contain a small `depthAvailable` map with
timestamps for each available player/book. Full Novig, Kalshi and ProphetX
ladders live in separate `atgs_depth` and `atgs_depth_free` snapshots. Both
detail snapshots are staged before the compact ATGS feeds. Rows, best-price
liquidity, EV calculations and alternate-goal comparisons are unchanged.

Rendering the table or scrolling through its icons does not download ladders.
Hovering or focusing an icon loads that player's book after a short delay;
clicking also loads it. Opening the player's combined Order books panel checks
Novig, Kalshi and ProphetX for that player, even if the main feed's availability
markers are missing or stale. Freshness comes from the returned depth snapshot.
Requests share a small cache until their snapshot expires, and overlapping
hover/click requests are deduplicated. Polymarket currently contributes its
best quote only; it has no full-depth feed in this integration.

The frontend calls `/api/atgs-depth` with `book` (`nv`, `kal` or `px`), `game`,
`player`, and the game's ISO `start`. The API returns only the selected book,
checks freshness and game identity, and applies the same paid/free access as
the ATGS table. The free snapshot includes only unblurred 1+ player rows.
Responses use `Cache-Control: private, no-store`. Clicks read collected
snapshots; they do not trigger exchange polling or rebuild odds.

Deploy the API and frontend first, then update/restart the odds producers and
run the next NHL EV build to publish the compact feeds and separate depth.
The frontend accepts older inline depth during this transition. Collection
cadences remain unchanged. Prediction-market depth expires after 15 minutes
or game start, whichever comes first.

The scheduled scraper covers NFL touchdown markets, NCAAF, MLB, and NHL ATGS.
`loop.py` refreshes NHL books before its NHL build on each pass, with a two-minute
minimum between attempts, using the configured NHL date and a separate lock
outside EV builds.
Restart the loop after updating. `novig_atgs.py` remains an optional one-off or
standalone collector; NBA writers are unchanged. The public reader above can
inspect any supported catalog market directly.

```bash
python -m unittest test_novig_depth test_novig_orderbook test_novig_snapshot_depth test_novig_queries test_novig_unmapped_teams
```

## Kalshi NHL anytime goalscorers

`kalshi_orderbook.py` provides the same price-ladder and stake-sizing view
for Kalshi NHL **1+ goals** markets. Both YES (over 0.5 goals) and NO
(under 0.5 goals) are included; 2+ and 3+ markets are excluded.

```bash
# All open NHL 1+ goals markets for a game date, including full raw books.
python kalshi_orderbook.py --date 2026-10-28 --all --amount 100 --output out_kalshi/nhl_atgs.json

# One player, or discover tickers without fetching depth.
python kalshi_orderbook.py --search Matthews --amount 100
python kalshi_orderbook.py --date 2026-10-28 --list --all
```

The default window is today through the next six days using the Eastern
calendar. `--date` selects one day; `--days` changes the window. Dates come
from NHL event tickers, not the API's closing or settlement timestamps.
Open markets can include games already in progress. `--search` matches player,
game and ticker text. `--limit` defaults to five; `--all` includes every match
across all pages. `--ticker TICKER` (also `--market-id`) reads one NHL ATGS
market directly. `--event-ticker` restricts discovery to a single game.

Kalshi's current `orderbook_fp` response contains resting bids on both sides.
Buying YES takes NO bids at `1 - price`, and buying NO takes YES bids.
One **whole Kalshi contract pays $1**, unlike Novig's cent-payout quantity.
The script preserves fractional quantities and sub-cent prices, and sizes
stakes in 0.01-contract increments. Use `--whole-contracts` for whole units.
`--depth 0` (the default) requests all levels; a smaller explicit depth can
be set from 1 to 100. The table shows stake available at each price, cumulative
stake, potential payout and blended odds for `--amount`.

Amounts and odds are **before trading fees and balance rounding**. Series fee
metadata is retained as context; event fee overrides can also apply. A partial
fill means the returned book cannot absorb the amount. Rounding dust is only
reported while further executable contracts remain. Books are timestamped,
sequential snapshots and may change before a trade. `--trades N` retains recent
executions separately; completed trades never increase available liquidity.

This is a standalone public-data reader requiring no API key. It writes only
the requested `--output` file and does not schedule polling or publish site feeds.
`--json` prints the report as JSON. Failed collection leaves an existing output
file intact.

The separate `kalshi_atgs.py` collector now feeds the NHL website. It matches
the local `static/nhl/events.json` schedule to Kalshi game dates, collects only
upcoming 1+ goals markets, and atomically saves `static/nhl/kalshi_depth.json`.
The next `nhl.writeEV` build publishes fresh entries in `atgs_depth` and the
filtered `atgs_depth_free` snapshot. Kalshi's
ATGS column and cards have the same depth icon as Novig, with both available
prices and resting-interest views. The combined prediction-market popup uses
the full Kalshi ladder instead of duplicating its best quote.

Restart the existing `python loop.py -u --loop` process after updating. It
starts one background refresh when due, with at least **120 seconds between
attempts**, on the configured NHL date. The collector holds only its own lock;
network waits do not hold the EV build lock or block the remaining loop. Failed
refreshes retain the previous file and observe the same cooldown. Books older
than 15 minutes, or games that have started, are hidden. A one-shot
`python loop.py -u` waits for its refresh before building NHL.

`KALSHI_NHL_DEPTH_INTERVAL_SECONDS` changes the cadence (minimum 60 seconds;
default 120). Longer intervals than 15 minutes can leave gaps in available
depth because stale books remain hidden. For a manual refresh, run
`python kalshi_atgs.py --date 2026-10-28`; there is no need to run an additional
collector process when the main loop is enabled. The optional standalone
`--loop --interval 120` mode is available when the main loop is not running.
Collection has an overall deadline and checks cancellation before requests
and saving. The API free-feed filter excludes the new depth map, matching
the existing Novig access rules. Deploy the odds, frontend and API changes
together for the full integration.

```bash
python -m unittest test_kalshi_depth test_kalshi_orderbook test_kalshi_atgs_depth test_kalshi_atgs_cli test_kalshi_atgs_refresh test_kalshi_atgs_integration
```

Kalshi references: [order-book endpoint](https://docs.kalshi.com/api-reference/market/get-market-orderbook),
[fixed-point prices and quantities](https://docs.kalshi.com/getting_started/fixed_point_migration),
and [fee rounding](https://docs.kalshi.com/getting_started/fee_rounding).

Primary Novig references: [OpenAPI including public routes](https://docs.novig.com/api-reference/spec-files/openapi-v3.json),
[odds-screen book semantics](https://docs.novig.com/affiliates/odds-screens),
[quantity and monetary units](https://docs.novig.com/api/concepts/money),
and [throttling](https://docs.novig.com/api/throttling).


## Home runs and NFL touchdowns

The same Novig, Kalshi and ProphetX order-book panel now supports MLB home
runs (`hr`, over/under 0.5) on Dingers and NFL anytime touchdowns (`attd`,
over/under 0.5) on TDs. First scorers and 2+/3+ lines are excluded. Amounts
retain the existing before-fee available-stake meaning; depth does not
change the EV calculation or imply that resting orders have traded.

`mlb.writeEV` publishes compact `dingers` / `dingers_free` odds with separate
`homers_depth` / `homers_depth_free` details. `tuddys.writeEV` publishes compact
`attd` / `attd_free` with `attd_depth` / `attd_depth_free`. Both details are
queued before the corresponding odds. The API serves one player and venue
via `/api/homers-depth` or `/api/attd-depth`, with the same `book`, `game`,
`player`, and ISO `start` parameters and tier restrictions as NHL. Full books
load on demand, and free books expose only visible 0.5 rows.

`loop.py` refreshes Kalshi and ProphetX before the MLB and NFL builds. Each
sport/venue has its own background worker, lock, and 120-second attempt
cadence. In the loop, NFL covers today (Eastern time) through the configured
NFL date, inclusive; that date is the cutoff, not the start. The log prints
both dates. MLB uses its configured slate date and matches doubleheaders by
start time. Standalone NFL collectors still use seven days starting at their
`--date` (today by default).
Novig reuses its existing collection without additional book requests.
All three venues keep a maximum 15-minute depth lifetime capped at game
start; failures retain the previous file but do not extend its freshness.
Snapshots and poll markers remain local and are ignored by Git.

One-off collection is available with `--sport mlb` or `--sport nfl` on
`kalshi_atgs.py` and `prophetx_atgs.py` (NHL remains the default). Interval
overrides are `KALSHI_MLB_DEPTH_INTERVAL_SECONDS`,
`KALSHI_NFL_DEPTH_INTERVAL_SECONDS`, `PROPHETX_MLB_DEPTH_INTERVAL_SECONDS`,
and `PROPHETX_NFL_DEPTH_INTERVAL_SECONDS`, with a 60-second minimum.

Deploy the API and frontend changes, then update and restart the existing
Linode loop to collect and publish these feeds. No new persistent process
is required.

## Sharp Money local preview

`sharp_money.py` compares sportsbook scorer prices with same-side resting
interest from the three existing depth collectors. It includes NHL ATGS,
NFL ATTD and MLB home runs at 0.5, with separate offers for each eligible
betting book. Circa, Pinnacle and exchanges are excluded as betting books.
Only levels with a strictly better implied price than the sportsbook's
break-even price contribute support. Resting stake and opposite available
stake stay separate. Price advantage is before fees and is not estimated EV.

```powershell
# Build from existing local prices/depth; no downloads or uploads.
python sharp_money.py

# Generate clearly labelled synthetic data for interface testing.
python sharp_money.py --demo

# In the sibling api directory: isolated loopback API, synthetic data by default.
node sharp_money_local.mjs --port 5051

# Or serve the real local report (stale quotes are deliberately hidden).
node sharp_money_local.mjs --port 5051 --file ../odds/static/sharp_money.json

# Serve the sibling frontend on loopback, then open the URL below.
python -m http.server 8832 --bind 127.0.0.1 --directory ../frontend
```

Open `http://127.0.0.1:8832/sharp-money.html?api=http://127.0.0.1:5051`.
The API override works only from localhost and only targets a loopback host.
The standalone local API imports no production credentials and never falls
back to a remote feed. Synthetic data is marked as demo; betting links are
disabled. `--demo --upload` is rejected.

The normal loop builds `static/sharp_money.json` and publishes the private
`sharp_money` feed every three minutes, on the next available loop turn.
It runs after the sport refreshes through the shared background publication
queue. Rejected builds remain due; accepted uploads persist for retry if
storage is unavailable. Set `SHARP_MONEY_UPLOAD=0` for local-only loop testing;
standalone `python sharp_money.py` still requires `--upload` to publish.
The deployed `/api/sharp-money` endpoint requires Sharp access and
rechecks expiry on every request. There is no free-feed fallback.

Sportsbook quote observations expire after five minutes; prediction-market
depth expires after 15 minutes. Both are capped at game start.
Daily compressed ledgers in `logs/sharp_money/YYYY-MM-DD.json.gz` preserve
the first observed price/support and at most 120 recent points per offer.
Repeated reads of the same depth capture do not inflate observation counts.
Old daily ledgers remain available for later outcome and closing-price
analysis; this first version does not claim historical ROI or grade results.
All generated reports, ledgers and poll markers are Git-ignored.

```powershell
python -m unittest test_sharp_money test_sharp_money_io
# Sibling api directory:
node --test sharp_money_route.test.mjs sharp_money_local.test.mjs
# Sibling frontend directory (requires Playwright):
python tests/sharp-money.py
```


## Main-line prediction-market depth

The main tables now offer on-demand order books for full-game moneylines,
spreads, game totals and team totals. Novig's existing batch collector also
collects consensus main lines for NHL/NFL and now NBA/WNBA; MLB/NCAAF retain
their existing main lines. Kalshi and ProphetX main collectors currently
support NHL, NBA, NFL and MLB. Period markets and three-way markets are not
mapped into these full-game books.

`loop.py` polls Kalshi/ProphetX main depth outside the EV build slot, with a
three-minute persisted attempt interval per sport/source. Only scheduled,
unstarted games and matching lines from the local odds feed are requested.
Workers are bounded and cancel on shutdown. Transport failures retain the
previous file; readers still reject its depth after 15 minutes or kickoff.
Novig retains its existing two-minute polling interval.

Each main writer publishes `<sport>_main_depth` before its main table feed.
The table carries only `mainDepthAvailable[game][prop][line][book]` timestamps;
ladders are fetched on interaction through `/api/main-depth` with `sport`,
`book`, `game`, `prop`, `line`, and the ISO game `start`. Access matches the
main table (Sharp, or the existing development/trial setting). Requests read
collected snapshots and never query an exchange directly.

Moneyline uses the internal line key `0.5`. Spread keys always represent the
away-team handicap, even when a home-team row is selected; total keys are the
exact posted threshold. Moneyline/spread sides are away/home and totals are
over/under. Do not substitute another threshold or period. Kalshi NFL
moneyline is omitted because a tied result makes NO(team wins) different from
the opposing team winning. Kalshi/ProphetX integer lines are omitted from this
binary integration because of push/settlement differences.

The dialog separates available-to-take stakes from resting-maker stakes.
All sizes are before fees; resting bids are not completed bets or estimated
fair value. Full ladders are not added to the main EV/analysis rows, and this
change does not add main lines to the Sharp Money scanner.

```bash
python main_market_collectors.py --source kalshi --sport nhl --date 2026-10-28
python main_market_collectors.py --source prophetx --sport nba --date 2026-10-28
python -m unittest test_main_depth test_main_depth_refresh test_main_market_collectors
# In api:
node --test main_depth_route.test.mjs
# In frontend:
node --test tests/main-depth.cjs
```

Deploy the API and frontend changes before restarting the odds loop. The
backend integration has been tested locally; these edits do not deploy it.

## NBA player-prop depth

The NBA, points/rebounds/assists and threes pages support Novig, Kalshi and
ProphetX order books on the selected primary lines. The first rollout covers
full-game `pts`, `reb`, `ast` and `3ptm`, before tipoff. Each player/statistic
gets one exact half-point threshold; other alternates retain their usual odds.

`nba_prop_selection.py` selects the line from local `static/nba/odds.json`.
It requires paired prices from at least two independent sportsbook sources,
prefers the greatest paired-book coverage, and breaks ties by median normalized
over probability closest to 50%. Exchanges do not choose the primary line, and
BetRivers/Kambi coverage counts as one source. A venue must offer that exact
player/statistic/threshold; its nearest alternate is never substituted.

`loop.py` runs the three collectors independently every four minutes, outside
the EV build slot. Failed attempts keep the prior file and wait for the next
interval. Each sweep fetches at most 200 matching markets per venue, prioritizing
the earliest tipoff and then sportsbook coverage. Its `collection` metadata
reports selected, matched, requested and deferred market counts. Games without
eligible lines and games that have started make no depth requests.

Novig batches up to 50 books per request; NBA props have their own four-minute
worker and do not increase the two-minute main-line refresh's market list.
Kalshi batches up to 25 tickers using repeated `tickers` query parameters and
validates the complete returned ticker set. There is no automatic fallback to
hundreds of single-book requests. ProphetX fetches one exact market line per
request. For the saved October 27 four-game slate, the selection yields 178
primary lines: 177 offered by Novig, 84 by Kalshi and 178 by ProphetX. That is
four Novig batches, four Kalshi batches and 178 ProphetX depth calls, plus
discovery and any bounded retries. This is a saved-slate estimate, not a quota
guarantee for another date.

Shared request pacing within one Python process limits Kalshi to three request
starts per second, ProphetX to four, and Novig to two logical requests. Venue
cooldowns are shared across main, scorer and NBA clients. Existing Novig adapter
retries are bounded but occur inside those logical requests. These are
process-wide gates, not a host-wide limit for unrelated standalone processes;
the persisted refresh locks still prevent duplicate sport/source workers.

Collectors write Git-ignored `static/nba/{source}_props_depth.json` files.
`nba.writeEV` publishes a separate `nba_props_depth` feed before its table
uploads. Tables contain only `propDepthAvailable` timestamps, indexed by game,
prop, player, line and book. The details load through `/api/nba-prop-depth` on
interaction, so visitor traffic never calls exchanges. The endpoint requires
Sharp access (or the existing development override); free table variants do
not carry the depth manifest.

Depth expires after 15 minutes or tipoff, whichever comes first. Original
observation times remain intact when republishing. Available-to-take and resting
interest are separate views, sizes are before fees, and fractional Kalshi
contract quantities are preserved while displayed dollars omit cents.

```bash
python nba_prop_collectors.py --source novig --date 2026-10-28
python nba_prop_collectors.py --source kalshi --date 2026-10-28
python nba_prop_collectors.py --source prophetx --date 2026-10-28
python -m unittest test_nba_prop_selection test_nba_prop_collectors test_nba_prop_depth test_nba_prop_refresh test_depth_request_pacing
# In api:
node --test nba_prop_depth_route.test.mjs
# In frontend:
node --test tests/nba-prop-depth.cjs
```

Deploy the API/frontend updates and restart the odds loop to enable the full
path. Local verification does not deploy or start a production collector.
