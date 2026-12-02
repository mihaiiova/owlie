import type {
  CollectionAdapter,
  ContentItem,
  HttpFetcher,
  HttpFetchPolicy,
  ItemAdapter,
  NormalizedDocument,
  Transcriber,
} from '@owlieio/core';
import {
  assertNoUrlCredentials,
  CancelledError,
  ConfigurationError,
  listCollection,
  NotHandledError,
  resolveItem,
} from '@owlieio/core';
import { RssAdapter } from '@owlieio/adapter-rss';
import { parseAppleShowUrl, PodcastAdapter } from '@owlieio/adapter-podcast';
import { WhisperLocalTranscriber } from '@owlieio/provider-whisper';
import type { CliIo } from '../io.js';
import { ExitCode, exitCodeForError } from '../io.js';
import type { CliOptions } from '../cli.js';
import { cacheDir, readUserConfig } from '../config.js';
import type { UserConfig } from '../config.js';
import { canClassifyPage, extractWithFallback } from '../dispatch.js';
import type { PageClassifier } from '../dispatch.js';
import {
  discoverFeedUrlFromResponse,
  extractLinkedItem,
  feedLocator,
  itemRef,
  resolveAppleShowCollection,
  resolveFeedCollectionUrl,
  withCollectionMetadata,
  toBatchError,
} from '../feed.js';
import { parseCollectionLimit } from '../limits.js';
import {
  createArxivCollectionAdapter,
  createBiorxivCollectionAdapter,
  createPubmedSearchAdapter,
  defaultItemAdapters,
} from '../registry.js';
import { resolveNcbiSettings } from '../ncbi.js';
import { parseArxivCollectionUrl, parseArxivPaperUrl } from '@owlieio/adapter-arxiv';
import { isBiorxivCollectionPath, parseBiorxivPaperUrl } from '@owlieio/adapter-biorxiv';
import { parsePubmedArticleUrl, parsePubmedSearchUrl } from '@owlieio/adapter-pubmed';
import { resolvePodcastAudio } from '../resolvers.js';
import { summarizeCollection } from './list.js';
import {
  createCommandSpinner,
  createProgressSink,
  redactUrl,
  writeCommandError,
  writeResultEnvelope,
  writeTerminalRecord,
  writeUsageError,
} from '../protocol.js';
import { localPdfDocument, readLocalPdf } from '../local-pdf.js';
import { finalizeDocument, ARTICLE_FALLBACK_WARNING } from '../provenance.js';
import type { SpinnerLike } from '../spinner.js';
import { writeDiagnostic } from '../style.js';
import { parsePositiveIntegerFlag } from '../invocation.js';
import { MAX_COMMENT_BOUNDS, type HackerNewsCommentBounds } from '@owlieio/adapter-hackernews';
import { extractHackerNewsItem, isHackerNewsAdapter } from '../hackernews.js';
import { lazyExtractionNetwork } from '../proxy.js';
import type { ExtractionNetwork, ExtractionNetworkDeps } from '../proxy.js';

export interface ExtractDeps {
  /** Ordered item adapters for direct-URL dispatch (specialized first). */
  itemAdapters?: readonly ItemAdapter[];
  /** Collection adapter used to recognize and list RSS/Atom feeds. */
  feedAdapter?: CollectionAdapter;
  /** Collection adapter for arXiv categories and queries (tests substitute an offline one). */
  arxivCollectionAdapter?: CollectionAdapter;
  /** Collection adapter for bioRxiv/medRxiv subjects (tests substitute an offline one). */
  biorxivCollectionAdapter?: CollectionAdapter;
  /** Collection adapter for PubMed searches (tests substitute an offline one). */
  pubmedSearchAdapter?: CollectionAdapter;
  signal?: AbortSignal;
  readConfig?: () => UserConfig;
  spinner?: SpinnerLike;
  /** Fetcher used by explicit resolver-selection flag extraction. */
  fetcher?: HttpFetcher;
  /** Transcriber used by explicit resolver-selection flag extraction. */
  transcriber?: Transcriber;
  /** Cache directory used by explicit resolver-selection flag extraction. */
  cacheDir?: string;
  /** Invocation-wide network fetch policy (max download bytes). */
  networkPolicy?: HttpFetchPolicy;
  /** Injected CLI-boundary clock for the provenance `fetchedAt` stamp. */
  clock?: () => Date;
  /** Proxy resolution inputs and fetcher factory for the default adapters. */
  network?: ExtractionNetworkDeps;
}

