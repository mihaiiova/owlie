# AGENTS.md — Owlie CLI

Coding agents must read this file before modifying the repository. Nested
`AGENTS.md` files add local rules without repeating this document.

## 1. Repository purpose

Owlie CLI is an open-source, general-purpose web content extractor. Given a
URL (an article, a video, a podcast episode, a feed, or a discussion), it
returns normalized, provenance-stamped content for people and programs, and can
process that content with an LLM the user chooses. It runs locally or as a
subprocess inside a consuming product (ADR 0034).

Design every capability for any consumer. A feature must make sense for a
product other than `owlie-app`; consumer-specific policy (identity and
de-duplication rules, retries, pricing, storage, scheduling) stays in the
consumer.

## 2. Current implementation status

This is a **scaffold** that is progressively becoming functional. Contracts
compile, tests pass, and `pnpm check` is green. Functional commands today:
`owlie extract` (article pages, PDFs from a URL or a local file (ADR 0039), arXiv papers and category/search batches (ADR 0040), bioRxiv/medRxiv preprints and subject batches (ADR 0041), PubMed articles and search batches (ADR 0042), YouTube transcripts, podcast direct-media URLs, Apple Podcasts
episode URLs, and declarative server-rendered episode pages, Hacker News items — discussion,
linked article, or both via `--hn-content` (ADR 0038) — and bounded RSS/Atom feed batches —
from a feed URL or a non-article HTML page URL that exposes one; `--article`/`--feed` force a path),
`owlie list` (RSS/Atom feeds, Hacker News lists, arXiv categories and searches, bioRxiv/medRxiv subjects, and PubMed searches), `owlie resolve` (a validated audio media URL with no download or
transcription), `owlie process` (DeepSeek or OpenAI; a single local text, local PDF, or
stdin document, a normalized JSON document, a single http(s) URL — which
uses the static-article adapter for pages — or a feed
`--each` batch, selected
by `--model provider/model-id` — or a plain `--model id` with the deprecated
`--provider` alias, `OWLIE_PROVIDER`, or the saved active provider),
`owlie models` (dynamic per-provider model discovery with a TTL cache),
`owlie auth` (BYOK API-key add/list/remove),
`owlie doctor`, `owlie setup`, `owlie capabilities` (credential-free artifact/
schema/catalog manifest), `owlie --help`, and `owlie --version` (`--json` now
emits the versioned envelope). Extraction documents carry a first-class v2
`provenance` field (stable source identity, adapter/resolver ids, CLI-boundary
`fetchedAt`, optional language, SHA-256 content fingerprint, and structured
warnings; ADR 0032). A global
`--hosted` flag makes any command deterministic for a hosted subprocess:
flags and injected process environment only, with no dotenv, saved user
configuration, or model-cache fallback, and `auth`/`setup` rejected. One
extraction proxy (`OWLIE_PROXY_URL` or the `OWLIE_WEBSHARE_PROXY_*` pair, or
the saved `proxy` locally) carries all extraction traffic, never provider
calls (ADR 0036). `--json`
is a unified, versioned subprocess protocol (`{ schemaVersion, command, result }`
envelopes on stdout, versioned JSONL progress and terminal error/cancellation
records on stderr; ADR 0030). Every networked command also accepts an
invocation-wide `--timeout-ms` deadline plus `--max-network-bytes` and
`--max-stdout-bytes` budgets; cancellation (SIGINT/SIGTERM or deadline expiry)
exits 130 with a structured cancellation record (ADR 0031). Search and
other podcast provider-specific lookup remain deferred. Podcast transcription
runs through one generic local faster-whisper pipeline that chunks long audio
(five-minute windows, two-second overlap) with monotonic progress.

The current milestone is **v0.1** (see
[docs/decisions/0005-v0-1-scope.md](docs/decisions/0005-v0-1-scope.md)): a
small, pipeable CLI that extracts transcripts from individual YouTube videos
(`owlie extract`) and processes text or normalized documents with DeepSeek or
OpenAI (`owlie process`). Treat the v0.1 decisions as authoritative where they
differ from older v1 plans.

