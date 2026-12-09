# Website assistant beta

`assistant.html` is the Ask AI page. The Express route validates the existing
Supabase login, checks admin/Sharp access on the server, reserves a usage allowance,
then calls the OpenAI Responses API. An MCP client and server communicate inside
the API process using the official SDK. No public MCP endpoint or extra host is
needed for this website chat.

The separate Sharp-only ChatGPT/Claude connector is implemented behind
`ASSISTANT_MCP_ENABLED=false`. See [MCP-CONNECTOR.md](MCP-CONNECTOR.md) for its
OAuth setup, membership checks, local validation and deployment steps. It shares
these data tools without calling the website chat route or OpenAI API.
Both the website chat and connector include `search_market_history` and
`get_price_history`, with PNG price charts for player props and main markets. These use the current day's
periodic Movement captures, preserve missing prices and retain Sharp-only access.
Its five additional tools search main markets, compare exact selection prices,
read exchange depth, search player-prop arbs/middles using the site's engine, and
report data freshness/coverage. The remote connector now exposes sixteen tools;
see MCP-CONNECTOR.md for supported markets, arguments and snapshot limitations.

Eleven read-only tools search player props for NBA, NHL, NFL, MLB, WNBA, college
football/basketball, soccer and the World Cup, fetch selection details,
calculate positive EV against Circa, Pinnacle, Novig, Kalshi, Polymarket or ProphetX, discover markets, search the
published Recommendations build, rank NBA/NHL/NFL Devig Results, compare the older
cheat-sheet preset records, rank the biggest moves from Movement, discover recorded
price histories, graph a selection's captured prices, and explain site terms.
Separate scorer feeds are NHL `atgs`, NFL `attd` (page `tds`), and MLB `dingers`
(market `hr`) and `strikeouts` (market `k`). Soccer `shots` and `sot` remain
distinct from NHL `sog`. Movement also supports UFC, college baseball and NFL
preseason. Empty seasonal feeds return no current results; they are not treated
as unsupported sports. Historical reports remain NBA/NHL/NFL only.
Responses contain source links and source timestamps. No bets,
account changes, or table changes are performed.

For a named selection's price movement through the day, the website uses history
discovery followed by `get_price_history`, rather than requiring a fair-value
Movement ranking. One-sided quotes and started/stale event histories remain
available. The response includes up to three bounded PNG `charts`, rendered by
the existing server chart renderer and displayed inline with download links.
PNG data is kept out of the model input and browser conversation history; only
the structured prices and chart availability go to the model. Chart collection
is scoped to one authorized request, and repeat renders of the same selection,
side, window, books and scale replace the earlier attachment. Missing histories
produce no graph, and renderer failures retain the price data for a text answer.

The frontend includes 265 searchable quick questions in `assistant-presets.js`,
grouped by topic and sport. Selecting one sends it through the same chat route
and allowance as a typed question. Live EV questions offer Worst (default),
Probit, Multiplicative, Additive and Power in the EV devig method selector; the
chosen method appears on the cards and in the submitted question. The picker remains available below the
conversation. Answers render bold text, simple lists, tables, headings and inline code
using DOM text nodes; model HTML is never executed. Assistant asset URLs are
versioned in `assistant.html` so a page refresh loads formatting/UI updates.

EV references are `circa`, `pn`, `nv`, `kal`, `poly` and `px`; each has quick questions
for the supported markets. Full-name aliases also normalize to these feed codes
before validation of the reference, result caching and source-link creation.
The EV tool uses the requested reference book's raw two-sided odds at the same line
and side, with the odds pages' devig formulas. Its default `worst` method takes
the minimum of power, multiplicative and additive; `probit` is also available.
Best-price searches exclude Circa/Pinnacle as betting books and adjust Kalshi,
Novig and ProphetX betting prices for the fees modeled by the site; reference quotes
remain raw, matching the odds pages. Polymarket is also supported as a betting book.
Unsupported books are
excluded. Only player props for upcoming games with known start times, half-point lines and quotes
updated within ten minutes qualify. Missing reference sides are not inferred;
missing/stale prediction-market quotes return skip reasons, not an unsupported-reference claim.
Mixed feeds' team markets are excluded from prop searches and EV calculations
so a moneyline or spread is not presented as an over/under player prop.
Game dates use America/New_York; a following-day UTC timestamp is not evidence
that the slate is stale. Source timestamps are displayed in Eastern time.