/** Parses a comma-separated `--language` value into a priority list. */
export function parseLanguages(language?: string): string[] | undefined {
  if (!language) return undefined;
  const languages = language
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return languages.length > 0 ? languages : undefined;
}

/** A structured per-item extraction error in the feed envelope. */
export interface ExtractBatchError {
  code: string;
  message: string;
  stage: 'extraction';
}

/** One attempted feed entry: a document on success, or a structured error. */
export interface ExtractBatchItem {
  url: string;
  title?: string;
  document?: NormalizedDocument;
  error?: ExtractBatchError;
}

/** The single JSON envelope written by `owlie extract` for a feed URL. */
export interface ExtractBatchEnvelope {
  collection: ReturnType<typeof summarizeCollection>;
  items: ExtractBatchItem[];
  truncated: boolean;
}

function toExtractError(error: unknown): ExtractBatchError {
  return toBatchError(error, 'extraction');
}

export async function runExtractCommand(
  args: string[],
  io: CliIo,
  options: CliOptions,
  deps: ExtractDeps = {},
): Promise<number> {
  const [url, extra] = args;
  if (url === undefined) {
    if (!options.quiet) writeUsageError(io, options, 'extract', 'extract requires a URL');
    return ExitCode.Usage;
  }
  if (extra !== undefined) {
    if (!options.quiet) writeUsageError(io, options, 'extract', `unexpected argument "${extra}"`);
    return ExitCode.Usage;
  }

  const paperUsage = paperFlagsUsageError(url, options);
  if (paperUsage !== undefined) {
    if (!options.quiet) writeUsageError(io, options, 'extract', paperUsage);
    return ExitCode.Usage;
  }

  let localPdf: Uint8Array | undefined;
  try {
    localPdf = await readLocalPdf(url, deps.signal);
  } catch (error) {
    writeCommandError(io, options, 'extract', error);
    return exitCodeForError(error);
  }
  if (localPdf !== undefined) {
    return runLocalPdfExtraction(url, localPdf, io, options, deps);
  }

  let maxMediaBytes: number | undefined;
  let hackerNewsComments: Partial<HackerNewsCommentBounds>;
  try {
    maxMediaBytes = parsePositiveIntegerFlag(options.maxMediaBytes, '--max-media-bytes');
    hackerNewsComments = parseCommentBounds(options);
  } catch (error) {
    if (!options.quiet) writeUsageError(io, options, 'extract', (error as Error).message);
    return ExitCode.Usage;
  }

  const readConfig: () => UserConfig = options.hosted
    ? () => ({})
    : (deps.readConfig ?? readUserConfig);
  const network = lazyExtractionNetwork(options, { readConfig: deps.readConfig, ...deps.network });

  if (options.resolver !== undefined) {
    if (usesHackerNewsFlags(options)) {
      if (!options.quiet) {
        writeUsageError(
          io,
          options,
          'extract',
          '--hn-content and the comment flags cannot be used with a resolver flag',
        );
      }
      return ExitCode.Usage;
    }
    return runResolverExtraction(
      url,
      io,
      options,
      deps,
      options.resolver,
      readConfig,
      maxMediaBytes,
      network,
    );
  }

  let itemAdapters: readonly ItemAdapter[];
  let feedAdapter: CollectionAdapter;
  try {
    itemAdapters =
      deps.itemAdapters ??
      defaultItemAdapters({
        languages: parseLanguages(options.language),
        fetcher: network().fetcher,
        youtube: network().youtube,
        cacheDir: cacheDir(),
        whisperModel: readConfig().transcription?.model,
        mediaMaxBytes: maxMediaBytes,
        networkPolicy: deps.networkPolicy,
        hackerNewsComments,
        abstractOnly: options.abstractOnly,
        ncbi: resolveNcbiSettings(options, deps.network?.env, deps.network?.loadFile),
      });
    feedAdapter =
      deps.feedAdapter ??
      new RssAdapter({ fetcher: network().fetcher, policy: deps.networkPolicy });
  } catch (error) {
    writeCommandError(io, options, 'extract', error);
    return exitCodeForError(error);
  }

  const hackerNews = itemAdapters.find(isHackerNewsAdapter);
  const isHackerNewsUrl = hackerNews?.recognize({ url }) ?? false;
  if (!isHackerNewsUrl && usesHackerNewsFlags(options)) {
    if (!options.quiet) {
      writeUsageError(
        io,
        options,
        'extract',
        '--hn-content and the comment flags can only be used with a Hacker News item URL',
      );
    }
    return ExitCode.Usage;
  }
  if (isHackerNewsUrl && options.order !== undefined) {
    if (!options.quiet) {
      writeUsageError(io, options, 'extract', '--order applies to RSS/Atom feeds, not Hacker News');
    }
    return ExitCode.Usage;
  }
  if (isHackerNewsUrl && options.page !== undefined) {
    if (!options.quiet) {
      writeUsageError(
        io,
        options,
        'extract',
        `--${options.page} cannot be used with a Hacker News URL (use --hn-content)`,
      );
    }
    return ExitCode.Usage;
  }

  const github = itemAdapters.find((adapter) => adapter.sourceType === 'github');
  const isGithubUrl = github?.recognize({ url }) ?? false;
  if (isGithubUrl && options.order !== undefined) {
    if (!options.quiet) {
      writeUsageError(io, options, 'extract', '--order applies to RSS/Atom feeds, not GitHub');
    }
    return ExitCode.Usage;
  }

  const arxivCollection = parseArxivCollectionUrl(url);
  const isBiorxivCollection = isBiorxivCollectionPath(url);
  const isPubmedSearch = parsePubmedSearchUrl(url) !== undefined;

  const isAppleShowUrl = parseAppleShowUrl(url) !== undefined;
  if (options.page === 'article' && isAppleShowUrl) {
    if (!options.quiet) {
      writeUsageError(
        io,
        options,
        'extract',
        '--article cannot be used with an Apple Podcasts show URL',
      );
    }
    return ExitCode.Usage;
  }

  if (options.page === 'article') {
    const specializedMatch = itemAdapters.some(
      (adapter) => adapter.sourceType === 'youtube' && adapter.recognize({ url }),
    );
    if (specializedMatch || feedAdapter.recognize({ url })) {
      const kind = specializedMatch ? 'a YouTube URL' : 'a direct feed URL';
      if (!options.quiet) {
        writeUsageError(io, options, 'extract', `--article cannot be used with ${kind}`);
      }
      return ExitCode.Usage;
    }
  }

  const spinner = createCommandSpinner(io, options, deps.spinner);

  try {
    if (hackerNews !== undefined && isHackerNewsUrl) {
      assertNoUrlCredentials(url);
      const progress = createProgressSink(io, options, 'extract', (event) => {
        if (event.type === 'started') spinner.start(`extracting ${event.target}`);
      });
      const document = await extractHackerNewsItem({
        url,
        mode: options.hnContent ?? 'discussion',
        adapter: hackerNews,
        articleAdapters: articleAdapters(itemAdapters),
        signal: deps.signal,
        progress,
        clock: deps.clock,
      });
      spinner.stop();
      writeDocument(io, options, document);
      return ExitCode.Success;
    }
    if (options.page === 'article') {
      return await runDirectExtraction(
        url,
        io,
        articleAdapters(itemAdapters),
        spinner,
        options,
        deps,
      );
    }
    if (isAppleShowUrl) {
      spinner.start('looking up Apple Podcasts show');
      const show = await resolveAppleShowCollection(url, {
        fetcher: () => network().fetcher,
        policy: deps.networkPolicy,
        signal: deps.signal,
      });
      if (show !== undefined) {
        return await runFeedExtraction(
          show.feedUrl,
          io,
          itemAdapters,
          feedAdapter,
          spinner,
          options,
          deps,
          show.collectionMetadata,
        );
      }
    }
    if (arxivCollection !== undefined && options.page === undefined) {
      const arxivAdapter =
        deps.arxivCollectionAdapter ??
        createArxivCollectionAdapter({
          fetcher: network().fetcher,
          networkPolicy: deps.networkPolicy,
          includeReplacements: options.includeReplacements,
        });
      return await runFeedExtraction(url, io, itemAdapters, arxivAdapter, spinner, options, deps);
    }
    if (isBiorxivCollection && options.page === undefined) {
      const biorxivAdapter =
        deps.biorxivCollectionAdapter ??
        createBiorxivCollectionAdapter({
          fetcher: network().fetcher,
          networkPolicy: deps.networkPolicy,
          includeReplacements: options.includeReplacements,
        });
      return await runFeedExtraction(url, io, itemAdapters, biorxivAdapter, spinner, options, deps);
    }
    if (isPubmedSearch && options.page === undefined) {
      const pubmedAdapter =
        deps.pubmedSearchAdapter ??
        createPubmedSearchAdapter({
          fetcher: network().fetcher,
          networkPolicy: deps.networkPolicy,
          ncbi: resolveNcbiSettings(options, deps.network?.env, deps.network?.loadFile),
        });
      return await runFeedExtraction(url, io, itemAdapters, pubmedAdapter, spinner, options, deps);
    }
    if (options.page === 'feed') {
      const feedUrl = await resolveFeedCollectionUrl(feedAdapter, url, deps.signal);
      return await runFeedExtraction(
        feedUrl,
        io,
        itemAdapters,
        feedAdapter,
        spinner,
        options,
        deps,
      );
    }
    if (feedAdapter.recognize({ url })) {
      return await runFeedExtraction(url, io, itemAdapters, feedAdapter, spinner, options, deps);
    }
    return await runDirectOrDiscoveredExtraction(
      url,
      io,
      itemAdapters,
      feedAdapter,
      spinner,
      options,
      deps,
    );
  } catch (error) {
    spinner.stop();
    writeCommandError(io, options, 'extract', error);
    return exitCodeForError(error);
  }
}