## 3. v0.1 scope and v1 direction

### v0.1 (current milestone)

Functional commands: `owlie extract URL` (an article page, a PDF, a YouTube video, podcast direct-media
URL, Apple Podcasts episode URL, declarative server-rendered episode page, a Hacker News item, an arXiv, bioRxiv/medRxiv or PubMed paper, or a bounded
RSS/Atom feed, arXiv category/search, bioRxiv/medRxiv subject or PubMed search batch — a feed supplied as a feed URL or a non-article HTML page URL that exposes one),
`owlie resolve URL` (a validated audio media URL, no transcription), `owlie list URL` (a feed, a
Hacker News list, an arXiv category or search, a bioRxiv/medRxiv subject, or a PubMed search), `owlie process [FILE|URL] --prompt`, `owlie
process FEED_URL --each [--limit N] --prompt "..."`, `owlie models [--provider <provider>] [--refresh]`,
`owlie auth add|list|remove <provider>`, `owlie doctor`, `owlie setup`, `owlie capabilities`,
`owlie --help`, `owlie --version`. In scope: individual YouTube video transcript
extraction, direct-media, Apple Podcasts episode, and declarative episode-page
podcast transcription via local faster-whisper, explicit resolver-selection
flags (`--podcast-media`, `--podcast-page`, `--podcast-apple`) on `extract` and
`resolve`, a single generic local faster-whisper pipeline with chunked long-form
transcription, static article extraction via the universal dispatch (`extract
URL` with page classification per ADR 0035, `process URL`, and linked-item feed extraction),
PDF documents read as articles from URLs and local files (ADR 0039), the
arXiv adapter (papers from API metadata plus the HTML render or PDF, bounded
category and search listings, API requests three seconds apart; ADR 0040), the
bioRxiv/medRxiv adapter (preprints from API metadata plus the full-text page or
PDF, 14-day subject listings, spaced API and page requests; ADR 0041), the
PubMed adapter (E-utilities metadata plus the PMC JATS full text, bounded
searches, NCBI-identified requests at three a second; ADR 0042), the
Hacker News adapter over the official API (bounded list listing and item discussions with
bounded comment trees, plus the linked article composed in `apps/cli`; ADR 0038), bounded RSS/Atom listing, linked-item
feed extraction, linked-item feed processing (`process --each`), and bounded
one-hop RSS/Atom feed discovery from supplied HTML pages (ADR 0033), DeepSeek and OpenAI `ContentProcessor`s
(via `ai` and `@ai-sdk/deepseek`/`@ai-sdk/openai`), a provider-neutral
`ProviderCatalog` for dynamic model discovery, BYOK credential management
(`owlie auth`), the `--model provider/model-id` selection model (the deprecated
`--provider` flag remains a hidden alias), the global `--hosted` deterministic
mode for hosted subprocess integration, the credential-free `owlie capabilities`
startup manifest, v2 normalized documents with first-class extraction
`provenance` (ADR 0032), pipe-first
stream/output contracts, local text/stdin input modeled as the `local` source
type, secure configuration, and the shared core and
coding-agent harness.

Explicit v0.1 non-goals: YouTube playlists/channels, Reddit, podcast provider-specific
resolution other than Apple Podcasts and podcast feed discovery, generic webpage crawling, collection search,
`process --each` for non-feed collections, `owlie run`,
scheduling/monitoring/cron, local database or persistent jobs, consumer-specific
integration code, Owlie user authentication,
billing/credits/analytics/notifications/hosted storage, and automatic
publishing or deployment. Deferred scaffold packages are not deleted, but
documentation must not imply they are functional.

### v1 (later)

In scope: collection/type contracts, source adapters, collection discovery,
extraction, transcription interfaces, LLM processing interfaces, bounded
collection processing, collection search, progress events, output
serialization, and reusable adapters/providers.

Explicit non-goals for v1: source monitoring, scheduling, cron, daemons, a
local database, persistent job records, Reddit OAuth/credentials/comments/HTML
scraping, following external links from RSS entries, crawling,
browser/JavaScript-rendered pages, logged-in or paywalled pages, automatic
publishing, and Windows support guarantees. Extracting a supplied web page URL
is in scope.

