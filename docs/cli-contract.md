# CLI contract

The `owlie` executable is the only entry point that translates failures into
exit codes.

## Commands

```text
owlie extract  Extract an article or PDF, a YouTube video, a podcast, a Hacker News item, an arXiv, bioRxiv/medRxiv or PubMed paper, or a feed's linked items   (v0.1)
owlie resolve  Resolve a URL to its validated audio media URL (no transcription)  (v0.1)
owlie list     List entries in an RSS/Atom feed (direct URL or discovered page), a Hacker News list, an arXiv category or search, a bioRxiv/medRxiv subject, or a PubMed search (functional)
owlie process  Process text, a document, or a feed's linked items with DeepSeek or OpenAI   (v0.1)
owlie models   List current models for your LLM providers     (v0.1)
owlie auth     Manage API keys for LLM providers             (v0.1)
owlie setup    Configure provider, model, and API key       (v0.1)
owlie doctor   Report local environment health             (functional)
owlie capabilities  Report the artifact, schema, and catalog manifest   (functional)
owlie help     Show help
```

The commands above are the only ones `owlie` recognizes. Deferred commands
(`search`, `config`) are not exposed: they report an "unknown command" usage
error (code 2) rather than pretending to process content.

## Streams

- **stdout** carries the requested result only: raw text, or with `--json` a
  single versioned envelope `{ schemaVersion, command, result }` (or
  command-defined JSONL records for streaming commands, each carrying
  `schemaVersion` and `command`).
- **stderr** carries diagnostics and progress. In `--json` mode stderr is
  versioned JSONL: `{ schemaVersion, command, kind: "progress", event }`
  progress records and terminal `kind: "error"`/`kind: "cancelled"` records.
  Human diagnostics continue only outside `--json` mode.
- JSON output is never mixed with progress text.

## JSON subprocess protocol

`--json` is a unified, versioned machine protocol (ADR 0030). Every successful
single-result command writes `{ schemaVersion, command, result }` to stdout,
where `schemaVersion` is `1` and `result` holds the command-specific payload.
Streaming commands (`process --each`) write one JSONL record per item, each
with `schemaVersion` and `command` plus the command's record fields.

The closed consumer-facing error taxonomy on stderr terminal records is:

| Code                       | Exit | Meaning                                                                                    |
| -------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| `USAGE_ERROR`              | 2    | Invalid arguments or flags                                                                 |
| `VALIDATION_ERROR`         | 2    | Invalid input shape (thrown `ValidationError`)                                             |
| `CONFIGURATION_ERROR`      | 1    | Missing/conflicting configuration                                                          |
| `EXTRACTION_ERROR`         | 1    | Content extraction failed                                                                  |
| `ARTICLE_NO_READABLE_TEXT` | 1    | An article page has no readable text (often a JavaScript-rendered page, or not an article) |
| `ARTICLE_TEXT_DROPPED`     | 1    | Readable text was found but sanitizing removed it (an extractor bug)                       |
| `ARTICLE_TOO_SHORT`        | 1    | The article text is under 200 characters                                                   |
| `CAPTIONS_UNAVAILABLE`     | 1    | Requested captions are unavailable                                                         |
| `TRANSCRIPTION_ERROR`      | 1    | Local transcription failed                                                                 |
| `PROCESSING_ERROR`         | 1    | LLM processing failed                                                                      |
| `NOT_IMPLEMENTED`          | 3    | Not implemented                                                                            |
| `OWLIE_ERROR`              | 1    | General failure (fallback)                                                                 |
| `OUTPUT_LIMIT_EXCEEDED`    | 1    | Command wrote more stdout than its byte budget                                             |

The three `ARTICLE_*` codes replace `EXTRACTION_ERROR` for an article that
yields no text; their message (`no readable static article content at …`) is
unchanged. A consumer that matched `EXTRACTION_ERROR` for empty articles must
accept them too.

