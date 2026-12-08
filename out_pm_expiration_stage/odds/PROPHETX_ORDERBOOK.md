# ProphetX NHL ATGS order books

The ATGS page shows ProphetX depth beside PX odds and in the combined prediction-market order book. This covers **1+ goals only**, with independent Yes/No ladders. Existing sportsbook prices, EV calculations and top-price liquidity remain unchanged.

## Running it

**Automatic ProphetX depth collection is disabled by default** after the Linode
CloudFront blocks. Update the collector files and restart the existing loop normally.
All ProphetX scorer, main-market and NBA-prop refreshes skip quietly before
starting threads, writing polling markers, or making requests. Kalshi, Novig,
normal odds collection, EV builds and publishing continue. ProphetX prices from
The Odds API remain available; saved depth retains its original age and expires
normally.

To deliberately re-enable automatic public depth after access is resolved, set
`PROPHETX_DEPTH_ENABLED=true` in the loop's environment and restart it. When
enabled, each scorer, main-market and NBA-prop worker attempts a refresh no more
often than every **10 minutes** for the same date/window. Busy workers defer until
the shared collection slot is free. No extra service or
API key is needed for these public routes.

The next NHL `writeEV` build includes the saved `prophetxDepth` in the ATGS feed and the normal publisher uploads it. Standalone collection does not publish the website by itself.

```bash
# Explicit standalone commands still make public requests, even while automatic
# collection is disabled. Do not run these during a quiet-period/block test.
# Collect once, using the same day's static/nhl/events.json schedule.
python prophetx_atgs.py --date 2026-10-28

# Inspect one player's executable ladder and how far a $100 stake goes.
python prophetx_orderbook.py --search Draisaitl --amount 100

# Optional standalone polling instead of the main loop.
python prophetx_atgs.py --loop --interval 600
```

To lengthen the scorer interval, set `PROPHETX_NHL_DEPTH_INTERVAL_SECONDS` in the
loop's environment (or substitute `MLB`/`NFL`). Values below 600 seconds are
clamped to 600. Main-market and NBA-prop workers use 600 seconds. Don't run an
additional standalone poller alongside the loop.

## Data and sizing

