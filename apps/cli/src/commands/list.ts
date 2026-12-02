import type {
  CollectionAdapter,
  CollectionListResult,
  ContentCollection,
  ContentItem,
  HttpFetchPolicy,
} from '@owlieio/core';
import { assertNoUrlCredentials, listCollection } from '@owlieio/core';
import { RssAdapter } from '@owlieio/adapter-rss';
import { isHackerNewsUrl } from '@owlieio/adapter-hackernews';
import { isGithubUrl } from '@owlieio/adapter-github';
import {
  createArxivCollectionAdapter,
  createBiorxivCollectionAdapter,
  createGithubAdapter,
  createHackerNewsAdapter,
  createPubmedSearchAdapter,
} from '../registry.js';
import { resolveNcbiSettings } from '../ncbi.js';
import { parseArxivCollectionUrl } from '@owlieio/adapter-arxiv';
import { isBiorxivCollectionPath } from '@owlieio/adapter-biorxiv';
import { parsePubmedSearchUrl } from '@owlieio/adapter-pubmed';
import { paperFlagsUsageError } from './extract.js';
import type { CliIo } from '../io.js';
import { ExitCode, exitCodeForError } from '../io.js';
import type { CliOptions } from '../cli.js';
import { parseCollectionLimit } from '../limits.js';
import {
  feedLocator,
  listedItemMetadata,
  resolveAppleShowCollection,
  resolveFeedCollectionUrl,
  withCollectionMetadata,
} from '../feed.js';
import {
  createCommandSpinner,
  writeCommandError,
  writeResultEnvelope,
  writeUsageError,
} from '../protocol.js';
import type { SpinnerLike } from '../spinner.js';

/** Injectable seams for `owlie list` (tests substitute an offline adapter). */
import { extractionNetwork, lazyExtractionNetwork } from '../proxy.js';
import type { ExtractionNetworkDeps } from '../proxy.js';

export interface ListDeps {
  adapter?: CollectionAdapter;
  /** Collection adapter for Hacker News list URLs (tests substitute an offline one). */
  hackerNewsAdapter?: CollectionAdapter;
  /** Collection adapter for GitHub repository URLs (tests substitute an offline one). */
  githubAdapter?: CollectionAdapter;
  /** Collection adapter for arXiv categories and queries (tests substitute an offline one). */
  arxivAdapter?: CollectionAdapter;
  /** Collection adapter for bioRxiv/medRxiv subjects (tests substitute an offline one). */
  biorxivAdapter?: CollectionAdapter;
  /** Collection adapter for PubMed searches (tests substitute an offline one). */
  pubmedAdapter?: CollectionAdapter;
  signal?: AbortSignal;
  spinner?: SpinnerLike;
  /** Invocation-wide network fetch policy (max download bytes). */
  networkPolicy?: HttpFetchPolicy;
  /** Proxy resolution inputs and fetcher factory for the default adapter. */
  network?: ExtractionNetworkDeps;
}

/** A safe, HTML-free summary of one listed item. */
export interface ListItemSummary {
  id: string;
  sourceType: string;
  canonicalUrl: string;
  title?: string;
  description?: string;
  publishedAt?: string;
  author?: string;
  /** Allowlisted identity and media facts (entry id and its source, enclosures, media). */
  metadata?: Record<string, unknown>;
}

/** A safe, HTML-free summary of the listed collection. */
export interface ListCollectionSummary {
  id: string;
  sourceType: string;
  canonicalUrl: string;
  title?: string;
  metadata: Record<string, unknown>;
}

/** The single JSON envelope written by `owlie list --json`. */
export interface ListEnvelope {
  collection: ListCollectionSummary;
  items: ListItemSummary[];
  truncated: boolean;
}

/**
 * Parses a raw `--limit` value into a bounded positive integer, defaulting to
 * the core collection limit when absent and rejecting invalid or oversized
 * values with a {@link ConfigurationError}.
 *
 * @deprecated Use {@link parseCollectionLimit} directly; kept for the public
 * CLI API and existing callers.
 */
export function parseListLimit(raw: string | undefined): number {
  return parseCollectionLimit(raw);
}

export function summarizeCollection(collection: ContentCollection): ListCollectionSummary {
  assertNoUrlCredentials(collection.canonicalUrl);
  const summary: ListCollectionSummary = {
    id: collection.id,
    sourceType: collection.sourceType,
    canonicalUrl: collection.canonicalUrl,
    metadata: collection.metadata,
  };
  if (collection.title) summary.title = collection.title;
  return summary;
}

export function summarizeItem(item: ContentItem): ListItemSummary {
  assertNoUrlCredentials(item.canonicalUrl);
  const summary: ListItemSummary = {
    id: item.id,
    sourceType: item.sourceType,
    canonicalUrl: item.canonicalUrl,
  };
  if (item.title) summary.title = item.title;
  if (item.description) summary.description = item.description;
  if (item.publishedAt) summary.publishedAt = item.publishedAt;
  if (item.author) summary.author = item.author;
  const metadata = listedItemMetadata(item);
  if (Object.keys(metadata).length > 0) summary.metadata = metadata;
  return summary;
}

export function buildEnvelope(result: CollectionListResult): ListEnvelope {
  return {
    collection: summarizeCollection(result.collection),
    items: result.items.map(summarizeItem),
    truncated: result.truncated,
  };
}