/**
 * The usage error for the paper flags (`--abstract-only`,
 * `--include-replacements`) on a URL they do not apply to, and for `--order`
 * on an arXiv, bioRxiv/medRxiv or PubMed collection (the source sets the
 * order), if any.
 */
export function paperFlagsUsageError(
  url: string,
  options: Pick<CliOptions, 'abstractOnly' | 'includeReplacements' | 'order'>,
): string | undefined {
  const arxivCollection = parseArxivCollectionUrl(url);
  const biorxivCollection = isBiorxivCollectionPath(url);
  const pubmedSearch = parsePubmedSearchUrl(url) !== undefined;
  const isPaper =
    parseArxivPaperUrl(url) !== undefined ||
    parseBiorxivPaperUrl(url) !== undefined ||
    parsePubmedArticleUrl(url) !== undefined;
  const isCollection = arxivCollection !== undefined || biorxivCollection || pubmedSearch;
  if (options.abstractOnly && !isCollection && !isPaper) {
    return '--abstract-only applies to arXiv, bioRxiv/medRxiv and PubMed paper and collection URLs';
  }
  if (options.includeReplacements && arxivCollection?.kind !== 'category' && !biorxivCollection) {
    return '--include-replacements applies to arXiv category feeds and bioRxiv/medRxiv collections';
  }
  if (isCollection && options.order !== undefined) {
    return '--order applies to RSS/Atom feeds, not arXiv, bioRxiv/medRxiv or PubMed collections';
  }
  return undefined;
}