An error record may carry `details`: an object of counts, flags and enum
values that explain the failure (never URLs, page text or titles). It is
additive; `schemaVersion` stays `1`. The `ARTICLE_*` errors carry
`declaredSignal` (`og-article` | `json-ld-article` | `none` | `other`),
`htmlBytes`, `readableChars` (Readability's text), `sanitizedChars` (text left
after sanitizing) and `customElementCount`. Feed-batch item errors carry the
same `details`. An HTTP status failure carries `httpStatus`, plus
`retryAfterSeconds` when the server sent `Retry-After`.

Cancellation emits `kind: "cancelled"` instead of `kind: "error"` and exits
**130** (SIGINT/SIGTERM or an expired invocation deadline). All stderr records
redact secrets, URL userinfo, query strings, and fragments.

## v0.1 command surface

```text
owlie extract URL [--article | --feed | --podcast-media | --podcast-page | --podcast-apple] [--hn-content discussion|article|both] [--max-comments N] [--comment-depth N] [--max-top-level-comments N] [--abstract-only] [--include-replacements] [--json] [--language LANG] [--limit N] [--order feed|newest] [--timeout-ms N] [--max-network-bytes N] [--max-feed-bytes N] [--max-stdout-bytes N] [--max-media-bytes N]
owlie resolve URL [--podcast-media | --podcast-page | --podcast-apple] [--json] [--timeout-ms N] [--max-network-bytes N] [--max-stdout-bytes N]
owlie list URL [--limit N] [--order feed|newest] [--include-replacements] [--json] [--timeout-ms N] [--max-network-bytes N] [--max-feed-bytes N] [--max-stdout-bytes N]
owlie process [FILE] --prompt "..." [--model provider/model-id] [--input FILE] [--input-format text|json] [--json] [--timeout-ms N] [--max-network-bytes N] [--max-stdout-bytes N]
owlie process FEED_URL --each [--limit N] [--order feed|newest] --prompt "..." [--model provider/model-id] [--timeout-ms N] [--max-network-bytes N] [--max-feed-bytes N] [--max-stdout-bytes N]
owlie models [--provider <provider>] [--refresh] [--json] [--timeout-ms N] [--max-network-bytes N] [--max-stdout-bytes N]
owlie setup [--timeout-ms N] [--max-network-bytes N] [--max-stdout-bytes N]
owlie auth add <provider> | list | remove <provider>
owlie capabilities [--json]
```