GitHub support is functional: `list` reads recent stable releases from a public
repo; `extract` reads the default-branch README or a published release. The CLI
has no GitHub monitoring state (ADR 0043).

## 4. Boundary with consuming products

`owlie-cli` owns the reusable content functionality. Consuming products run the
published `owlie` command as a subprocess (typically in a container) through
the public contract in `docs/cli-contract.md`. They do not import `owlie-cli`
packages as libraries:

```text
consuming product → runs `owlie` CLI (container/subprocess)
```

A consuming product owns its UI, auth, billing, persistence, job queues,
monitoring, schedules, notifications, storage, analytics, admin, and
deployment. The private `owlie-app` is the first consuming product; others may
follow.

Never import files or packages from a consuming product. Never introduce hosted
concepts (user IDs, billing, Stripe, Better Auth, Hono routes, Postgres,
Railway, R2, PostHog, Resend, hosted feed/playback state, cron) into this
repository.

## 5. Package and directory map

```text
apps/cli/                    owlie (the published executable)
packages/core/               @owlieio/core (types, contracts, orchestration)
packages/testing/            @owlieio/testing (fakes, fixtures, contract tests)
packages/adapter-youtube/    @owlieio/adapter-youtube
packages/adapter-podcast/    @owlieio/adapter-podcast
packages/adapter-rss/        @owlieio/adapter-rss
packages/adapter-hackernews/ @owlieio/adapter-hackernews
packages/adapter-arxiv/      @owlieio/adapter-arxiv
packages/adapter-biorxiv/    @owlieio/adapter-biorxiv
packages/adapter-pubmed/     @owlieio/adapter-pubmed
packages/adapter-github/     @owlieio/adapter-github
packages/adapter-reddit/     @owlieio/adapter-reddit
packages/provider-deepseek/  @owlieio/provider-deepseek
packages/provider-openai/    @owlieio/provider-openai
packages/provider-whisper/   @owlieio/provider-whisper
docs/                        Architecture, contracts, security, decisions
```

v0.1 adds `packages/provider-deepseek/` (`@owlieio/provider-deepseek`) and
makes `packages/provider-openai/` (`@owlieio/provider-openai`) functional — the
two functional LLM providers in the milestone.

## 6. Dependency-direction rules

```text
@owlieio/core        → platform APIs + minimal generic deps; never adapters/providers/CLI/hosted
adapters             → @owlieio/core only (never providers/CLI/hosted)
providers            → @owlieio/core only (never adapters/CLI/hosted)
@owlieio/testing     → @owlieio/core only (fakes, fixtures, contract helpers)
owlie (published)    → bundles core, adapters, providers (owns terminal/env/config)
```

Documented exceptions: `adapter-reddit` may reuse public RSS/Atom parsing from
`adapter-rss`; `adapter-podcast` may reuse it solely to select the matching
episode's enclosure from a feed (the Apple Podcasts fallback and the
episode-page feed fallback). Source-specific URL normalization and metadata
interpretation stay in the consuming adapter. Do not create a generic `utils`
package. `pnpm check:deps` enforces these rules automatically.

Test-only exception: adapters and providers may declare `@owlieio/testing` as a
`devDependency` to use its fakes and contract-test helpers; it is never a
runtime dependency.