/** Whether any Hacker News-only extract flag was given. */
function usesHackerNewsFlags(options: CliOptions): boolean {
  return (
    options.hnContent !== undefined ||
    options.maxComments !== undefined ||
    options.commentDepth !== undefined ||
    options.maxTopLevelComments !== undefined
  );
}

/** The Hacker News comment-bound flags and the bound each one sets. */
const COMMENT_BOUND_FLAGS: ReadonlyArray<{
  flag: string;
  option: 'maxComments' | 'commentDepth' | 'maxTopLevelComments';
  bound: keyof HackerNewsCommentBounds;
}> = [
  { flag: '--max-comments', option: 'maxComments', bound: 'maxComments' },
  { flag: '--comment-depth', option: 'commentDepth', bound: 'depth' },
  { flag: '--max-top-level-comments', option: 'maxTopLevelComments', bound: 'maxTopLevelComments' },
];

/**
 * Parses the Hacker News comment-bound flags and checks each against its
 * maximum. Throws {@link ConfigurationError} for an invalid value.
 */
function parseCommentBounds(options: CliOptions): Partial<HackerNewsCommentBounds> {
  const bounds: Partial<HackerNewsCommentBounds> = {};
  for (const { flag, option, bound } of COMMENT_BOUND_FLAGS) {
    const value = parsePositiveIntegerFlag(options[option], flag);
    if (value === undefined) continue;
    if (value > MAX_COMMENT_BOUNDS[bound]) {
      throw new ConfigurationError(`${flag} must be at most ${MAX_COMMENT_BOUNDS[bound]}`);
    }
    bounds[bound] = value;
  }
  return bounds;
}

