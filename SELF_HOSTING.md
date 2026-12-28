# Self-hosting gloss

gloss is one Next.js container with a SQLite database on a mounted folder. This guide uses Docker Compose; `docker-compose` (v2, standalone) and `docker compose` both work.

## Requirements

- A Linux host with Docker and Compose, about 1 GB of free memory.
- HTTPS in front of the container (a reverse proxy or a tunnel). The session cookie is `Secure`, so browsers only keep it over HTTPS (or on `localhost`).
- An OpenRouter API key (proofreading, sentence detection and all of practice: exercises, translations and the review of open answers) and, for speech-to-text, a Meta API key. Without a key the features that need it report that they are switched off; the editor still runs its local Harper checks, and short practice rounds with ready-made tasks work without a model. Instead of using your keys, a person can paste their own OpenRouter key in **Settings**; see [visitor keys](ARCHITECTURE.md#visitor-keys).
- Cloudflare Turnstile keys when the instance should offer the free guest demo. Guest enrollment without both keys is refused by default. A separate opt-in is available only for single-user use on the operator's own computer; see the local setup below.

## 1. Configure

Copy the example file and fill it in:

```bash
cp .env.example .env.production
```

| Variable | Meaning |
|---|---|
| `META_API_KEY` | Meta API key for speech-to-text. Practice does not need it. |
| `OPENROUTER_API_KEY` | OpenRouter API key for the hosted fast tier (proofreading, sentence detection, practice tasks, translations and the review of open answers), funded by the operator. Without it those jobs answer that cloud checking is off; no other provider is used instead. |
| `OPENROUTER_FAST_MODEL` | Optional hosted fast-tier text model from the local price table, or the supported `openai/gpt-oss-120b:floor` and `openai/gpt-oss-120b:nitro` routes; default `openai/gpt-oss-120b`. Unknown model IDs and unpriced presets are refused. The older name `OPENROUTER_PROOFREAD_MODEL` is read when this one is empty. |
| `OPENROUTER_FAST_PRICE_IN_PER_M`, `OPENROUTER_FAST_PRICE_OUT_PER_M` | Optional USD-per-million input and output price overrides. Listed-model prices apply when omitted; each override must be at least its local table price. Price values do not enable an unknown model. |
| `GLOSSY_KEY_SECRET` | Secret of at least 32 characters used to encrypt provider keys saved in AI Settings. Set it in the server's environment and keep a separate backup of it. If unset, gloss uses a `.key-store-secret` file beside the database. |
| `GLOSSY_PUBLIC_URL` | The address people open, for example `https://gloss.li`. Used for invite links and to accept form posts from your own site only. With an `https` address the session cookie is marked Secure. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile widget keys. They matter only with `GLOSS_DEMO_ROUTES=true`, like the budget variables below. Both are required for guest enrollment in production; optional `TURNSTILE_ACTION` and `TURNSTILE_HOSTNAME` narrow the check. |
| `GLOSS_DEMO_ROUTES` | Leave unset on a public site: `/onboarding`, `/editor`, `/practice`, `/words`, `/expressions`, `/settings` and `/join` redirect to `/` and guest enrollment is refused. Set `true` to bring the hosted demo back. A loopback server with `GLOSS_LOCAL_GUEST_ACCESS` and the desktop engine do not need it. API routes are not affected. |
| `GLOSS_LOCAL_GUEST_ACCESS` | Leave unset by default. Set `true` only for your own computer when `GLOSSY_PUBLIC_URL` is a loopback address and neither Turnstile key is set. Never enable it when the server can be reached from another computer or through a proxy or tunnel. |
| `GLOSS_LOCAL_MODEL_ADDRESSES` | Leave unset on a shared server. Comma-separated addresses of [local model](docs/models.md#local-models) servers this server may call, for example `http://127.0.0.1:11434/v1`. People can connect to these exact addresses only and never type their own, so nobody can point the server at your network. Everyone who can sign in can use the listed models. Cloud metadata and link-local addresses are refused. |
| `BYOK_TRUST_PROXY_HEADERS` | Set `true` only behind a proxy that overwrites `CF-Connecting-IP`; otherwise all guests share one enrollment bucket (three per day, or 50 on a server with `GLOSS_LOCAL_GUEST_ACCESS`). |
| `DAILY_BUDGET_USD` | Hard hosted spending ceiling for the whole instance per UTC day (default `$5`). |
| `PERIOD_BUDGET_USD` | Hard hosted spending ceiling for the whole period (default `$25`). |
| `OWNER_FUNDED_UNTIL` | Optional end time for hosted-funded access. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional operator spend alerts at 50%, 80% and 100% of the daily cap and on a guest enrollment burst. |
| `AI_ENABLED` | `false` switches every cloud call off. |
| `GLOSSY_MODEL_MOCK` | For tests and a first look only. `true` answers every model call with simulated output. Leave it unset for normal use. |

`compose.yaml` fixes `GLOSSY_DATABASE_PATH`, `PORT` and `NODE_ENV`; do not change them there.

The database lives in `./data`, which the container's `node` user (uid 1000) must be able to write:

```bash
mkdir -p data && sudo chown 1000:1000 data
```

## 2. Start

```bash
docker-compose up -d --build
docker-compose ps                       # wait for "healthy"
curl http://127.0.0.1:3200/api/health   # {"ok":true}
curl http://127.0.0.1:3200/api/meta     # the server version and the clients it works with
```

The container listens on `127.0.0.1:3200` only. Point your proxy or tunnel at `http://127.0.0.1:3200` and keep the original `Host` header (or send `X-Forwarded-Host` and `X-Forwarded-Proto`). Do not strip `Content-Length` from requests: audio uploads need it.

Logs: `docker-compose logs -f gloss`. To update, fetch the new source and run `docker-compose up -d --build` again; database migrations are applied automatically. Back up first (section 5): the server makes no copy itself. All new migrations are applied together, so a failed update leaves the database as it was. A server that is older than its database refuses to start, changes nothing and says so in the log.

### A local model beside the container

Inside the container `127.0.0.1` is the container itself. With Docker Desktop, put
`GLOSS_LOCAL_MODEL_ADDRESSES=http://host.docker.internal:11434/v1` in
`.env.production`; on Linux use the host's address in the Docker network. The model
server must also accept calls from outside its own computer: start Ollama with
`OLLAMA_HOST=0.0.0.0:11434`, or LM Studio with `lms server start --bind 0.0.0.0`. It has
no password by default, so keep its port closed to other networks.

Then open **Settings → More: use a local model**. Connecting it moves you from
the server's keys to your own models for good: after **Remove**, add your own key in
Settings.

## 3. Invite people

A first visit starts a small free guest demo when Turnstile is configured. An
invite raises that learner's allowance and keeps its history; without Turnstile
keys in production only invites and visitor keys work.

```bash
docker-compose exec gloss node scripts/invite.mjs --label "Team" --uses 5 --profile pilot --days 14
```

It prints `GLOSSY_PUBLIC_URL/join/<token>`. The token is shown once; only its hash is stored.

| Profile | Proofreading operations per day | Detection and practice-generation operations per day | Practice task and answer operations per day | Speech per day |
|---|---:|---:|---:|---:|
| `guest` | 30 | 30 | 3 | 300 seconds |
| `local` | 30 | 150 | 3 | 300 seconds |
| `pilot` | 20 | 100 | 12 | 180 seconds |
| `owner` | 200 | 200 | 100 | 1800 seconds |

The hosted daily profile counts `proofread` and dictation cleanup under
proofreading; sentence detection, saved-expression suggestions, exercise-pool
generation, practice quality checks and translations under detection; and
practice situation construction and answer evaluation under practice task and
answer operations. Batch speech rounds each recording up to whole seconds;
realtime dictation reserves audio in blocks of up to 10 seconds. The `local`
row applies only to guest access explicitly enabled for a loopback-only server;
invites use the `pilot` or `owner` profiles.

Opening an invite link only shows a page with a **Continue** button; the invite is used when the button is pressed, so link previews do not spend it. A browser that is already signed in keeps its session and receives the higher allowance without spending a second invite use.

## 4. Kill switch and budget

Cloud calls are allowed only when both switches are on. The first needs no restart:

```bash
docker-compose exec gloss node scripts/ai-switch.mjs off      # or: on, status
```

The second is `AI_ENABLED` in `.env.production`; change it and run `docker-compose up -d`.

Every hosted-funded cloud call reserves its worst-case cost before it is sent (for the fast tier, from the price variables above), and the total can never pass `DAILY_BUDGET_USD` for the UTC day or `PERIOD_BUDGET_USD` overall. A call that was never sent, or that the provider refused, costs nothing and frees its reservation. A call whose outcome is unknown (a timeout or a server error, for instance) keeps counting toward the ceiling at its worst case; the reports show that part separately as held. When a ceiling is reached, hosted-funded cloud features report it and the editor keeps working with local checks. `ai-switch.mjs status` and `npm run spend:report` show today's and the period's spending. To change a ceiling, edit the variable and run `docker-compose up -d`.

Visitors who supply an OpenRouter key have no gloss daily quota or hosted
daily/period spending ceiling. Their requests still use the global AI switch,
request-size and role limits, with at most three active calls per learner and
provider connection. gloss has no per-minute BYOK reservation cap, and unpriced
BYOK models have no local per-call money bound. The extension does not support
visitor BYOK. See [model routing and quotas](ARCHITECTURE.md#models-quotas-and-cost-accounting).

## 5. Back up

The SQLite database lives in `data/glossy.db` with `-wal` and `-shm`
companions. Treat the database and its backups as learner data. It can hold
readable fragments from recent writing checks, deliberately saved expressions,
and practice history.

Exclude `sentence-cache.key` from database backups. This separate server key
protects writing answers, checked marks and dismissals. Restoring the database
without it clears this memory when the server starts. Anyone who has both
files can test guesses at exact sentences and decrypt their results.

The engine retains the 50,000 most recently used full answers per learner,
including answers checked under earlier model settings. Older answers become
keyed marks that remember the check without storing its fixes. Marks and
dismissals have no time or count limit. **Forget my texts** clears full and
derived answers, checked marks, dismissals, writing fragments, dictation history
and the sentences kept behind grammar corrections in the
running database and its journal after the server reports completion. Older
backups and provider copies need their own retention policy.

If provider keys are saved in AI Settings, back up the encryption secret
separately from the database, with separate access controls. Anyone who obtains
both can read the saved provider keys. Keep `.key-store-secret` out of database
archives and whole-directory backups that you share.

If an existing server uses `.key-store-secret`, set `GLOSSY_KEY_SECRET` to the
exact contents of that file in the server's private configuration. Restart and
check that your existing provider still works before moving the file out of
the data directory to its separate backup location. An unrelated new secret
cannot read keys saved with the old one. A restore needs the matching secret.
The Mac app keeps its provider keys in macOS Keychain.

A consistent copy while the app is running, with `sqlite3` on the host:

```bash
mkdir -p backup && sqlite3 data/glossy.db ".backup 'backup/glossy-$(date +%F).db'"
```

Or without `sqlite3`, from inside the container (the copy appears in `data/`):

```bash
docker-compose exec gloss node -e "new (require('node:sqlite').DatabaseSync)('/app/data/glossy.db').exec(\"VACUUM INTO '/app/data/backup-$(date +%F).db'\")"
```

Or stop and copy:

```bash
docker-compose stop gloss && cp data/glossy.db* backup/ && docker-compose start gloss
```

To restore, stop the container, replace `data/glossy.db` with the backup, delete any `data/glossy.db-wal` and `data/glossy.db-shm`, and start it again.

## Without Docker

Node 26 is required. From the repository root, install dependencies once if `node_modules` is missing, then start the local server:

```bash
npm ci
npm run start:local
```

`start:local` creates a production standalone build and starts its server on `127.0.0.1:4173`. It does not use `next dev`, so routes are compiled before the server starts rather than on the first page request. The local build uses one Next static-generation worker. Node's heap is capped at 3 GiB; a watchdog checks combined process-group RSS every 100 ms and force-stops the group at 4 GiB. This is a userspace guard rather than an OS-enforced memory limit, so a sharp spike between checks can briefly exceed the threshold. The command pins `GLOSSY_PUBLIC_URL` to `http://127.0.0.1:4173` so invite links point back to this server. The SQLite file defaults to `./data/glossy.db`; set `GLOSSY_DATABASE_PATH` in `.env.local` to use another file. SQLite may create temporary `-wal` and `-shm` companions while the server is running.

For a first look, use the shorter commands in the [README](README.md#run-it-locally).

Copy `.env.example` to `.env.local` and add your own values there. The example contains variable names only. `OPENROUTER_API_KEY` and `META_API_KEY` are needed for their provider-backed model features; the server can start without them. Keep `GLOSSY_MODEL_MOCK` unset for normal use.

By default, guest enrollment without Turnstile keys is refused everywhere. If you run the server only for yourself on this computer, you can set `GLOSS_LOCAL_GUEST_ACCESS=true` in `.env.local`. This works only when `GLOSSY_PUBLIC_URL` uses `127.0.0.1`, `localhost` or `::1`, and neither Turnstile key is set. The check uses this operator setting and public URL; request headers do not establish that a connection is local.

Do not enable this setting if another computer can reach the server, or if a proxy or tunnel exposes it. A loopback URL does not prove that a tunnel is absent. Keep the setting unset for any shared or remotely reachable server and configure both Turnstile keys instead. The default daily budget limits hosted model spending to `$5`, but that limit does not make remote guest access safe.

When either Turnstile key is configured, the local exception is disabled. Browser guest enrollment requires both keys and a successful Turnstile check. The desktop app cannot show the widget, so desktop guest enrollment is refused while either key is configured; use an invite or visitor key instead.

To exercise AI routes locally without contacting a model provider, start the
mock server with placeholder keys:

```bash
GLOSS_LOCAL_GUEST_ACCESS=true AI_ENABLED=true GLOSSY_MODEL_MOCK=true META_API_KEY=simulated OPENROUTER_API_KEY="$(node -e 'console.log("sk-or-v1-" + "x".repeat(16))')" npm run start:local
```

The placeholders only pass the server's key checks. With
`GLOSSY_MODEL_MOCK=true`, model requests receive simulated answers and are not
sent to a provider. The mock does not bypass the AI switch, authentication or
budget checks. Do not use the placeholders when the mock is off.

For a private local run with real model keys and no Turnstile keys, the opt-in above also enables guest sign-in from the desktop app. It does not verify the TCP peer, and a forwarded header cannot make the server detect a tunnel. The operator must keep the setting off whenever the server is remotely reachable.

To print a single-use invite link for this server:

```bash
GLOSSY_PUBLIC_URL=http://127.0.0.1:4173 npm run invite -- --label "Local owner" --uses 1 --profile owner
```

The command prints the invite URL once. Open it in a browser and choose **Continue** to sign in. Stop the server with **Ctrl+C** in its terminal.
