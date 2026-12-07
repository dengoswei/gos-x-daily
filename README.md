# Gos X Daily

## Current Mac production contract

The user-authorized production path is `local deliver --run RUN`. It uses the
shared v2 screen, compose and single-pass review stages, then binds and sends the
result with the existing ledger and readback. `prompts/v2-review-digest.md` owns
editorial review. The former four-call `openai-final.mjs` path is retired from
production; historical independent/self-review descriptions below apply only to
legacy records and portable callers. The coordinating agent collects/imports
inputs and waits for delivery, without adding semantic review or routine approval.
Model roles can be provisioned in `deployment.local.json` via `model.modelsFile`,
using the repository provider schema with required screen/compose/review roles.



## Provisioned Mac policy

The installed Mac controller follows [the Mac runbook](deployment/mac/RUNBOOK.md)
and [the daily controller prompt](prompts/run-daily.md). With explicit
`reviewMode: "self"`, the author records a real self-check using the same identity
and `sourceBlind: false`. Default callers retain independent review. Both modes
require every review unit, preserved evidence, exact byte binding and no unresolved
material issues. The Mac controller owns production delivery after the authorized
remote retirement.

可移植、可审阅的中文 AI 日报工作流：来源证据 → 草稿 → **独立理解度 / 忠实度审阅** → 精确版本绑定 → 防重复投递。

This repository contains source code, editorial rules, schemas and synthetic tests.
It does **not** contain a logged-in browser, private email, live evidence, delivery
history, credentials, or an enabled schedule. The reusable Mac
bootstrap, controller, sender, installer and complete task/worker prompts **are
versioned here**; deployment-specific identity/configuration and history stay local.

## Mac source of truth

| Responsibility | Versioned source |
|---|---|
| Daily controller instructions | `prompts/run-daily.md` |
| Source, story and reader worker instructions | `prompts/workers/`, `docs/AGENT-WORKFLOW.md` |
| Editorial depth and coherence | `EDITORIAL.md`, `prompts/compose-digest.md` |
| Small coordinator inputs and complete worker packets | `worker-packets.mjs`, `cli.mjs worker-input` |
| Compact Feishu post and exact review binding | `lark-post.mjs`, `review.mjs`, `digest.mjs` |
| Selection, enrichment, composition, backlog and telemetry | `run-daily.mjs` |
| Mac credentials, single-pass review and binding of the pipeline's exact output | `deployment/mac/daily.mjs`, `prompts/v2-review-digest.md` (`openai-final.mjs` is retired from production; legacy records only) |
| Mac entry/controller/sole sender | `deployment/mac/` |
| Sync and activate production | `npm run mac:update` |

## AI Infra Weekly Progress

The [weekly workflow](ai-infra-weekly/WORKFLOW.md) follows upstream training,
inference, RL, and GPU infrastructure releases. `npm run ai-infra-weekly`
exposes the collection, report preview, and Feishu delivery commands. Its Codex
schedule uses the pinned Mac bot and a dedicated weekly ledger.

## Daily schedule

The scheduler runs the installed `run.mjs workflow` and follows the prompt from
the verified production revision. That prompt links to operational references
and worker instructions. The Mac controller owns scheduled delivery and alerts.

From a clean main checkout, update the checkout and the installed release together:

```sh
npm run mac:update -- --deployment-dir /ABSOLUTE/PRIVATE/INSTALL
```

The updater fast-forwards to the fetched `origin/main` and installs that commit's
files in a versioned release directory. It switches the active release with one
pointer write after checking the snapshot. Verify the result with the installed
`run.mjs workflow`. Use `run.mjs local doctor` for a host-context readiness check.

## Start on another machine / agent

Requires **Node.js 22+** and Git. No npm dependencies or install scripts.
Core offline commands run on Linux/macOS; Windows core support is unverified.

```sh
git clone https://github.com/dengoswei/gos-x-daily.git
cd gos-x-daily
npm test
npm run check
npm run inspect
npm run test:synthetic
```

`test:synthetic` exercises import → prompt → supplemental material → test-only
review fixture → offline delivery plan, in a temporary directory. It **does not
collect real sources, perform semantic review, authenticate, or send**. Synthetic
approval helpers live only under `test/` and must never approve a real digest.

Next read [AGENTS.md](AGENTS.md), [EDITORIAL.md](EDITORIAL.md), the
[runbook](docs/RUNBOOK.md), and [browser artifact schema](BROWSER-ARTIFACTS.md).

## What runs automatically, and what does not