/** Stable, line-oriented human summary that never exposes raw entry HTML. */
export function formatListSummary(envelope: ListEnvelope): string {
  const lines: string[] = [envelope.collection.title ?? envelope.collection.canonicalUrl];
  for (const item of envelope.items) {
    const label = item.title ?? item.id;
    const meta = [item.publishedAt, item.author].filter((value): value is string => Boolean(value));
    const suffix = meta.length > 0 ? ` (${meta.join(' · ')})` : '';
    lines.push(`${label} — ${item.canonicalUrl}${suffix}`);
  }
  return lines.join('\n') + '\n';
}

export async function runListCommand(
  args: string[],
  io: CliIo,
  options: CliOptions,
  deps: ListDeps = {},
): Promise<number> {
  const [url, extra] = args;
  if (url === undefined) {
    if (!options.quiet) writeUsageError(io, options, 'list', 'list requires a URL');
    return ExitCode.Usage;
  }
  if (extra !== undefined) {
    if (!options.quiet) writeUsageError(io, options, 'list', `unexpected argument "${extra}"`);
    return ExitCode.Usage;
  }

  const isHackerNews = deps.hackerNewsAdapter?.recognize({ url }) ?? isHackerNewsUrl(url);
  if (isHackerNews && options.order !== undefined) {
    if (!options.quiet) {
      writeUsageError(io, options, 'list', '--order applies to RSS/Atom feeds, not Hacker News');
    }
    return ExitCode.Usage;
  }

  const isGithub = deps.githubAdapter?.recognize({ url }) ?? isGithubUrl(url);
  if (isGithub && options.order !== undefined) {
    if (!options.quiet) {
      writeUsageError(io, options, 'list', '--order applies to RSS/Atom feeds, not GitHub');
    }
    return ExitCode.Usage;
  }

  const isArxiv = parseArxivCollectionUrl(url) !== undefined;
  const isBiorxiv = isBiorxivCollectionPath(url);
  const isPubmed = parsePubmedSearchUrl(url) !== undefined;
  const paperUsage =
    options.abstractOnly === true
      ? '--abstract-only applies to extract'
      : paperFlagsUsageError(url, options);
  if (paperUsage !== undefined) {
    if (!options.quiet) writeUsageError(io, options, 'list', paperUsage);
    return ExitCode.Usage;
  }

  const spinner = createCommandSpinner(io, options, deps.spinner);

  try {
    const limit = parseListLimit(options.limit);
    let result: CollectionListResult;
    // Recognition is pure, so the network is only built for the adapter that runs.
    if (isArxiv) {
      const arxiv =
        deps.arxivAdapter ??
        createArxivCollectionAdapter({
          fetcher: extractionNetwork(options, deps.network).fetcher,
          networkPolicy: deps.networkPolicy,
          includeReplacements: options.includeReplacements,
        });
      spinner.start('listing arXiv');
      result = await listCollection(arxiv, { url }, { limit, signal: deps.signal });
    } else if (isBiorxiv) {
      const biorxiv =
        deps.biorxivAdapter ??
        createBiorxivCollectionAdapter({
          fetcher: extractionNetwork(options, deps.network).fetcher,
          networkPolicy: deps.networkPolicy,
          includeReplacements: options.includeReplacements,
        });
      spinner.start('listing bioRxiv/medRxiv');
      result = await listCollection(biorxiv, { url }, { limit, signal: deps.signal });
    } else if (isPubmed) {
      const pubmed =
        deps.pubmedAdapter ??
        createPubmedSearchAdapter({
          fetcher: extractionNetwork(options, deps.network).fetcher,
          networkPolicy: deps.networkPolicy,
          ncbi: resolveNcbiSettings(options, deps.network?.env, deps.network?.loadFile),
        });
      spinner.start('searching PubMed');
      result = await listCollection(pubmed, { url }, { limit, signal: deps.signal });
    } else if (isHackerNews) {
      const hackerNews =
        deps.hackerNewsAdapter ??
        createHackerNewsAdapter({
          fetcher: extractionNetwork(options, deps.network).fetcher,
          networkPolicy: deps.networkPolicy,
        });
      spinner.start('listing Hacker News');
      result = await listCollection(hackerNews, { url }, { limit, signal: deps.signal });
    } else if (isGithub) {
      const github =
        deps.githubAdapter ??
        createGithubAdapter({
          fetcher: extractionNetwork(options, deps.network).fetcher,
          networkPolicy: deps.networkPolicy,
        });
      spinner.start('listing GitHub releases');
      result = await listCollection(github, { url }, { limit, signal: deps.signal });
    } else {
      const network = lazyExtractionNetwork(options, deps.network);
      const adapter =
        deps.adapter ?? new RssAdapter({ fetcher: network().fetcher, policy: deps.networkPolicy });
      spinner.start('listing feed');
      const show = await resolveAppleShowCollection(url, {
        fetcher: () => network().fetcher,
        policy: deps.networkPolicy,
        signal: deps.signal,
      });
      const feedUrl = show?.feedUrl ?? (await resolveFeedCollectionUrl(adapter, url, deps.signal));
      result = withCollectionMetadata(
        await listCollection(adapter, feedLocator(feedUrl), {
          limit,
          signal: deps.signal,
          ...(options.order === undefined ? {} : { sort: options.order }),
        }),
        show?.collectionMetadata,
      );
    }
    const envelope = buildEnvelope(result);
    spinner.stop();

    if (options.json) {
      writeResultEnvelope(io, 'list', envelope);
    } else {
      io.stdout.write(formatListSummary(envelope));
    }
    return ExitCode.Success;
  } catch (error) {
    spinner.stop();
    writeCommandError(io, options, 'list', error);
    return exitCodeForError(error);
  }
}