Betting-book inputs accept the supported feed codes and named aliases, including
`draftkings` → `dk`, `fanduel` → `fd`, `novig` → `nv` and `prophetx` → `px`.
Aliases are normalized before filtering, result caching and source-link creation;
unsupported books are rejected instead of silently returning no matching prices.
`get_prop_details` returns raw over/under quotes with each book's timestamp, age
and freshness status. Use it for price follow-ups and disputed missing quotes:
no qualifying EV result does not establish that the underlying quote is absent.

## Efficient build access

`assistant-datasets.mjs` is the dataset allowlist used for discovery, routing and
access. `assistant-data.mjs` creates one data service per API process, shared by
all chats. Access is checked before reading or reusing a dataset; Sharp and free
odds use separate snapshot keys. Recommendations require Sharp access.

- Decoded snapshots and player/market/game/line indexes are reused by published
  version. Concurrent readers share one load. The LRU retains at most 16 entries
  and an estimated 64 MiB of parsed data/indexes; this is a cache budget, not a
  limit on total process memory. Oversized entries are processed without retention.
  Odds snapshots allow up to 128 MiB decoded input, then drop logs, charts and
  unrelated page fields. Only selection identity, quotes, hit rates, timing and
  access/liquidity flags are retained; the cache budget measures that compact data.
- Filtered results use a separate 128-entry, 2 MiB cache keyed by build version,
  access tier and filters. EV results expire within 60 seconds and at quote-age,
  future-timestamp and game-start boundaries. Displayed quote ages use the current
  request clock. A new build invalidates calculations immediately when the
  existing API snapshot cache observes it.
- Published recommendations retain their build's EV and floor EV. Each request
  rechecks the report date, quote/reference freshness and start-time buffer.
- Devig Results supports object, indexed and chunked builds. Only the requested
  price source and relevant parts are read, one at a time, with digest and metadata
  checks. Repeated historical queries share work and cache their compact ranking
  for ten minutes or until the build version changes. Equivalent reference blends
  are deduplicated across parts; different strategies are kept separate.
- Tools return short selected rows, never whole builds. Individual results are
  capped at 20 KB. Extra book quotes/hit-rate samples use `get_prop_details` only
  when requested. Stable model instructions precede conversation and current time.

Historical queries have a 45-second work deadline, at most 256 manifest parts
and 512 MiB of selected raw parts. Each part is bounded to 16 MiB gzip / 128 MiB
decoded. Missing opening/Kelly data is reported as unavailable. Published history
is aggregated in code; the model does not calculate returns from pasted tables.
Caches are process-local: replicas each maintain their own cache. They reduce data
processing and prompt size, but each chat still uses the model and the configured
per-user/global allowances.

`search_biggest_moves` reads the Sharp `line_movement_<sport>` builds and reuses
the API's existing `line_movement.mjs` engine, injected by `integrate.py`. The
decoded/prepared histories share the bounded snapshot cache. The engine reuses
window/reference/side calculations while checking freshness and game starts on
every request. No entire quote histories are sent to the model.

Movement supports the page's sports and 1h/3h/6h/12h/today windows, with market,
player/team, game, direction, side and reference filters. Defaults match the
page: 6h, first market side and sportsbook consensus. Results report fair prices,
probabilities, changes in percentage points, matched reference books and capture
times. They exclude started games, captures over 60 minutes old, missing matched
pairs and zero moves. Movement uses multiplicative devig; the Live EV method
selector applies to the separate current-EV questions. Movement is historical
capture data, not a live price or an EV recommendation.

## Start locally

1. Use Node 20.19+ and run `npm ci` in this directory.
2. Run `npm test` here.
3. Preview the API integration from the frontend checkout:
   `python assistant-backend/integrate.py ../api`.
4. Install local source with `python assistant-backend/integrate.py ../api --apply`,
   then run `npm install` inside the API checkout to update its lockfile.
5. Add the values from `.env.example` to the **API service's** environment. Set
   `OPENAI_API_KEY` to a project API key. Keep `ASSISTANT_ACCESS_MODE=admin` for
   private testing with Supabase user `fdbcf9b5-1350-415c-99cd-87440fbaa164`.
   Choose a private, writable `ASSISTANT_USAGE_FILE`
   outside the frontend, e.g. `./data/assistant-usage.json` for local use.