/** stderr notice when a URL defers from audio resolution to article text. */
export const ARTICLE_FALLBACK_NOTICE = ARTICLE_FALLBACK_WARNING.message;

/** Whether an error means "no item adapter recognized this URL". */
function isNoAdapterConfigurationError(error: unknown): boolean {
  return (
    error instanceof ConfigurationError && error.message.startsWith('no adapter recognizes URL')
  );
}

/** The article adapter alone, for `--article`. */
function articleAdapters(itemAdapters: readonly ItemAdapter[]): ItemAdapter[] {
  const article = itemAdapters.filter((adapter) => adapter.sourceType === 'article');
  if (article.length === 0) {
    throw new ConfigurationError('article extraction is not available');
  }
  return article;
}

/**
 * Routes a non-feed URL through the specialized item adapters (YouTube,
 * podcast). When none handles it, the page is classified from one fetch: an
 * article page is extracted as a single document, and any other page goes to
 * bounded feed discovery using the same fetched response. A page that is
 * neither fails with one error naming both paths.
 */
async function runDirectOrDiscoveredExtraction(
  url: string,
  io: CliIo,
  itemAdapters: readonly ItemAdapter[],
  feedAdapter: CollectionAdapter,
  spinner: SpinnerLike,
  options: CliOptions,
  deps: ExtractDeps,
): Promise<number> {
  const specialized = itemAdapters.filter((adapter) => adapter.sourceType !== 'article');
  let deferred: NotHandledError | undefined;
  try {
    return await runDirectExtraction(url, io, specialized, spinner, options, deps);
  } catch (error) {
    if (error instanceof NotHandledError) deferred = error;
    else if (!isNoAdapterConfigurationError(error)) throw error;
  }

  const classifier = itemAdapters.find(
    (adapter): adapter is PageClassifier =>
      adapter.sourceType === 'article' && canClassifyPage(adapter) && adapter.recognize({ url }),
  );
  if (classifier === undefined) {
    const feedUrl = await resolveFeedCollectionUrl(feedAdapter, url, deps.signal);
    return await runFeedExtraction(feedUrl, io, itemAdapters, feedAdapter, spinner, options, deps);
  }

  const fetchedAt = (deps.clock?.() ?? new Date()).toISOString();
  const progress = createProgressSink(io, options, 'extract', (event) => {
    if (event.type === 'started') spinner.start(`extracting ${event.target}`);
  });
  const item = await resolveItem(classifier, { url }, { signal: deps.signal });
  const page = await classifier.classify(item, {
    signal: deps.signal,
    progress,
    fetchedAt,
    ...(deferred?.deferredResponse ? { response: deferred.deferredResponse } : {}),
  });
  if (page.isArticle && page.document !== undefined) {
    const document = finalizeDocument(page.document, { adapterId: classifier.id, fetchedAt });
    spinner.stop();
    writeDocument(io, options, document);
    return ExitCode.Success;
  }

  const feedUrl = await discoverFeedUrlFromResponse(feedAdapter, page.response, deps.signal);
  if (feedUrl === undefined) {
    throw new ConfigurationError(`no article content or RSS/Atom feed found at ${url}`);
  }
  return await runFeedExtraction(feedUrl, io, itemAdapters, feedAdapter, spinner, options, deps);
}