| Stage | In this repository | Required outside this CLI |
|---|---|---|
| Browser capture | Offline `import-browser` adapter with evidence/hash checks | Authorized browser tools, actual selected X Following, screenshots/transcription, genuine attempt at each configured watch account |
| Sources | Thread/quote context, ranking, rolling coverage accounting | Relevant Gmail/primary article reads, canonical materials and provenance |
| Writing | `compose-input`, editorial prompts, structural digest validation | Authorized writer/model; it must explicitly read supplemental materials |
| Worker routing | `worker-input` writes bounded indexes and lossless per-story files | Host coordinator spawns fresh-context subagents and assigns every candidate |
| Scripted Mac auto run | `deployment/mac/mac-collect.mjs`, `tools/collect-mac-browser.mjs`, `local collect`, `local auto` | Logged-in Dia/Chromium browser session (`--enable-applescript-javascript`) or `codex exec` + macOS Screen Recording/Automation permissions |
| Review | Pending review generation and exact artifact/native-payload binding | Deployment-configured author self-review or actual independent review; advisory workers cannot fabricate approval |
| Delivery | Offline plan, explicit send gates, durable attempt/receipt ledger | Verified Lark runtime, bot/recipient, credentials and authority to send |
| Scheduling | None | A separately configured controller/scheduler; clone does not activate it |

`collector.mjs` retains a **conditional direct-CDP collector**. It requires a
separately provisioned, authorized loopback browser and remains disabled by default.
It is not an automatic driver for a managed CUA browser and is not a claim of
current live selector compatibility. Do not expose debugging ports or copy profiles.

## Configuration

```sh
cp config/runtime.example.json config/runtime.local.json
cp config/sources.json config/sources.local.json
# Set runtime.local.json sourcesFile to "sources.local.json".
node cli.mjs inspect-config --config config/runtime.local.json
```

- Relative `dataDir` is resolved against the repository root, not your shell cwd.
  Choose an absolute private data directory if storing state outside the checkout.
- `sourcesFile` resolves relative to the runtime config file. Public example blog
  sources are included; add private/personal profiles only in your ignored local file.
- `rootDir` / `ledgerDir` in publication JSON resolve relative to that JSON file;
  snapshot paths and `reviewPath` are relative to `rootDir`.
- Default lookback is explicitly 48 hours in the example. Library callers default
  to 24 hours; inspect the actual runtime. Digest date uses Asia/Shanghai.
- Collection and Lark delivery are disabled. `CHANGE-ME` is not a verified deployment.
  See [Lark integration](docs/LARK.md) before configuring it.

### Watch accounts

`watchProfiles` in the sources file lists X accounts whose latest posts are checked
each run, as `{ handle, name, required, latest }`: `handle` matches
`^[A-Za-z0-9_]{1,15}$` and is unique (case-insensitive; `xFollowing`,
`xFollowingSearch` and `substack` are reserved), `name` is non-empty, `required` is a
boolean and `latest` an integer 1..20. When the key is absent the default is
`[{ "handle": "karpathy", "name": "Karpathy", "required": true, "latest": 10 }]`;
`[]` configures no watch accounts. A browser bundle records each account under
`feeds.<handle>`; a missing `required` account blocks import, a missing optional
one is a warning. Collections carry `sources.watchProfiles` (`[{ handle, name,
required, items }]`), `stats.watchProfiles` and `checks.watch.<handle>`;
`sources.karpathy`, `stats.karpathy` and `checks.karpathy` mirror the `karpathy`
profile (`[]`, `0`, `{ attempted: false }` when it is not configured).

### Feeds and blog indexes

`feeds` in the sources file lists public feeds as `{ name, url, kind, maxItems }`
with `kind` one of `rss`, `atom` or `hf-daily-papers`. The self-check panel warns
when a feed's newest entry is older than `staleAfterDays` (default 120), which
usually means the feed URL moved; raise it per feed for authors who post rarely. The example list is broad
across AI research, products, tooling and opinion. Any GitHub project's releases
can be added the same way with `https://github.com/<owner>/<repo>/releases.atom`
and `"kind": "atom"`.