6. Set `ASSISTANT_ENABLED=true` and `SITE` to the frontend origin (e.g.
   `http://localhost:3000`), then start the API at localhost:5001 as usual and
   serve this frontend checkout at that origin. Open `/assistant.html` or **Ask AI (Beta)**
   in the page picker. Local requests work without signing in.

Local access requires a loopback API connection and Host, a browser Origin matching
the configured loopback `SITE`, and `NODE_ENV` other than `production`. Local chats
use Sharp data and share the `local-development` usage allowance. The assistant
still requires `ASSISTANT_ENABLED=true`, `OPENAI_API_KEY`, and a private writable
`ASSISTANT_USAGE_FILE`; missing settings are shown on the local page. Other requests
continue to require the normal admin/Sharp login.

The integration does not enable the assistant, create credentials, modify
account billing, start a service, or deploy changes. It defaults to unavailable
unless every required setting is present. Never put API keys in the frontend,
browser storage, a prompt, or a committed `.env` file.

## Access

The default `admin` mode admits only Supabase user
`fdbcf9b5-1350-415c-99cd-87440fbaa164`, with Sharp data access for testing.
All other accounts are blocked, including paying Sharp members. Both the status
and chat endpoints validate the login before checking access. Rejected requests
do not reserve quota, initialize MCP tools, or call OpenAI.

When ready to launch, explicitly set `ASSISTANT_ACCESS_MODE=sharp` on the API
service and restart it. This admits the admin plus accounts whose server-side
profile tier is `sharp`; free and Analyst accounts remain blocked. Membership
is checked on every request, including after a downgrade. Invalid access modes
disable the assistant. The old `ASSISTANT_USER_IDS` setting no longer grants
access and can be removed.

Ask AI (Beta) appears in the site's page picker as a Sharp feature. The member
rollout settings are in `.env.production.example`: Sharp access, 20 questions
per member per UTC day and 10,000 shared questions per UTC month. Keep the
production API key in service secrets. The local `.env.example` retains admin
access and a 1,000-question test cap by default.

## Pro credits and API access

As checked on December 3, 2026, eligible paid ChatGPT Pro subscriptions can claim
monthly API credits matching the $100/$200/$500 Pro tier. Claim the benefit in
ChatGPT **Settings > Billing**, linking an API organization you own with the same
email. The subscription must be at least seven days old; the first grant is
prorated and unused credits expire with the billing cycle. Verify the benefit
in your own account before enabling paid requests.

