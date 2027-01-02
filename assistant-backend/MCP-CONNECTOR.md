# EV Sharps connector for ChatGPT and Claude

The connector exposes sixteen read-only research tools through `POST /mcp`: the
eleven Ask AI tools (including market history/charts) and five market research tools.
Members connect their EV Sharps account once, then ask questions in
their chosen app. ChatGPT's @ picker requires that the app has been connected;
the website alone does not add an app to either platform's directory.

Initial access defaults to `ASSISTANT_MCP_ACCESS_MODE=admin`: only verified
Supabase user `fdbcf9b5-1350-415c-99cd-87440fbaa164` can connect, including consent
and every tool request. Other users are denied even if they have Sharp membership.
This test mode does not require the admin's profile to carry a paid tier.

For member rollout, explicitly set `ASSISTANT_MCP_ACCESS_MODE=sharp`. In that mode,
only `profiles.tier = 'sharp'` passes, with no admin, localhost, Free or Analyst
bypass. Access is checked on every MCP request and again after waiting for a
processing slot. A downgrade denies the next request; already returned results
cannot be withdrawn from the user's conversation.

## ChatGPT self-service setup for the existing EV Sharps deployment

1. In the Supabase SQL editor, run the updated `assistant-mcp-hook.sql` as postgres.
   This replaces the EV Sharps hook function and preserves other client rows.
   Keep the existing Custom Access Token hook enabled. Merge any custom changes
   to that function first. The callback check expects Supabase's
   [OAuth client schema](https://github.com/supabase/auth/blob/master/internal/models/oauth_client.go).
2. Deploy the two updated API files `assistant-mcp.mjs` and `assistant-mcp-auth.mjs`.
   Set `ASSISTANT_MCP_CHATGPT_DCR=true` on Railway. Keep the existing client IDs
   for the directory draft and Claude. Leave the current access mode in place
   for testing. Switching to admin restricts **all** connections to the owner.
3. In Supabase Authentication → OAuth Server, enable dynamic client registration.
   This opens registration project-wide. The token hook and Railway only accept
   dynamic registrations with a single ChatGPT callback. Other clients still
   require manual approval. Verify that the discovery document below now lists
   a `registration_endpoint`.
4. Create a fresh custom MCP plugin on ChatGPT web using the URL below and
   OAuth dynamic registration. Do not supply credentials. Test `get_data_status`
   in a new chat and confirm the tool call. If blocked, check Auth logs for
   registration or token errors. Never allow arbitrary redirect URLs.
5. For member access, verify `ASSISTANT_MCP_ACCESS_MODE=sharp`, check a Sharp
   and a free account, then publish the frontend. No Claude changes are needed.

To stop self-service ChatGPT connections, set `ASSISTANT_MCP_CHATGPT_DCR=false`
and disable Supabase dynamic registration. Keep the token hook enabled.

## Source and runtime

- `assistant-mcp.mjs`: stateless MCP HTTP endpoint, discovery, consent eligibility,
  host/origin validation, 16 KB input limit, one message per request, three active
  requests and twelve queued requests per process. Parallel tool calls are
  supported, with 120 authenticated requests/minute/member and a 60-second deadline.
- `assistant-mcp-auth.mjs`: JWKS verification (ES256/RS256), exact issuer and single
  resource audience, expiration, registered client, connector purpose and role.
  It also rejects OAuth connector tokens at the other Express endpoints.
- `assistant-tools.mjs`: shared registration of the existing tools; website chat
  still wraps these in an in-memory MCP client. Odds calculations and output
  formats are unchanged. Remote tools add titles, OAuth metadata and guidance.
- `assistant-connect.html`, `.css`, `.js`: account sign-in, explicit consent,
  requested identity scopes, and disconnect controls using Supabase's OAuth API.
- `assistant-mcp-hook.sql`: manually reviewed Supabase token isolation setup.
- `assistant-price-history.mjs`: selection discovery and raw prices from the
  existing Movement snapshots, including main markets.
- `assistant-price-chart.mjs`: bounded PNG rendering using `@resvg/resvg-js` and
  a bundled Noto Sans font. No browser, external chart service or public chart URL.
  The font is distributed unchanged with its SIL Open Font License in `assets/`.

## Current EV references and blends

`search_positive_ev` accepts any syntactically valid `bookOdds` feed code, not a
fixed reference-book list. `get_available_markets` reports the codes actually
present, both across the sport and per market. A missing/stale book is a data
coverage issue, not an unsupported reference. Sharp access checks still apply.

```json
{"sport":"nhl","prop":"atgs","side":"over","reference_book":"circa+pn+espn","method":"worst"}
{"sport":"nhl","prop":"atgs","reference_book":"circa+pn+espn","reference_weights":[2,2,1],"reference_policy":"all"}
```

Full-name aliases work. Saved `book+book;weight+weight` syntax also works; do not
combine inline and separate weights. The default is equal weighting. Zero
disables a reference. Probabilities are devigged per book before weighting,
matching the website's `getFV`/`averageDevigs`; raw odds are never averaged.

`one_sided: "site"` (default) matches the website: an over-only reference uses
the site's normally 7% overround estimate, with its longshot clamp and American
price truncation. An under reference derived from an over-only quote uses the
site's complement of the raw over probability. The returned `basis`, assumed
overround and estimated opposite price distinguish these assumptions from
paired quotes. Estimated prices are never executable offers or market depth.
Use `one_sided: "exclude"` to require paired prices.

`reference_policy: "available"` (default) renormalizes usable positive weights;
`"all"` requires every positive-weight reference. Results identify every used
reference, its weight, price, fair probability and timestamp, plus omitted
references and reasons. Quote freshness, restricted quotes, game starts and
half-point player-prop eligibility remain enforced. Explicit blends may include
the betting book as on the website; `betting_book_in_reference` labels that
overlap. A single reference still excludes its own betting offer.

Use `next_offset` to continue a result set. Pages may contain fewer than `limit`
rows to keep detailed blend provenance within the MCP output limit. Cached
results retain separate weights/policies and refresh each reference's age.
The hosted API must be deployed with these modules before connected clients
receive the expanded tool schema. No browser access or manual blend math is
needed for supported calculations.

## Due / gap z-scores

`search_props`, `get_prop_details` and `search_positive_ev` include the existing
row's Due statistics alongside their other results. The compact snapshot cache
retains the scalar summaries in `due` and `homerLogs`; `btwn` history arrays are
excluded. The original statistics are not recomputed from hit rates or prices.

- `due_z_score`: the displayed median-based score, or `null` when missing.
- `due_z_score_source`: `due.g.z_median` for NHL goals or
  `homerLogs.pa.z_median` for MLB home runs.
- `due_gap_unit`: `games` or `plate_appearances` (the z-score itself is unitless).
- `due.g` and `homerLogs.pa`/`bbe`: supplied `streak`, `med`, `avg`, `sd`,
  `z_median`, `z` and `diff`, plus the available last-event labels and HR close
  counts. The primary HR score remains PA-based; BBE and mean-based `z` never
  silently replace a missing displayed score.

Zero and negative scores are retained. Missing/invalid numbers remain `null`.
Under selections keep the same published event-gap statistics, without a sign
flip. These fields describe historical gaps and do not change devig, EV,
hit-rate filtering or ranking. A positive score is not a higher next-game win
probability. For example: "Show the top NHL ATGS overs versus Circa/PN/ESPN and
include each player's Due z-score, games since a goal and median gap."

## Price-history tools

`search_market_history` finds player props or main markets by sport, game, market
and search text. Use `scope: "main"` for moneylines, spreads, totals, team totals
and captured period markets; `scope: "player_props"` restricts results to players.
It returns stable selection IDs, side labels and the correct spread line for
each side. Distinct events, alternate lines and periods remain separate.

`get_price_history` accepts an ID and a required side index from that search. It
returns timestamped raw American prices, per-book first/last summaries, source
links and, by default, a PNG chart in the MCP image content. Clients that consume
structured results can also draw their own chart. Choose up to four book codes;
`scale: "american"` labels odds on a continuous probability-scaled axis, while
`scale: "probability"` labels raw implied probabilities. These are not devigged
fair values. All prices are before fees.

Example tool calls (use an actual returned ID, not this placeholder):

```json
{"name":"search_market_history","arguments":{"sport":"nba","scope":"main","market":"spread","search":"boston","window":"today"}}
{"name":"get_price_history","arguments":{"sport":"nba","id":"<returned 24-character id>","side":1,"books":["dk","fd"],"window":"today","include_chart":true}}
```

The chart covers the complete chosen window. The structured prices have up to
60 points per page; use `next_offset` with `include_chart: false` for more data.
Chart output is bounded to 1120×640 pixels, four books, at most 1002 observations
and 512 KiB of PNG data. Text output is limited to 32 KiB for this tool. The API
queue and per-member rate limit also cover rendering. If rendering fails, the
prices remain available and the result explicitly reports that no chart was made.

These histories use the current Eastern-time day, with 1h/3h/6h/12h/today windows.
They are periodic captures, typically every 30 minutes, rather than continuous
ticks or arbitrary multi-day archives. A late-day event's prior-day prices are
not substituted after midnight. Stale and started-event histories are labeled
and remain available for historical inspection. Missing quotes break the chart
line; carried window-start values retain their original observation time and
use open markers. Main spread signs follow the selected team, and soccer
three-way moneylines preserve the draw and home indices.

The website chat and remote connector both register these history tools when
the Movement engine is wired. Website answers attach generated PNGs directly
to the authenticated response and display them inline with download links;
the image bytes are not sent to the website's model provider. Both paths share
the history calculations and chart renderer.

The connector does not call OpenAI, spend the website question allowance, place
bets or write betting/account data. Query results and source links are returned
to the connected app. ChatGPT/Claude may retain those results under their own
terms. No personal profile fields are included in tool results.

## Current market research tools

All five tools require connector access, accept one sport per call, and read
published snapshots. They do not place bets, refresh scrapers or call the model API.
The website chat exposes eleven tools, including history search and charts;
these five additional market tools remain specific to the remote connector.

| Tool | Returns |
| --- | --- |
| `search_main_markets` | Upcoming moneylines, spreads, totals, team/period totals and alternate lines, with selection IDs, event starts, quote times and best eligible price per outcome. |
| `compare_book_prices` | An exact main-market or player-prop selection across books, with raw odds, site fee-adjusted estimates, quote freshness and reported/unknown liquidity. |
| `get_market_depth` | Timestamped Novig, Kalshi and ProphetX ladders, with expiry, truncation and available stake before fees. Default `takeable` mode uses resting orders on the opposite outcome; `resting` mode reports pending bids. |
| `search_arbs_and_middles` | The existing site's player-prop engine results, including fee/settlement assumptions, cash allocation, possible outcomes and worst-case profit. Middles can have negative worst-case profit. |
| `get_data_status` | Dataset publication versions/ages, book quote timestamps, missing/empty coverage and the configured sport refresh interval when available. |

Main-market sport codes match Movement's allowlist. Actual availability depends
on published feeds. Soccer/Cup moneylines explicitly use away/draw/home; absent
draw slots are never reinterpreted as two-way prices. Search uses the away
handicap for spreads. Comparison takes the requested side's handicap; depth
always takes the away handicap. Moneyline depth uses the feed's `0.5` key.
Selection IDs from this search are not interchangeable with Movement history IDs.

Depth supports NBA/NHL/NFL/MLB/WNBA/NCAAF full-game `ml`, `spread`, `total`,
`away_total`, `home_total`; NBA `pts`, `reb`, `ast`, `3ptm`, `dd`; NHL `atgs`,
NFL `attd`, and MLB `hr`. It requires the exact `starts_at` from a selection.
Unsupported coverage is returned explicitly. Quotes/depth can disappear before
a fill; reported amounts are snapshots, not execution guarantees.

Arb/middle coverage is player props in NBA/NHL/NFL/MLB/WNBA/NCAAF. It reuses
`arb.mjs` without adding main-market settlement rules. Default exchange liquidity
is `verified`; `liquidity: "any"` includes unknown limits with their labels.
`amount` is total USD cash budget; `min_profit` is minimum worst-case return percent,
defaulting to 0 for arbs and -10 for middles/all. Up to eight plays are returned.

```json
{"name":"search_main_markets","arguments":{"sport":"nba","market":"spread","limit":10}}
{"name":"compare_book_prices","arguments":{"sport":"nba","scope":"main","game":"bos @ ny","market":"spread","side":"home","line":3.5}}
{"name":"get_market_depth","arguments":{"sport":"nba","scope":"main","game":"bos @ ny","market":"spread","line":-3.5,"starts_at":"<returned ISO timestamp>","books":["nv","kal","px"]}}
{"name":"search_arbs_and_middles","arguments":{"sport":"nba","type":"middle","amount":100,"min_profit":-5}}
{"name":"get_data_status","arguments":{"sport":"nba","category":"all"}}
```

`assistant-market-services.mjs` composes the API's existing arb and depth engines;
`assistant-market-data.mjs`, `assistant-market-prices.mjs` and
`assistant-market-depth.mjs` validate and adapt the results. Only named exports
were added to the three depth route modules; their HTTP behavior is unchanged.
`integrate.py` includes these exports and the API composition wiring.

Research snapshots discard chart/log histories and use a separate bounded
64 MiB estimated cache (maximum 16 entries), sharing concurrent loads. Freshness
is rechecked on every call. Exact dataset metadata rejects free/wrong fallback
feeds. Depth is bounded by the existing parser and is not retained in a new cache.
Status inspects book timestamps for odds feeds; movement/depth status reports
publication metadata only. A refresh interval describes configuration, not
scraper health or a guaranteed next update. Each new tool's text result is capped
at 48 KB; searches paginate and depth caps each side at 20 levels per exchange.

Run `npm run test:markets` against the adjacent API checkout for real-engine
integration checks, including side orientation, conflicting quotes, fees, expiry,
middle losses, cache bounds, dataset identity and Sharp-before-storage checks.

## OAuth setup (test project first)

Use Supabase's OAuth 2.1 server with authorization code + PKCE S256. The existing
website login remains the user's sign-in method; do not ask users to paste login
JWTs, API keys, service credentials or browser cookies into an app.

1. Enable **Authentication > OAuth Server**. Keep dynamic client registration
   **off** until the self-service setup above. Set its Authorization Path to `/assistant-connect.html`, on the
   existing configured Site URL. Deploy that static page and its assets there.
2. Use an asymmetric Supabase signing key (ES256 or RS256). Test key migration
   separately if the existing project still signs with HS256. Do not delete or
   invalidate existing website sessions to install this feature.
3. Register separate OAuth clients for ChatGPT and Claude. Copy the exact callback
   URLs supplied by each app's current configuration interface. No wildcards or
   user-supplied redirect URLs. Require PKCE; choose the supported authentication
   method for that client (public/none with PKCE if supported, otherwise a
   confidential client with its secret stored only in the platform settings).
   The current EV Sharps ChatGPT connection sends its credentials using
   `client_secret_post`; set that client's **Token Endpoint Auth Method** to
   `client_secret_post` in Supabase. Its confidential default,
   `client_secret_basic`, does not match this connection's requests. Match each
   other client's actual method separately; keep the ChatGPT secret in its OAuth
   settings and leave **Public Client** off for this registration.
   Request only `openid`. Supabase does not currently support arbitrary custom
   OAuth scopes; read-only permission is enforced by this dedicated resource.
4. Review and run `assistant-mcp-hook.sql` in the test project. It includes the
   registered EV Sharps ChatGPT client `d90985a0-904d-4bbf-890d-590715ec23a1`
   and its Railway `/mcp` resource. For a different project, substitute that
   project's registered client ID and resource before running. Add future reviewed
   clients to `evsharps_connector.clients` with their **exact** public `/mcp` URL.
   Enable `public.evsharps_connector_access_token` as the Custom Access Token Hook.
   If another hook already exists, merge this logic instead of replacing it.
   This hook intentionally denies unregistered OAuth clients. Review any existing
   OAuth integrations before enabling it; regular website/social sign-ins are
   passed through unchanged.
5. The hook sets the connector audience and a dedicated `evsharps_mcp` role that
   is **not granted to `authenticator`**. Connector JWTs must not gain database,
   storage or normal website account privileges. Do not grant this role to
   other roles or add it to authenticated RLS policies. The API checks the hook
   marker/role/audience, so a missing hook fails closed.
6. Set API variables from `.env.example`: `ASSISTANT_MCP_URL`, matching
   `ASSISTANT_MCP_CLIENT_IDS`, and existing `SUPABASE_URL`/`SUPABASE_SECRET`.
   Keep `ASSISTANT_MCP_ENABLED=false` until the configuration is ready, and use
   `ASSISTANT_MCP_ACCESS_MODE=admin` for the initial private test. The
   service credential stays exclusively on the backend. `ASSISTANT_ENABLED`,
   `OPENAI_API_KEY` and the website quota file are not required by this connector.
7. Set `ASSISTANT_MCP_ENABLED=true` in the test API. Public endpoint example:
   `https://api-production-3a3b.up.railway.app/mcp`. Its host must match the inbound
   HTTP Host header. Configure the reverse proxy accordingly. Do not enable a
   public localhost bypass for debugging.

Protected-resource metadata is served at both
`/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-protected-resource`. Unauthorized requests advertise its URL
in `WWW-Authenticate`. Issuer: `${SUPABASE_URL}/auth/v1`; authorization-server
discovery: `${SUPABASE_URL}/.well-known/oauth-authorization-server/auth/v1`.
Only Bearer headers are accepted; tokens in query parameters are not supported.

### Railway discovery troubleshooting

Deploying code and enabling the Supabase OAuth server do not activate `/mcp`.
In the Railway **API service's Variables** tab, configure:

```dotenv
ASSISTANT_MCP_ENABLED=true
ASSISTANT_MCP_ACCESS_MODE=admin
ASSISTANT_MCP_URL=https://api-production-3a3b.up.railway.app/mcp
ASSISTANT_MCP_CLIENT_IDS=<registered Supabase ChatGPT OAuth client UUID>
```

Use the actual registered client ID, not the placeholder or a Supabase user ID.
The API also needs its existing `SUPABASE_URL` and `SUPABASE_SECRET`. Deploy the
variable changes; they do not update an already-running deployment by themselves.
`ASSISTANT_ENABLED` controls the website chat and is separate from this switch.

Once active, `GET /.well-known/oauth-protected-resource/mcp` must return JSON
with status 200. An unauthenticated request to `/mcp` must return 401 with
`WWW-Authenticate`, pointing to that metadata. A first request without a bearer
token gets `scope="openid"`. A rejected bearer token gets `error="invalid_token"`.
When checking a refresh, look for an authenticated `tools/list` returning 200
in the same time window. A 401 at `credentials` alone only shows that the request
had no usable bearer credential. If both discovery checks return 404, the flag is
off or the deployment does not have the registered routes. An empty client ID
list or invalid enabled configuration fails startup; check deployment logs.

If ChatGPT needs manual OAuth settings while the connector is still off, use
the project's `/auth/v1/oauth/authorize` and `/auth/v1/oauth/token` URLs. Copy
the exact callback shown by ChatGPT into the Supabase OAuth client. The client
allowlist and token hook above must be configured before account linking works.

### Consent works but ChatGPT cannot load tools

Reaching the consent page only verifies the website session. The OAuth token
exchange and the MCP server's token verification still have to succeed.

If ChatGPT says it could not confirm the connection, inspect **Logs > Auth** in
Supabase with **Pathname = /oauth/token**, all statuses included, during a fresh
connection attempt. Plain text search only searches event messages. A successful
hook on `/token` is a regular website session request and does not establish that
the OAuth exchange worked.

The error `client is registered for 'client_secret_basic' but 'client_secret_post'
was used` identifies a client-authentication method mismatch before token issuance.
Edit **Authentication > OAuth Apps > EV Sharps ChatGPT > Token Endpoint Auth
Method** to `client_secret_post`, save, then start Connect again in the existing
ChatGPT plugin. Preserve the client ID, secret and exact callback URI; recreating
the plugin, changing signing keys or rerunning the token hook does not fix this
method mismatch. See [Supabase's token authentication methods](https://supabase.com/docs/guides/auth/oauth-server/getting-started#token-endpoint-authentication-method).

`OAuth client is not registered for EV Sharps` comes from the custom token hook:
the requesting client's ID is absent from `evsharps_connector.clients`. Creating
the Supabase OAuth app and setting Railway's allowlist do not populate this SQL
registry. For the registered ChatGPT client above, run in the same Supabase project:

```sql
insert into evsharps_connector.clients (client_id, resource_url)
values ('d90985a0-904d-4bbf-890d-590715ec23a1',
        'https://api-production-3a3b.up.railway.app/mcp')
on conflict (client_id) do update set resource_url = excluded.resource_url
returning client_id, resource_url;
```

Confirm the returned row, then start a fresh connection. If the OAuth client was
recreated, use its actual new ID in this registration, ChatGPT's OAuth settings,
and `ASSISTANT_MCP_CLIENT_IDS` in Railway. The ID is the OAuth client ID, not a
Supabase user ID; no client secret belongs in the SQL registry.

If the same client row exists but the hook still reports it unregistered, run
`assistant-mcp-diagnose.sql` using the SQL Editor's normal `postgres` role. It
inspects the client row, grants to `supabase_auth_admin`, registry RLS policies
and live hook definition. It does not switch roles: hosted projects can deny
`SET ROLE supabase_auth_admin`. The row's visibility in the SQL Editor and the
Auth role's SELECT grant alone do not establish that RLS lets the hook read it.

If the diagnostic shows the registered row exists, `registry_rls_enabled = true`,
`auth_role_bypasses_rls = false` and `registry_policies = []`, RLS hides the row
from Auth even though the SQL Editor's table owner can see it. Run
`assistant-mcp-fix-registry-rls.sql` as `postgres` in the SQL Editor, then start
a fresh ChatGPT connection. This adds a SELECT policy for `supabase_auth_admin`
only. The main setup script also includes this policy. Keep RLS enabled and keep
the hook as security invoker; no role membership or user-access changes are needed.

1. Check the public signing keys at
   `https://nkdhryqpiulrepmphwmt.supabase.co/auth/v1/.well-known/jwks.json`.
   An empty `keys` array leaves the MCP verifier with no public key. In Supabase's
   **Project Settings > JWT Keys**, use **Migrate JWT secret** if the project is
   still on the legacy system, then rotate to an ES256 (P-256) or RS256 key.
   Confirm the key is current, not only standby. Preserve the old key and existing
   API keys; revocation is not needed for this setup. Check any separate services
   that directly verify HS256 tokens before rotation. Supabase's JWKS cache can
   take about ten minutes to publish the new key.
2. Confirm `assistant-mcp-hook.sql` has actually run and
   `public.evsharps_connector_access_token` is enabled under **Authentication >
   Hooks > Custom Access Token**. Running SQL alone does not enable the hook.
   Merge with an existing hook if one is already configured. The
   manually configured ChatGPT client must appear both in the SQL registry and the Railway allowlist.
3. Reconnect the EV Sharps account in ChatGPT so it receives a newly issued token.
   Refresh the plugin's MCP metadata, then start a new chat. The tool list should
   include `search_positive_ev`; NHL anytime goal scorers use `sport: "nhl"` and
   `prop: "atgs"`. Test `explain_site_terms` first to separate connection failures
   from unavailable odds data.

The connector tests verify sixteen tools using a real MCP client and locally
signed test tokens; they do not verify the live Supabase signing key or hook.
In the Railway API service's deployment logs, filter for `assistant_mcp_request`.
Timeouts, disconnects, stream failures and server errors log automatically.
Temporarily set `ASSISTANT_MCP_LOG_REQUESTS=true` to also see completed calls
and 401 challenges. The log includes a client category, operation, phase,
duration and queue counts. It omits raw headers, user IDs, tokens and arguments.

In Railway Observability, use this RailQL query on existing HTTP logs to hide
Claude's HTTP 200 responses and keep other clients and non-200 responses.

```text
http{service=api path=/mcp method=POST -(client_ua=~Claude* http_status=200)}
```

New deployments write one JSON line per request. To retain interrupted streams
even when headers already went out with status 200, use the application logs.

```text
logs{service=api "assistant_mcp_request" -(@client=claude @status=200 @outcome=completed)}
```

Use `@rpc="tools/list"` for discovery or `@rpc="tools/call"` for execution.
Requests rejected before body parsing have no RPC label. The client label is
derived from the user agent, so keep `other` when diagnosing an unfamiliar app.

- A 401 in `credentials` can be the normal initial challenge. Look for a retry.
  A 401 in `token_verification` or `client_registration` rejects a supplied token.
- `membership` is the Sharp profile check. `queue` waits for a free slot.
  `dispatch` runs the MCP handler. `first_byte` waits for its stream to produce data.
- `outcome=disconnected` means the connection closed before completion.
  Status is null until headers are sent. An interrupted stream can already have
  sent 200, so check the outcome as well.
- At the 60-second deadline the endpoint sends 504 if no headers have been
  sent, or closes an in-progress stream. The timer needs a responsive event loop.

References: [Supabase signing keys](https://supabase.com/docs/guides/auth/signing-keys),
[ChatGPT connection and refresh](https://developers.openai.com/plugins/deploy/connect-chatgpt).

## Install and validate

From `frontend/assistant-backend`, run `npm ci` and `npm test` using Node 20.19+
(Node 24 is used locally). Run `npm run test:movement` for the real Movement
adapter. The MCP tests use real signed JWTs, a loopback Express server and the
official MCP client. They do not call production Supabase or read member data.
Run `npm run test:history` for price-history/PNG tests against the adjacent API's
real Movement engine. The renderer dependency includes native packages for
Windows and Linux (including Alpine/musl); do not omit optional dependencies in
the production install. `integrate.py` copies both renderer modules and font assets.

`python integrate.py ../../api` previews API registration/dependency changes
(adjust the path to the API checkout). `--apply` copies runtime modules, but
deliberately refuses to overwrite differing existing copies: review the diff and
synchronize those copies first. Run `npm install` in the API after updating its
package manifest. Never copy a backend `.env` into the static frontend.

First complete a hosted test with the configured admin. Before member rollout,
test `ASSISTANT_MCP_ACCESS_MODE=sharp` with a dedicated test member:

- Complete real ChatGPT and Claude authorization, consent, PKCE code exchange,
  refresh and reconnect. Check the provider-issued audience/role/expiry claims
  without logging the token. Confirm both use only the registered callback URLs.
- Ask for props, EV, Movement and historical results. Compare timestamps, source
  links and values against Ask AI. Try invalid/unsupported input and empty feeds.
- Search a main-market spread and a player prop, then request their price charts.
  Check image delivery in both hosts, raw prices against Movement, gaps, correct
  team sides and pagination. An image may be presented differently by each host.
- Free/Analyst must fail; change Sharp to Analyst while connected and verify the
  next request is denied. Ordinary website access/refresh tokens and tokens for
  another resource/client must fail at `/mcp`.
- With a connector token, normal API account routes and Supabase protected
  profile updates, RPCs, storage writes and Auth account updates must fail. This
  is a required hosted isolation check, not covered by the local fake Supabase.
  Use a disposable test account. Check regular website login and account actions
  still work with the website token.
- Disconnect at `/assistant-connect.html`. Supabase revokes the OAuth grant and
  refresh sessions. The hook caps access JWTs at five minutes (plus small clock
  tolerance); those already issued can remain valid until expiry. Token refresh
  handling and this behavior need validation with the actual hosted provider.
- Confirm login's return to the consent page, expired requests, denial and
  account switching. Verify the website's existing consent-free login behavior.

The request limiter and queue are per process. Add an edge/distributed rate limit
before scaling API replicas or an open public launch. The data service uses its
existing bounded caches; each MCP request gets fresh tool/server state and is
closed on completion, cancellation or deadline. Diagnostic logging is opt-in
and contains only status, elapsed milliseconds and queue counts.

## Rollout and directories

Deploy the static consent page, backend runtime/dependencies and reviewed
Supabase configuration together. No production deployment or SQL execution is
performed by the local integration script. Start with admin-only testing, then
explicitly switch to Sharp membership when ready for member access.

For initial testing, use a custom connector in each platform with the HTTPS MCP
URL and the registered OAuth client settings. A public ChatGPT/Claude listing
requires each platform's submission and review, domain ownership, working OAuth,
privacy/support details, accurate descriptions and example queries. Platform and
workspace availability can vary. Sharp membership is the eventual member access gate;
public directory publication is a separate step, not implied by this code.

Rollback: set `ASSISTANT_MCP_ENABLED=false` to stop access, disable/revoke the
registered OAuth clients and keep the website-token guard deployed. Do not simply
remove the token hook while allowing those clients to issue fresh credentials.
The existing website assistant can remain enabled independently.

References: [OpenAI authentication](https://developers.openai.com/plugins/build/auth),
[OpenAI submission](https://developers.openai.com/plugins/deploy/submission),
[Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp),
[Supabase OAuth setup](https://supabase.com/docs/guides/auth/oauth-server/getting-started),
[Supabase token security](https://supabase.com/docs/guides/auth/oauth-server/token-security).