- Reads anonymous **cash** market data from ProphetX's public website routes; these are separate from its authenticated Trading API.
- Discovers NHL events/ATGS markets, then requests each market's dedicated `/order-book` route. The market listing only supplies three levels per side.
- Uses selection `value`: **dollars currently available to stake at that price**. Original maker `stake`/`quantity` is not current executable liquidity. See [ProphetX liquidity field notes](https://docs.prophetx.co/docs/websocket-events).
- Prices and amounts exclude account-specific fees. The tool only reads public data.
- Available Yes is derived from resting No interest, and vice versa. The frontend uses exact rational arithmetic for dollar totals and comparison thresholds; it does not invent contract quantities.
- These are the returned price levels, with at most 100 displayed per side. ProphetX does not document a complete-depth guarantee for the website endpoint. Truncated local displays are labeled.
- Depth expires after 15 minutes or the earlier verified game start. Matching requires the configured Eastern date, canonical teams, a consistent local schedule and uniquely identified player/outcome markets. An empty side stays empty.

All prediction-market depth uses the same 15-minute lifetime, capped at game
start. This covers the normal 10-minute ProphetX interval; failed or deferred
refreshes can still leave gaps. Each book keeps
its actual observation time, including books fetched early in a long sweep;
slower polling and failed refreshes never make old liquidity appear fresh.

`static/nhl/prophetx_depth.json` and refresh markers are generated locally and Git-ignored. Missing, malformed, expired or mismatched depth is omitted. Paid depth does not bypass existing free-feed restrictions.

## Bounds and failures

Collection has four request workers, bounded retries, request timeouts and a
600-second refresh deadline checked between requests and during pacing waits.
All ProphetX requests, including retries and discovery, share a **one-request-per-second**
ceiling in one loop process. The automatic scorer, main-market and NBA-prop
workers also share `logs/prophetx_public_depth.lock`, allowing only one ProphetX
collection at a time across processes using the same checkout. A busy slot skips
the attempt without updating its polling marker. Other providers keep their
existing rates, intervals and deadlines.

Separate Python processes do not share request pacing or the in-memory denial
cooldown. Run one production loop; explicit standalone collectors do not acquire
the automatic collection slot. The worker never holds the shared EV build lock
and cannot accumulate refresh jobs. HTTP failure retains the previous snapshot,
which still expires normally; suspended/invalid books are omitted. Shutdown
cancels pending work and waits at most three seconds for the worker.

Temporary HTTP 429/500/502/503/504 errors and connection/timeouts get at most three attempts. A 429 cooldown applies to all request workers. If a book still fails, queued books stop and the previous snapshot remains unchanged until a later successful refresh.

The loop and CLI report the HTTP status, public endpoint, event/market IDs and attempt count, for example `PublicAPIError (HTTP 503; order-book event=1704703224 market=1700082200; attempts=3)`. Arbitrary exception text, response bodies and query strings are not logged. A failed refresh waits for its normal polling interval before another attempt.

HTTP 403 means the public request was denied, and is never retried within the
request. It pauses all ProphetX public clients in the same process for **20
minutes**, then **40 minutes**, then **60 minutes** on repeated denials. Further
denials stay at 60 minutes; a longer server `Retry-After` is always honored.
A successful listing alone does not reset this backoff: a successful response
after the pause must be followed by at least an hour without another denial
before the next denial returns to the 20-minute minimum. Concurrent responses
from requests already in flight do not multiply the backoff; a longer server
pause can still extend it.

The client logs the original denial once per pause. Waiting requests fail
promptly, and skipped requests do not extend the pause. Collection resumes on
the next scheduled attempt after the pause ends. Cooldown history is in memory
and resets on process restart, so avoid restarting to retry a blocked endpoint.
These are conservative local limits, not a provider-approved quota or a guarantee
against blocking. Recurring 401/403 errors require checking permitted access with
the provider. Restart the odds loop after updating these Python files.

Failures also log a small set of safe response facts: `format=html|json|other`,
whether `retry-after` is present, recognized `edge=cloudfront|cloudflare`, and a
recognized `signal` such as `cloudfront-request-blocked`, `geographic-restriction`,
`browser-challenge`, or `rate-limit-message`. These are evidence, not a guess at
the provider's rule. Raw headers, cookies, request IDs, and response bodies are
not logged. Skipped requests have no response diagnostics.

On December 8, 2026, NFL event `1700060549` / market `1700081212` returned 200 JSON
from Windows but 403 HTML from Linode. Linode's response identified CloudFront,
said `Request blocked`, and had no `Retry-After`. This confirms a host-dependent
access failure at that time, but does not identify the blocking rule. AWS WAF
[rate-based rules can also return 403](https://docs.aws.amazon.com/whitepapers/latest/aws-best-practices-ddos-resiliency/aws-waf-rate-based-rules.html).
After automatic ProphetX requests were disabled for over 20 minutes, the user
reported a single Linode test returning 200. This supports a temporary,
traffic-related block, but does not establish the provider's rate threshold.
The 300-second pause printed during the original diagnostic was the old local
policy, not a confirmed upstream rate limit. Do not raise concurrency or retry
403s more aggressively. Check duplicate
collectors and contact ProphetX with the server IP, endpoint, UTC failure time,
and a request ID captured manually from the response. Their documented
[Market Data API](https://docs.prophetx.co/docs/market-data-integration) is the
supported read-only integration; full order-book requirements should be confirmed
with ProphetX before replacing the public-route collector.

The scorer, main-market and NBA-prop schedulers now check that shared pause before starting workers or writing polling markers. Paused work defers quietly and remains due when access resumes. A pause that races with an in-flight collection also avoids a redundant `attempts=0` failure message. Actual denied requests still log their HTTP status and endpoint; previous snapshot ages are never refreshed on failure.

Sharp Money checks its saved inputs independently every minute while `loop.py -u --loop` runs, with a successful-report cadence of three minutes. It uses its own history/cadence locks rather than the shared EV build slot, and submits to the normal background publication queue. A ProphetX pause does not prevent it from using fresh Kalshi or Novig depth. Its log reports whether each sport has current signals, stale prices, or missing inputs. A full publication queue leaves its timer due for retry; restart the loop to activate the independent worker.

A stale or wrong-day local NHL schedule yields no matching books. Refresh the normal odds/events input for the desired date before collecting. Public website endpoints may change independently of the documented Trading API.