- [Official eligibility and activation guide](https://developers.openai.com/api/docs/guides/chatgpt-api-credits)
- [Create an API key](https://platform.openai.com/api-keys)
- [API usage](https://platform.openai.com/usage)
- [OpenAI Developers plugin](https://chatgpt.com/plugins/openai-developers?open_in_app)

An embedded assistant uses API billing. A Pro chat login alone does not supply
the website's backend with an API credential. Use a key belonging to the API
organization receiving the credits. The implementation defaults to GPT-6 Luna.

Each model response allows 3,000 output tokens, including hidden reasoning.
If OpenAI returns `incomplete` with reason `max_output_tokens`, the same step is
retried once per question with a 6,000-token limit, retained for the remaining steps.
Completed tool results are reused; truncated text and function calls are not replayed
or executed. This recovery reserves no additional member question and shares the
existing 60-second deadline and cancellation signal. Other incomplete/failed responses
are not retried. The existing three-tool-lookup limit still permits a two-reference EV
comparison; playful rankings are labeled separately from the verified betting data.
Finish failures appear as `[Ask AI] Response did not finish` with status/reason,
request ID, token limits/usage and whether recovery will run, without answer or prompt text.

Provider failures appear in API service logs as `[Ask AI] OpenAI request failed`
with the HTTP status, a recognized error code, request ID and validated provider
rate-limit/reset headers when present. Raw provider
messages, prompts, credentials and account IDs are not logged or returned.
Chat errors also include `provider_code` for troubleshooting. A provider
`rate_limit_exceeded` means the model's request/token rate limit; billing and
credit codes require checking the corresponding OpenAI account settings.
These are separate from the site's daily and monthly question allowances.
Lowering `ASSISTANT_MAX_CONCURRENT` to `1` reduces bursts, but does not enforce
a per-minute rate: one question can make multiple provider calls. Check the
project's model RPM/TPM limits before increasing concurrency.
Temporary rate-limit failures may retry at most twice per question. Retry-After
delays (seconds or HTTP dates) take precedence, with retry-after-ms supported;
otherwise retries use exponential backoff with jitter. A delay over ten seconds
returns the error rather than retrying too early. Waiting respects cancellation
and the existing request deadline. Retries do not reserve another member
question. Billing and unknown failures are not retried.
When rate-limit retries stop, the service observes the provider's Retry-After
cooldown (or one minute when no delay is provided). New and queued questions
check that shared cooldown before reserving allowance or initializing tools.
The response shows the actual remaining wait, includes `retry_after_seconds`
and a Retry-After header, and does not assume every rate limit clears in a minute.
The first admitted attempt still counts, including any partial provider work.
This cooldown is in memory for the single-replica beta; restart the API after
changing the provider's limits or key to clear an obsolete cooldown.

## Beta limits and deployment

The member beta configuration allows 10,000 questions per UTC calendar month
across all members and 20 per user per UTC day. The code's fallback remains
1,000 monthly questions unless explicitly configured. Accepted attempts count
even if a provider request fails or the user cancels after admission. Each
question permits at most four model rounds plus two rate-limit retries,
three tool calls, 1,200 output tokens per model request, and a 60-second deadline.
Conversation text and tool results are bounded. These are request/token controls,
**not an exact dollar spending cap**. Review actual API usage and configure the
project's spend controls before expanding access.

The backend processes three questions concurrently by default; the production
example starts with one while the project's model rate limits are evaluated. Up to 20 more
may wait FIFO for up to 15 seconds within the overall 60-second request deadline.
Only one active or waiting question is allowed per member. Queue cancellations,
timeouts, full queues and access denials consume no allowance. Access is checked
again after waiting. Configure `ASSISTANT_MAX_CONCURRENT`,
`ASSISTANT_MAX_QUEUED` and `ASSISTANT_QUEUE_TIMEOUT_MS` to change these bounds.
Increase concurrency after checking the deployed API's rate limits and latency.

Use **one API replica** and put `ASSISTANT_USAGE_FILE` on a persistent volume.
Reservations are serialized and written atomically. A corrupt or unwritable
ledger fails closed. Multiple processes/replicas require a transactional shared
quota store before rollout. Omitting the access mode keeps access admin-only.

Deploy the frontend and API changes together, with the API initially disabled.
Configure one replica, a persistent volume mounted at `/data`, and the API key
in Railway. Apply `.env.production.example` (preserving the existing secret),
including `ASSISTANT_ACCESS_MODE=sharp`, then enable the beta after both code
deployments are ready. Verify a Sharp member can ask a question and free/Analyst
accounts are denied. The
existing API `SITE` setting must point to the deployed frontend so preset files
can be fetched. Restart the API after changing feature settings.

The browser keeps conversation history only in memory and clears it on account
changes. The API sends the necessary chat/tool context to OpenAI with
`store: false`; provider retention policies still apply. The quota file contains
user IDs and counts, not questions or answers. Model output is rendered as text;
only links returned by the server's tools are displayed as sources.

## Verification

- `npm test` in this directory exercises real MCP discovery/calls, argument
  validation, recorded metrics, Sharp-feed access, admin/Sharp gating, model
  tool loops, persistent allowances, shared-cache concurrency/expiry, published
  recommendations and historical parity with the Devig Results page using
  mocked model responses, plus queue fairness/capacity/cancellation and access
  checks after queueing without consuming waiting users' allowances.
- `python -B tests/assistant-browser.py` in the frontend exercises desktop/mobile
  chat, sign-in, errors/retry, source links, and clearing history on sign-out.
- `npm run test:movement` uses the adjacent `../api` checkout's actual Movement
  engine to check ranking parity, filters, freshness, shared cache behavior,
  MCP calls and the chat route. Run it when changing movement integration.
- No paid model call is made by these tests.
- `npm run test:markets` checks the five remote market tools against the adjacent
  API's arb and depth engines, including freshness, fees, side identity and access.