## 7. Canonical commands

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm format
pnpm format:check
pnpm check
pnpm cli --help
pnpm cli --version
pnpm cli doctor
```

`pnpm check` runs every non-mutating gate required before merge.

## 8. Item-versus-collection model

Model collections and items separately. Collections: YouTube playlist,
subreddit, RSS/Atom feed, Hacker News list, arXiv category or search, bioRxiv/medRxiv subject, PubMed search. Items: YouTube video, podcast
episode, Reddit post, RSS/Atom entry, Hacker News item, arXiv paper, bioRxiv/medRxiv preprint, PubMed article. A collection adapter recognizes, resolves, lists bounded items
with stable identities, and exposes metadata. An item adapter recognizes or
resolves an item, extracts a `NormalizedDocument`, emits provider-neutral
progress events, and supports cancellation. Not every document is a transcript:
YouTube/podcast documents may contain transcripts; Reddit/RSS/Hacker News
documents contain normalized written text.

## 9. Adapter and provider rules

- Keep URL recognition/normalization pure and testable without network.
- Public contracts must not expose SDK-specific types (OpenAI, Whisper, RSS
  libraries).
- Core, adapters, and providers receive explicit configuration objects; only
  the CLI loads environment files.
- Providers are non-functional until approved; they must never make network
  calls or read environment variables during scaffolding.

## 10. Provider-neutral core requirement

`@owlieio/core` defines `ContentLocator`, `ContentCollection`, `ContentItem`,
`NormalizedDocument`, `ProcessRequest`, `ProcessResult`, and the adapter,
transcriber, processor, progress, and serializer contracts. No OpenAI model
names, SDK types, pricing, hosted tiers, or environment loading in core.

## 11. Collection bounds requirement

Every collection operation is bounded. Default limit is 10; limits must be
positive integers and never exceed the maximum. Do not permit an unbounded
"process everything" operation. Use `assertBoundedLimit` / `resolveLimit` from
`@owlieio/core`.

## 12. Security requirements

No real network requests in the default test suite. Enforce SSRF protection,
safe XML parsing (entity-expansion protection), no shell interpolation in
subprocess calls, secret redaction, sanitized fixtures, and no silent fallback
to HTML scraping. See `docs/security-model.md`.

## 13. Fixture and test expectations

Tests must require no credentials, make no paid API calls, make no external
network calls, avoid machine-specific snapshots, and run on macOS/Linux CI.
Add unit tests for pure logic and contract tests for adapters/providers using
`@owlieio/testing`.

## 14. Documentation-update requirements

When behavior or architecture changes, update the relevant file in `docs/`,
the README, the CHANGELOG, and add an ADR under `docs/decisions/` for
architectural decisions. Keep docs internally consistent.

When a change makes a previously deferred capability functional, also update
the governing status in this file (§2 "Current implementation status" and
§3 "v0.1 scope" functional-command/non-goal lists) and supersede any ADR whose
decisions the change reverses — in the same change, not only at review time.

## 15. Migration workflow from `owlie-app`

When porting a capability from `owlie-app`, follow `docs/migration-playbook.md`:
record observable behavior, create sanitized fixtures and characterization
tests, remove hosted assumptions, implement in the correct package, add tests,
verify in `owlie-app`, publish only after approval, and remove the private
implementation only after parity. Never copy credentials, env files, user data,
database code, billing, auth, analytics, deployment config, or private
fixtures.

## 16. Working-tree hygiene

Preserve unrelated user changes. Do not reformat or rewrite files outside the
scope of the task. Keep the tree reviewable; `git status` should show only
intended changes.

## 17. No commit / push / publish / release / deploy

Never commit, push, publish, release, or deploy without explicit permission.
This includes creating npm accounts, organizations, tags, or releases.

## 18. No credentials

Never add credentials, tokens, API keys, or secrets to source, fixtures, logs,
or snapshots. `.env.example` must contain only empty, documented variables.

## 19. Definition of done

A change is done when: it compiles, `pnpm check` passes, tests cover the
behavior, documentation is updated and internally consistent — including the
governing status in §2/§3 and any ADR whose decisions the change reverses
(see §14) — dependency rules hold, no credentials or hosted concepts were
introduced, and nothing was committed, pushed, or published. A user-facing
change (to `apps/cli` or any package `src/`) must also record a changeset
(`pnpm changeset`) or carry the `no-changeset` label, and any new code that
interprets a remote response body must validate its declared content type
before parsing it (see `docs/security-model.md`).

## 20. Prefer existing contracts

Prefer existing contracts and helpers over new, parallel pipelines. If a
capability can be expressed with `CollectionAdapter`, `ItemAdapter`,
`ContentProcessor`, `Transcriber`, or the orchestration helpers, use them
rather than introducing new abstractions or duplicating logic.
