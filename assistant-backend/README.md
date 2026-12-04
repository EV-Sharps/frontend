# Website assistant beta

`assistant.html` is the Ask AI page. The Express route validates the existing
Supabase login, checks admin/Sharp access on the server, reserves a usage allowance,
then calls the OpenAI Responses API. An MCP client and server communicate inside
the API process using the official SDK. No public MCP endpoint or extra host is
needed for this website chat.

Four read-only tools search NBA/NHL props, discover market codes, compare
NBA/NHL/NFL preset records, and explain site terms. Prop tools use the existing
Sharp feeds and verify snapshot metadata. Preset tools read the
published opening/closing records, including additive and multiplicative methods
where available. Responses contain source links and source timestamps. No bets,
account changes, or table changes are performed.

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
6. Set `ASSISTANT_ENABLED=true`, start the API at localhost:5001 as usual, and
   serve this frontend checkout. Open `/assistant.html` and sign in.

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

## Beta limits and deployment

The initial allowance is 1,000 requests per UTC calendar month across all testers
and 20 per user per UTC day. Accepted attempts count even if a provider request
fails or the user cancels. Each question permits at most four model requests,
three tool calls, 1,200 output tokens per model request, and a 60-second deadline.
Conversation text and tool results are bounded. These are request/token controls,
**not an exact dollar spending cap**. Review actual API usage and configure the
project's spend controls before expanding access.

Use **one API replica** and put `ASSISTANT_USAGE_FILE` on a persistent volume.
Reservations are serialized and written atomically. A corrupt or unwritable
ledger fails closed. Multiple processes/replicas require a transactional shared
quota store before rollout. Omitting the access mode keeps access admin-only.

Deploy the frontend and API changes together, with the API initially disabled.
Configure the key, volume, and `ASSISTANT_ACCESS_MODE=admin` in Railway, then enable the beta. The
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
  tool loops, and persistent allowances using mocked model responses.
- `python -B tests/assistant-browser.py` in the frontend exercises desktop/mobile
  chat, sign-in, errors/retry, source links, and clearing history on sign-out.
- No paid model call is made by these tests.