/**
 * Extracts a local PDF file (ADR 0039). The URL-only flags (resolvers,
 * `--article`/`--feed`, Hacker News options) do not apply to a file.
 */
async function runLocalPdfExtraction(
  path: string,
  bytes: Uint8Array,
  io: CliIo,
  options: CliOptions,
  deps: ExtractDeps,
): Promise<number> {
  if (
    options.resolver !== undefined ||
    options.page !== undefined ||
    usesHackerNewsFlags(options)
  ) {
    if (!options.quiet) {
      writeUsageError(io, options, 'extract', 'URL options cannot be used with a local PDF file');
    }
    return ExitCode.Usage;
  }
  const spinner = createCommandSpinner(io, options, deps.spinner);
  try {
    spinner.start(`extracting ${path}`);
    const document = await localPdfDocument(path, bytes, {
      fetchedAt: (deps.clock?.() ?? new Date()).toISOString(),
      signal: deps.signal,
    });
    spinner.stop();
    writeDocument(io, options, document);
    return ExitCode.Success;
  } catch (error) {
    spinner.stop();
    writeCommandError(io, options, 'extract', error);
    return exitCodeForError(error);
  }
}

function writeDocument(io: CliIo, options: CliOptions, document: NormalizedDocument): void {
  if (options.json) {
    writeResultEnvelope(io, 'extract', document);
  } else {
    io.stdout.write(document.text + '\n');
  }
}

async function runDirectExtraction(
  url: string,
  io: CliIo,
  itemAdapters: readonly ItemAdapter[],
  spinner: SpinnerLike,
  options: CliOptions,
  deps: ExtractDeps,
): Promise<number> {
  assertNoUrlCredentials(url);
  const progress = createProgressSink(io, options, 'extract', (event) => {
    if (event.type === 'started') spinner.start(`extracting ${event.target}`);
    else if (event.type === 'progress' && event.message) spinner.update?.(event.message);
  });
  const { document } = await extractWithFallback(
    itemAdapters,
    { url },
    {
      signal: deps.signal,
      progress,
      clock: deps.clock,
    },
  );
  spinner.stop();
  writeDocument(io, options, document);
  return ExitCode.Success;
}

/**
 * Runs an explicitly selected audio resolver: resolve → download → transcribe.
 * The selected resolver is authoritative — a URL it does not recognize is a
 * usage error, and a resolution failure does not fall back to another resolver
 * or the article adapter.
 */