- `extract` dispatches a direct URL through the registry: YouTube video URLs
  (`watch?v=`, `youtu.be/`, `/embed/`, and `/v/`, all canonicalized to
  `watch?v=<id>`) to the YouTube adapter, while YouTube `/live/` and `/shorts/`
  URLs are a `VALIDATION_ERROR` with no fallback; podcast direct-audio URLs, Apple Podcasts episode
  URLs, and safe server-rendered episode pages with declarative audio metadata
  to the podcast adapter. A remaining safe HTTP(S) URL is a page: the article
  adapter classifies it from one fetch (reusing the page an episode-page
  resolver already fetched). The page is an **article** when it declares
  `og:type` `article` or a JSON-LD `@type` of `Article`, `NewsArticle`,
  `BlogPosting`, `Report`, `ScholarlyArticle`, or `TechArticle` (including in
  `@graph`) and yields readable text, or when it declares no `og:type` and its
  readable text is at least 500 characters. An article page is written as a
  single `NormalizedDocument` (`adapterId: "article"`, no `ARTICLE_FALLBACK`
  warning). Any other page is a feed-discovery candidate using the same
  response: eligible `<link rel="alternate">` elements, otherwise the six
  fixed same-origin conventional paths, then the bounded linked-item batch on
  the top-ranked discovered feed. A page that is neither is one
  `CONFIGURATION_ERROR` naming both paths (ADR 0035).
  `--article` extracts the page as an article (an `EXTRACTION_ERROR` when it
  has no readable body) and `--feed` runs feed discovery only; both are
  authoritative with no fallback, exclude each other and the podcast resolver
  flags, and `--article` with a YouTube, direct feed, or Apple Podcasts show
  URL is a usage error (exit code 2). An Apple Podcasts show URL (no numeric
  `i` episode id) resolves to the show's RSS feed through Apple's public
  lookup API for both `list` and `extract`, which then behave as for the feed
  URL; a show without a public feed is an `EXTRACTION_ERROR`. Apple episodes
  resolve through Apple's public lookup API, with a matching RSS enclosure
  fallback. Other episode pages use audio signals only; they never execute
  JavaScript (ADR 0037). Strong signals (JSON-LD `PodcastEpisode`,
  `AudioObject`, or `MusicRecording` with a media URL, or an oEmbed resolving
  to audio) always make the page an episode. Weak signals (`<audio>`, a
  `<source>` inside it or with an audio type, an audio enclosure, or the page's
  own feed entry's audio enclosure) count only when the page does not declare
  itself an article (`og:type` article or a JSON-LD article type). A declared
  article with only weak signals, and any page with no audio, is classified as
  a page (article or feed-discovery candidate) as described above, reusing the
  fetched page. `--podcast-page` is authoritative and resolves weak signals
  even on a declared article.
  It writes transcript text, or a feed batch JSON envelope for a feed/page
  URL, or a JSON `NormalizedDocument` with `--json` for a direct item.
  `--language LANG` sets a comma-separated language priority list for YouTube
  transcripts (default `en`). Podcast
  transcription requires local Python with faster-whisper, ffmpeg, and ffprobe.
  A resolver-selection flag (`--podcast-media`, `--podcast-page`,
  `--podcast-apple`) asserts which podcast resolver finds the audio URL; at
  most one may be supplied, it overrides URL recognition, and a URL the selected
  resolver does not recognize is a usage error (exit code 2) rather than a
  fallback to another resolver or the article adapter. The invocation-wide
  `--timeout-ms N`, `--max-network-bytes N`, and `--max-stdout-bytes N` budgets
  are positive integers and apply as described below. `--max-media-bytes N`
  remains a direct-podcast-media override that bounds the binary download while
  retaining its safe default when omitted. Cancellation or the deadline
  terminates the active local command and cleans temporary media and
  transcription artifacts. Long media is transcribed in bounded five-minute
  chunks (two-second overlap) with monotonic progress.
- `extract` on a Hacker News item URL (`news.ycombinator.com/item?id=N`) reads
  the item through the official HN API (ADR 0038) and writes one
  `NormalizedDocument` with `sourceType: "hackernews"` and
  `adapterId: "hackernews"`. `--hn-content` chooses what is read:
  `discussion` (default) is the post and a bounded comment tree in HN's ranked
  order; `article` is the linked article, extracted with the `--article` rules
  (a text post returns its own text with an `HN_NO_LINKED_ARTICLE` warning;
  an unreadable article is an error); `both` is the article followed by the
  discussion (`# Article` and `# Discussion` sections), and an unreadable
  article keeps the discussion with an `HN_ARTICLE_UNAVAILABLE` warning.
  `--max-top-level-comments N` (default 30, max 100), `--comment-depth N`
  (reply levels, default 2, max 3) and `--max-comments N` (in total, default
  100, max 300) bound the comment tree; comments left out produce an
  `HN_COMMENTS_TRUNCATED` warning. A comment, deleted, dead or nonexistent
  item is an `EXTRACTION_ERROR`; an HN list URL is a `CONFIGURATION_ERROR`
  pointing to `owlie list`. `--hn-content` and the comment flags on a non-HN
  URL, and `--article`/`--feed` on an HN URL, are usage errors (exit code 2).
  `news.ycombinator.com/rss` is not an HN URL here: it stays an RSS feed.
- `extract` on a PDF link (a `.pdf` path, a declared `application/pdf` body,
  or a body starting with `%PDF-`) or a local PDF file writes an article (or
  `local`) document with `metadata.format: "pdf"` (ADR 0039). Encrypted,
  scanned (no text layer) and malformed PDFs are `EXTRACTION_ERROR`s.
- `extract` on an arXiv paper URL (`arxiv.org/abs|pdf|html/<id>`) writes one
  `NormalizedDocument` with `sourceType: "arxiv"` and `adapterId: "arxiv"`
  (ADR 0040): metadata from the arXiv API, then the HTML render (formulas as
  LaTeX), else the PDF, else the abstract with an `ARXIV_ABSTRACT_ONLY`
  warning. `--abstract-only` reads metadata and the abstract only. On an arXiv
  category feed (`rss.arxiv.org/rss/<cat>`, `arxiv.org/list/<cat>`) or API
  search (`export.arxiv.org/api/query?search_query=…`), `extract` writes the
  bounded batch envelope below. API requests are spaced three seconds apart.
- `extract` on a bioRxiv or medRxiv preprint URL
  (`<server>.org/content/<doi>[vN][.full|.full.pdf|…]`) writes one
  `NormalizedDocument` with `sourceType: "biorxiv"` and `adapterId: "biorxiv"`
  (ADR 0041): metadata from `api.biorxiv.org`, then the full-text page's body
  sections, else the PDF, else the abstract with a `BIORXIV_ABSTRACT_ONLY`
  warning. `--abstract-only` reads metadata and the abstract only. On a
  subject (`<server>.org/collection/<subject>`) or whole server
  (`<server>.org/collection`), `extract` writes the bounded batch envelope
  below. An unknown subject is a `CONFIGURATION_ERROR`. API requests are
  spaced one second apart, page and PDF requests two seconds; a repeated
  HTTP 429 is an `EXTRACTION_ERROR` with `details.httpStatus: 429`.
- `extract` on `https://github.com/OWNER/REPO` reads the GitHub-selected
  default-branch README. `/releases/latest` reads GitHub’s latest stable
  release; `/releases/tag/TAG` reads a specific published release, including a
  prerelease. The normalized text document uses `sourceType: github`; a release
  carries `repository`, `releaseId`, `tag`, `prerelease`, and `publishedAt`.
  An empty body produces `No release notes published.` and a
  `GITHUB_NO_RELEASE_NOTES` provenance warning.
- `list` on the repo root or `/releases` returns recent stable releases from a
  bounded GitHub API scan (max 200 items). Results are sorted by publication
  time within the scanned selection, not guaranteed to cover all history.
  `truncated` indicates additional eligible items or an incomplete scan; the
  latter sets `collection.metadata.scanLimitReached`. `--order` is feed-only.
- `extract` on a PubMed, PMC or Europe PMC article URL writes one
  `NormalizedDocument` with `sourceType: "pubmed"` and `adapterId: "pubmed"`
  (ADR 0042): metadata from PubMed, then the PMC full text when it is open,
  else the abstract with a `PUBMED_ABSTRACT_ONLY` warning; a PMC URL gets its
  PMID's identity. `--abstract-only` skips PMC. On a PubMed search URL
  (`pubmed.ncbi.nlm.nih.gov/?term=…`), `extract` writes the bounded batch
  envelope below. `--contact-email` (or `OWLIE_CONTACT_EMAIL`) and
  `--ncbi-api-key` (or `OWLIE_NCBI_API_KEY`) identify requests to NCBI;
  hosted mode reads them from flags and the process environment only.
- `extract` on an RSS/Atom feed URL — or an HTML page URL that exposes one —
  performs a bounded linked-item batch
  extraction and always writes a single versioned JSON envelope (regardless of
  `--json`) whose `result` is
  `{ collection, items: [{ url, title, document } | { url, title, error }], truncated }`.
  It carries on after per-item extraction errors and exits 1 if any item
  failed. `--limit N` bounds the batch (default 10, maximum 500); invalid or
  oversized limits fail with a clear error.
- `resolve` resolves a URL to a validated audio media URL without downloading
  or transcribing it. It accepts exactly one URL and zero or one
  resolver-selection flag. With no flag, podcast resolvers run in recognition
  order; it never dispatches to article extraction. It writes the media URL
  plus a newline to stdout, or a stable versioned JSON envelope with `--json`
  whose `result` is `{ resolver, mediaUrl, metadata }`. A flag the URL does not
  match is a usage error (exit code 2); resolution failures (no enclosure,
  unsafe media URL, incompatible content type) are general errors (exit code 1).
- `list` resolves an RSS/Atom feed URL (or discovers one from a supplied HTML
  page URL) and writes a bounded, line-oriented
  summary of its entries to stdout, or a single JSON envelope with `--json`
  (collection metadata, item metadata, and `truncated`; see
  [output formats](output-formats.md#feed-listings)). `--limit N` bounds the
  listing (default 10, maximum 500); invalid or oversized limits fail with a
  clear error. Raw entry HTML is never written to stdout.
  A feed is accepted whatever its URL shape: a discovered feed (such as
  `/atom/everything/`) and a supplied URL that itself serves a feed media type
  whose body parses as RSS or Atom (such as `/?feed=rss2`) are both listed.
  The same applies to feed batches in `extract` and `process --each`.
  A Hacker News list URL (`/`, `/news`, `/newest`, `/best`, `/ask`, `/show`,
  or `/submitted?id=USER`) lists its stories, in HN's order, through the
  official API (ADR 0038). Deleted, dead and comment items are skipped, and
  item fetches are capped at three per requested story
  (`collection.metadata.fetchCapReached` when the cap stops the listing). An
  HN item URL is a `CONFIGURATION_ERROR` pointing to `owlie extract`.
  An arXiv category URL lists its latest announcements and an arXiv search URL
  its newest submissions (ADR 0040, at most 200). Items carry `arxivId`,
  `version`, `announceType`, `authors`, `categories`, `primaryCategory`,
  `license` and `doi`; replacements are skipped unless `--include-replacements`
  is given. A bioRxiv/medRxiv subject or server lists the preprints posted in
  the last 14 days, newest first (ADR 0041, at most 200). Items carry `doi`,
  `server`, `version`, `authors`, `category`, `articleType`, `license` and
  `published`; revisions are skipped unless `--include-replacements` is
  given. A PubMed search URL lists the newest matching articles by
  publication date (ADR 0042, at most 200), with `pmid`, `pmcid`, `doi`,
  `authors`, `journal` and `publicationTypes`; `collection.metadata` carries
  `totalResults` and any `ignoredFilters`. `--order` with an arXiv,
  bioRxiv/medRxiv or PubMed collection URL, and
  `--abstract-only` or `--include-replacements` where they do not apply, are
  usage errors.
- `process` reads exactly one input — a positional http(s) URL, a positional
  file, `--input FILE`, or stdin — and rejects ambiguous multiple inputs
  (exit code 2). A URL is extracted first through the universal
  YouTube/podcast/article dispatch and then processed; a feed URL in
  single-input mode is rejected with guidance to use `--each`. Empty piped
  stdin is a clear error (exit code 1).
- `process FEED_URL --each` is the collection-processing mode. It resolves the
  feed (or discovers one from a supplied HTML page URL), then lists, extracts
  (through the same universal dispatch), and
  processes each bounded linked item sequentially in feed order, streaming one
  JSONL record per attempted entry to stdout. Every record carries
  `schemaVersion` and `command: "process"`. Success records add
  `{ item: { url, title }, document, result }`; failures add
  `{ item: { url, title }, error: { code, message, stage } }` where `stage` is
  `extraction` or `processing`. It retains successful items, exits 1 if any
  record is an error, and `--limit N` bounds the batch (default 10, maximum
  500). `--each` rejects `--input`, piped stdin, and URLs with no discoverable
  feed as usage errors (exit code 2).
- `process` selects a provider and model via `--model`. A compound
  `--model provider/model-id` is self-contained; a plain `--model model-id`
  resolves the provider from the deprecated `--provider` alias, then
  `OWLIE_PROVIDER`, then the saved active provider, and the model via `--model`
  (or `DEEPSEEK_MODEL`/`OPENAI_MODEL`). A `--provider` that disagrees with a
  compound `--model` provider is a usage error. DeepSeek documents
  `deepseek-chat` as a default; OpenAI has no default model. A missing or
  unknown provider, missing key, or missing model is a clear configuration
  error (exit code 1). Model ids are discovered at runtime from the provider,
  never validated against an Owlie-side allowlist.
- `models` lists a provider's current models from its live listing endpoint
  through the `ProviderCatalog` contract. With `--provider`, it lists one
  provider (plain model ids); without it, it lists all configured providers
  (as `provider/model-id`). Results are cached for one hour; `--refresh`
  re-queries, and a failed fetch falls back to a cached list with a diagnostic
  or fails clearly when there is no cache.
- `auth add <provider>` prompts for and stores an API key in the user config;
  `auth list` reports each provider's effective credential source
  (`environment` vs `stored`, never the key); `auth remove <provider>` deletes
  a stored key. Environment variables override stored keys.
- `capabilities` is a non-network, non-secret startup manifest command. With
  `--json` it writes a versioned envelope whose `result` is
  `{ version, protocolSchemaVersion, documentSchemaVersion, commands,
adapters, providers, resolvers, documentFormats }` (`documentFormats` lists the
  formats the article path reads: `html` and `pdf`, ADR 0039); plain output is concise human-readable
  text. `owlie --version --json` writes the versioned envelope
  `{ schemaVersion: 1, command: "version", result: <version> }` while plain
  `owlie --version` output is unchanged.

## Conventions

- `--quiet` / `-q` suppress diagnostics on stderr.
- `--json` emits the versioned JSON subprocess protocol on stdout (see above).
- `--env-file PATH` loads an explicit environment file (functional).
- `--hosted` enables deterministic hosted mode (see below).
- Commands support cancellation signals; libraries never call `process.exit`.
- Broken pipes (`EPIPE`) terminate quietly (exit 0) rather than dumping a stack
  trace.
- Secrets are never printed.

## Invocation-wide job controls

Every networked command (`extract`, `resolve`, `list`, `process`, `models`,
`setup`) accepts three invocation-wide budgets plus the existing bounded
collection limits:

- `--timeout-ms N` is one positive-integer deadline for the complete
  invocation. It composes with the injected SIGINT/SIGTERM signal and bounds
  listing, safe HTTP requests, extraction/transcription, feed batches, and
  provider calls. Feed batches share the single deadline; no later item or
  provider request starts after it expires. Expiry aborts participating work,
  cleans temporary artifacts, and exits 130 with a `kind: "cancelled"` record.
- `--max-network-bytes N` caps total network download bytes through the core
  `HttpFetchPolicy`/`DefaultHttpFetcher` seams (feeds, articles, episode
  pages, Apple lookups) and the direct-media streaming path. `--max-media-bytes`
  remains a direct-media-specific override.
- `--max-feed-bytes N` caps one feed response: any text response whose
  declared media type is RSS, Atom, or another XML type other than XHTML
  (listing, feed batches, discovery probes, and the Apple and episode-page
  feed fallbacks). The default is 32 MiB, because podcast feeds carry their
  whole back catalogue; HTML pages and other text responses keep 5 MiB.
  `--max-network-bytes` still caps the invocation total.
- `--order feed|newest` sets the entry order of `list`, `extract` feed batches
  and `process --each`. `feed` (the default) keeps feed document order, and
  the download stops as soon as the entry after the first `--limit` entries
  starts: only that prefix is read, parsed, and charged to
  `--max-network-bytes` and `--max-feed-bytes`, and `truncated` is `true`.
  Channel-level metadata that a feed places after its entries is not read in
  that case. If an entry in the prefix can't be used, the feed is read in full
  so the result never depends on where the download stopped. `newest` reads
  the whole feed and sorts entries by publication date, newest first, with
  undated entries after them in feed order. `--order` with a Hacker News URL
  is a usage error.
- `--max-stdout-bytes N` caps total stdout bytes before a response crosses the
  app-facing protocol boundary. Exceeding it is an `OUTPUT_LIMIT_EXCEEDED`
  error (exit 1), not a cancellation.

All three flags are positive integers and reject invalid values as usage errors
(exit 2). CPU and memory remain container-runtime controls; the CLI does not
attempt portable enforcement.

## Hosted mode

`--hosted` is a single strict switch available to every command. It makes one
invocation deterministic for a hosted subprocess: configuration comes from
command-line flags and injected process environment only. It disables implicit
`.env`/`.env.local` loading, `--env-file` (rejected as a usage error when
combined), the saved user configuration, and model-cache fallback
(`owlie models` always live-fetches and never reads or writes the cache).
`owlie auth` and `owlie setup` are rejected as a usage error (exit code 2)
before any prompt or state write. Non-hosted behavior and precedence are
unchanged. The extraction proxy is read from `OWLIE_PROXY_URL` or
`OWLIE_WEBSHARE_PROXY_USERNAME`/`OWLIE_WEBSHARE_PROXY_PASSWORD` in the process
environment (see [configuration](configuration.md#extraction-proxy)).

## Integrating Owlie as a subprocess

Any product can use Owlie as its extractor by running the published `owlie`
command. The contract is the same for every consumer (ADR 0034):

1. **Install a pinned version** of `@owlieio/owlie` and run its bin with Node
   directly (not through `npx`).
2. **Check compatibility at startup** with `owlie capabilities --json`: accept
   work only when `protocolSchemaVersion` and `documentSchemaVersion` are the
   versions your parser supports and the `adapters` you rely on are listed.
3. **Invoke with `--hosted --json`** plus explicit job controls
   (`--timeout-ms`, `--max-network-bytes`, `--max-stdout-bytes`), for example
   `owlie --hosted extract URL --json --timeout-ms 60000`.
4. **Pass configuration through the process environment only**, as an
   allowlist: the variables Owlie documents (provider keys for `process`, and
   `OWLIE_PROXY_URL` or the `OWLIE_WEBSHARE_PROXY_*` pair for an extraction
   proxy) and nothing else from your own environment.
5. **Read results from stdout** (one envelope, or JSONL for `process --each`)
   and **progress, errors, and cancellation from stderr** JSONL records. Map
   the documented [error codes](#json-subprocess-protocol) and exit codes to
   your own retry policy; Owlie does not retry on your behalf.
6. **Use `provenance`** (`sourceId`, `canonicalUrl`, `contentFingerprint`) for
   your own persistence and de-duplication. Identity and de-duplication policy
   belong to the consumer.

## Exit codes

| Code | Meaning         |
| ---- | --------------- |
| 0    | Success         |
| 1    | General error   |
| 2    | Usage error     |
| 3    | Not implemented |
| 130  | Cancelled       |

Cancellation (`CancelledError`, SIGINT/SIGTERM, or an expired invocation
`--timeout-ms` deadline) is a distinct, non-retryable outcome with a versioned
`kind: "cancelled"` terminal record in `--json` mode.

## `owlie doctor`

Reports Node version, OS and architecture, and per-provider readiness for each
functional provider (DeepSeek, OpenAI): the API key presence (`set`/`not set`,
never the value), its credential source (`environment` vs `stored`), and the
effective model id (for example `deepseek-chat`), or `null` when no model is
configured. Key/model resolution matches `owlie process` precedence — process
environment → `--env-file` → `.env.local` → `.env` → saved profile. It also
lists the functional adapters (YouTube, podcast, RSS, article), local
transcription readiness (Python + faster-whisper, ffmpeg, ffprobe, and the
configured Whisper model), and whether the configuration and cache directories
are writable. The JSON report includes `configurationSource`
(`"hosted" | "local"`); in hosted mode it resolves provider readiness from
flags and process environment only. It also includes `proxy`: `{ mode: "none" |
"url" | "webshare" | "invalid", source: "env" | "env-file" | "user-config" | null
}` (plus `error` when invalid), never the proxy host or credentials.