A feed or blog may declare `"category"` (`essay`, `paper`, `infra_eng`,
`open_source`, `product` or `general`) when its items are reliably one kind, such
as a researcher's essay blog. The hint replaces keyword guessing for that source's
display section; customer stories are still detected from their own URL or title.
See [the curation design](docs/DESIGN-FUNNEL-AND-CURATION.md#3-dual-layer-content-archive--cross-source-clustering-content-storemjs).

**`tools/fetch-feeds.mjs` talks to the network; `cli.mjs` does not.** The tool
downloads the configured feeds into `feed-capture.json` plus hashed documents;
`cli.mjs import-feed` verifies those bytes offline and adds in-window items to an
imported collection as `sources.feeds` (see the runbook, section 2b). For Daily
Papers, `publishedAt` is the listing date and `paperPublishedAt` the paper's own date.

Blogs use `"type": "html-index"`: the collector renders `indexUrl` in a dedicated
background browser window (`deployment/mac/mac-collect.mjs`, without stealing
foreground focus) and keeps links under `articleBaseUrl` (optionally narrowed by
an `articlePattern` regex on the path). When static anchor extraction yields `0`
links on an unblocked page, `gpt-6.1-terra` (`POST /v1/responses`, `store: false`,
bounded 3 turns, disable with `--no-cua`) assists with bounded scrolling/clicking.
Optional Gmail newsletter leads require an explicit `sources.gmail.account`
(`auto` via `gmail` CLI `AGY_ACCOUNT` with `?authuser=` DOM-verified browser
fallback) and fail closed on account mismatch. See
[docs/MAC-UNATTENDED-COLLECTION.md](docs/MAC-UNATTENDED-COLLECTION.md).

## Repository map

- `cli.mjs`: offline entry points plus separately gated collection / send.
- `deployment/mac/mac-collect.mjs`: foreground-safe dedicated-window macOS collector (`apple-events`, optional `gpt-6.1-terra` Responses API blog-index assist, and strict account-isolated Gmail discovery) plus `codex-exec` compatibility backend. The same flow runs on other systems through `deployment/mac/cdp-browser-driver.mjs` (`--backend cdp`, loopback DevTools endpoint, gated by `collectionEnabled` and `X_DAILY_ALLOW_COLLECTION=1`).
- `run-daily.mjs`: the shared local and production pipeline for the content store, selection, backlog, composition and telemetry. Mac `local daily` calls this function directly, reviews its output and returns a publication for the sole sender. See [docs/DESIGN-FUNNEL-AND-CURATION.md](docs/DESIGN-FUNNEL-AND-CURATION.md).
- `editorial-lint.mjs`, `editorial-stats.mjs`: production prose lint (reviewer leads, internal telemetry) and the rolling pillar mix / per-source yield (`npm run stats:editorial`).
- `content-store.mjs`, `curation.mjs`, `telemetry.mjs`, `config/taste.json`: dual-layer original/card archive, 4-signal prior scorer (`author + source SNR + social/engagement - noise`), cross-day high-value backlog pool (`backlog-pool.json`), rolling source health, funnel telemetry and operational alert cards.
- `browser-artifacts.mjs`, `thread-discovery.mjs`: evidence imports and thread context.
- `feed-import.mjs`, `tools/fetch-feeds.mjs`: offline feed import and its separate network fetch tool.
- `coverage.mjs`, `feed.mjs`: bounded scans, deduplication and honest coverage gaps.
- `digest.mjs`, `review.mjs`, `delivery-ledger.mjs`: writing/review/delivery contracts.
- `collector.mjs`, `ocr.mjs`: optional direct-CDP / local Tesseract path.
- `compose.mjs`: compact composition input (candidates keyed as `binding.mjs` keys them,
  shared-link clusters, deep reads, recently published URLs) without audit records or evidence paths.
- `prompts/`, `EDITORIAL.md`: user-owned composition and independent review rules;
  `prompts/v2-compose-digest.md` holds the shared composition rules with the layout in `digest-layout.mjs`. `prompts/compose-digest.md` remains for legacy offline packet experiments.
- `examples/`: deliberately incomplete path templates, **not evidence or approval**.
- `test/`: synthetic, no-production-network regression tests.

## Safety and portability boundaries

No all-posts/full-recall guarantee: observations, queued items and unscanned hours
are different quantities. Hashes prove byte identity, not semantic truth. Never
manufacture approval, infer novelty from missing history, or automatically retry
an uncertain send. Keep secrets, mail, screenshots, logs and state out of Git,
even in a private repository. See [SECURITY.md](SECURITY.md).

Offline tests do not establish live login, capture quality, semantic review,
Lark acceptance, recipient-read status, or scheduler wiring. Those must be verified
for each deployment. After merging a change, activate it with `npm run mac:update`.
Keep separate backups of the private publication history.

No license has been selected. Source is published for the owner's requested
review and operation workflow. [Provenance](docs/PROVENANCE.md).
The package.json `private: true` prevents accidental npm publication; it does not
control GitHub repository visibility.