async function runResolverExtraction(
  url: string,
  io: CliIo,
  options: CliOptions,
  deps: ExtractDeps,
  resolverName: string,
  readConfig: () => UserConfig,
  maxMediaBytes: number | undefined,
  network: () => ExtractionNetwork,
): Promise<number> {
  const spinner = createCommandSpinner(io, options, deps.spinner);
  const fetchedAt = (deps.clock?.() ?? new Date()).toISOString();

  try {
    const fetcher = deps.fetcher ?? network().fetcher;
    const transcriber =
      deps.transcriber ?? new WhisperLocalTranscriber({ model: readConfig().transcription?.model });
    const workCacheDir = deps.cacheDir ?? cacheDir();
    assertNoUrlCredentials(url);
    const resolved = await resolvePodcastAudio(url, {
      fetcher,
      resolverName,
      signal: deps.signal,
      policy: deps.networkPolicy,
    });
    const item: ContentItem = {
      id: `podcast:episode:${redactUrl(url)}`,
      sourceType: 'podcast',
      canonicalUrl: resolved.mediaUrl,
      metadata: { platform: 'podcast', ...(resolved.metadata ?? {}) },
    };
    const adapter = new PodcastAdapter({
      fetcher,
      transcriber,
      cacheDir: workCacheDir,
      mediaFetchPolicy: {
        ...(deps.networkPolicy ?? {}),
        ...(maxMediaBytes === undefined ? {} : { maxResponseBytes: maxMediaBytes }),
      },
    });
    const progress = createProgressSink(io, options, 'extract', (event) => {
      if (event.type === 'started') spinner.start(`extracting ${event.target}`);
      else if (event.type === 'progress' && event.message) spinner.update?.(event.message);
    });
    const extracted = await adapter.extract(item, { signal: deps.signal, progress, fetchedAt });
    const document = finalizeDocument(extracted, {
      adapterId: adapter.id,
      fetchedAt,
      resolverId: resolverName,
      // Source identity derives from the canonical supplied locator, never the
      // resolved (possibly signed) media URL.
      sourceId: `podcast:episode:${redactUrl(url)}`,
      canonicalUrl: url,
    });
    spinner.stop();

    if (options.json) {
      writeResultEnvelope(io, 'extract', document);
    } else {
      io.stdout.write(document.text + '\n');
    }
    return ExitCode.Success;
  } catch (error) {
    spinner.stop();
    if (error instanceof ConfigurationError) {
      if (!options.quiet) {
        if (options.json) writeTerminalRecord(io, 'extract', error);
        else writeDiagnostic(io, 'warning', error.message);
      }
      return exitCodeForError(error);
    }
    writeCommandError(io, options, 'extract', error);
    return exitCodeForError(error);
  }
}

async function runFeedExtraction(
  url: string,
  io: CliIo,
  itemAdapters: readonly ItemAdapter[],
  feedAdapter: CollectionAdapter,
  spinner: SpinnerLike,
  options: CliOptions,
  deps: ExtractDeps,
  collectionMetadata?: Record<string, unknown>,
): Promise<number> {
  const limit = parseCollectionLimit(options.limit);
  spinner.start('extracting feed');
  const result = withCollectionMetadata(
    await listCollection(feedAdapter, feedLocator(url), {
      limit,
      signal: deps.signal,
      ...(options.order === undefined ? {} : { sort: options.order }),
    }),
    collectionMetadata,
  );

  const items: ExtractBatchItem[] = [];
  let failed = false;

  for (const [index, entry] of result.items.entries()) {
    if (deps.signal?.aborted) throw new CancelledError('extraction cancelled');
    const position = index + 1;
    const entryUrl = entry.canonicalUrl;
    const progress = createProgressSink(io, options, 'extract', (event) => {
      if (event.type === 'started')
        spinner.update?.(`extracting [${position}/${result.items.length}] ${event.target}`);
      else if (event.type === 'progress' && event.message) spinner.update?.(event.message);
    });
    try {
      const outcome = await extractLinkedItem({
        url: entryUrl,
        title: entry.title,
        entry,
        itemAdapters,
        signal: deps.signal,
        progress,
        clock: deps.clock,
      });
      items.push(outcome);
    } catch (error) {
      if (error instanceof CancelledError || deps.signal?.aborted) throw error;
      failed = true;
      items.push({ ...itemRef(entryUrl, entry.title), error: toExtractError(error) });
    }
  }

  const envelope: ExtractBatchEnvelope = {
    collection: summarizeCollection(result.collection),
    items,
    truncated: result.truncated,
  };
  spinner.stop();
  writeResultEnvelope(io, 'extract', envelope);
  return failed ? ExitCode.Error : ExitCode.Success;
}
