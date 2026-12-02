import type {
  CollectionAdapter,
  CollectionListResult,
  ContentCollection,
  ContentItem,
  ContentLocator,
  HttpFetcher,
  HttpFetchPolicy,
  HttpTextResponse,
  ItemAdapter,
  NormalizedDocument,
  ProgressSink,
} from '@owlieio/core';
import { parseAppleShowUrl, resolveAppleShowFeed } from '@owlieio/adapter-podcast';
import {
  assertNoUrlCredentials,
  ConfigurationError,
  OwlieError,
  type ErrorDetails,
} from '@owlieio/core';
import { redactDetails } from './protocol.js';
import { extractWithFallback } from './dispatch.js';

/**
 * Item metadata keys safe to expose in listings and batch records: identity
 * and typed media facts only, never feed-provided HTML or internal fields.
 */
export const LISTED_ITEM_METADATA_KEYS: readonly string[] = [
  'entryId',
  'entryIdSource',
  'enclosures',
  'media',
  'enclosureUrl',
  'duration',
  'categories',
  // Podcasting 2.0 `podcast:transcript` links: [{ url, type?, language?, rel? }].
  'transcripts',
  // Hacker News: item id, post kind, point-in-time score and comment count, linked URL.
  'hnId',
  'kind',
  'score',
  'commentCount',
  'linkUrl',
  // GitHub: repository coordinate, release id, version tag, and prerelease flag.
  'repository',
  'releaseId',
  'tag',
  'prerelease',
  // arXiv: paper id and version, announcement type, authors, categories, license, DOI.
  'arxivId',
  'version',
  'announceType',
  'authors',
  'primaryCategory',
  'license',
  'doi',
  // bioRxiv/medRxiv: server, subject, article type, journal DOI (authors, version, license, doi above).
  'server',
  'category',
  'articleType',
  'published',
  // PubMed: PMID, PMCID, journal, publication types (authors, doi above).
  'pmid',
  'pmcid',
  'journal',
  'publicationTypes',
];

/** The allowlisted, HTML-free metadata of a listed item. */
export function listedItemMetadata(item: ContentItem): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const key of LISTED_ITEM_METADATA_KEYS) {
    if (item.metadata[key] !== undefined) metadata[key] = item.metadata[key];
  }
  return metadata;
}

/** A successfully extracted linked item, keyed by its URL and title. */
export interface LinkedItemResult {
  url: string;
  title?: string;
  document: NormalizedDocument;
}

/**
 * Dispatches one linked URL through the universal specialized-then-article
 * rule and extracts it into a {@link NormalizedDocument}. Throws on an
 * unrecognized URL or an extraction failure; cancellation propagates.
 */
export async function extractLinkedItem(opts: {
  url: string;
  title?: string;
  /** The listed feed entry; its metadata is carried as `metadata.feedEntry`. */
  entry?: ContentItem;
  itemAdapters: readonly ItemAdapter[];
  signal?: AbortSignal;
  progress?: ProgressSink;
  clock?: () => Date;
}): Promise<LinkedItemResult> {
  assertNoUrlCredentials(opts.url);
  const { document } = await extractWithFallback(
    opts.itemAdapters,
    { url: opts.url },
    {
      signal: opts.signal,
      progress: opts.progress,
      clock: opts.clock,
    },
  );
  const withEntry: NormalizedDocument =
    opts.entry === undefined
      ? document
      : {
          ...document,
          metadata: {
            ...document.metadata,
            feedEntry: {
              ...listedItemMetadata(opts.entry),
              ...(opts.entry.publishedAt !== undefined
                ? { publishedAt: opts.entry.publishedAt }
                : {}),
            },
          },
        };
  return {
    url: opts.url,
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    document: withEntry,
  };
}

/** A `{ url, title }` reference; title is omitted when absent. */
export function itemRef(url: string, title: string | undefined): { url: string; title?: string } {
  assertNoUrlCredentials(url);
  return title === undefined ? { url } : { url, title };
}

/** A structured batch error with a stable code, message, and stage. */
export function toBatchError<S extends 'extraction' | 'processing'>(
  error: unknown,
  stage: S,
): { code: string; message: string; stage: S; details?: ErrorDetails } {
  const code =
    error instanceof OwlieError
      ? error.code
      : stage === 'extraction'
        ? 'EXTRACTION_ERROR'
        : 'PROCESSING_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof OwlieError ? error.details : undefined;
  return { code, message, stage, ...(details ? { details: redactDetails(details) } : {}) };
}

/**
 * The locator for a URL already known to be a feed (recognized, discovered, or
 * served as one). The `feed` hint lets the feed adapter accept it whatever its
 * URL shape, instead of re-recognizing it by path suffix.
 */
export function feedLocator(url: string): ContentLocator {
  return { url, hint: 'feed' };
}

/** A collection adapter that may also discover feeds from supplied pages. */
export interface FeedDiscoveryCapable extends CollectionAdapter {
  discover(
    locator: ContentLocator,
    options?: { signal?: AbortSignal },
  ): Promise<ContentCollection[]>;
}

/** Whether an adapter can discover a feed from a supplied page. */
export function canDiscoverFeed(adapter: CollectionAdapter): adapter is FeedDiscoveryCapable {
  return typeof (adapter as Partial<FeedDiscoveryCapable>).discover === 'function';
}

/** A discovery-capable adapter that can also read an already fetched page. */
export interface ResponseFeedDiscoveryCapable extends FeedDiscoveryCapable {
  discoverFromResponse(
    response: HttpTextResponse,
    options?: { signal?: AbortSignal },
  ): Promise<ContentCollection[]>;
}

/**
 * Discovers the top-ranked feed URL from an already fetched page, without
 * fetching it again when the adapter supports that; otherwise it falls back to
 * page-URL discovery. `undefined` when no feed is discoverable.
 */
export async function discoverFeedUrlFromResponse(
  adapter: CollectionAdapter,
  response: HttpTextResponse,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (
    typeof (adapter as Partial<ResponseFeedDiscoveryCapable>).discoverFromResponse === 'function'
  ) {
    const discovered = await (adapter as ResponseFeedDiscoveryCapable).discoverFromResponse(
      response,
      { signal },
    );
    return discovered[0]?.canonicalUrl;
  }
  if (!canDiscoverFeed(adapter)) return undefined;
  return discoverFeedUrl(adapter, response.url, signal);
}

/** Discovers the top-ranked feed URL, or `undefined` when none is discoverable. */
export async function discoverFeedUrl(
  adapter: FeedDiscoveryCapable,
  url: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const discovered = await adapter.discover({ url }, { signal });
  return discovered[0]?.canonicalUrl;
}

/**
 * Resolves the feed URL a collection-capable command should list: a direct
 * recognized feed URL is used unchanged; otherwise discovery is attempted.
 * Throws a clear {@link ConfigurationError} when no feed is discoverable.
 */
export async function resolveFeedCollectionUrl(
  adapter: CollectionAdapter,
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  if (adapter.recognize({ url })) return url;
  if (!canDiscoverFeed(adapter)) {
    throw new ConfigurationError(`no RSS/Atom feed discoverable from ${url}`);
  }
  const discovered = await discoverFeedUrl(adapter, url, signal);
  if (discovered === undefined) {
    throw new ConfigurationError(`no RSS/Atom feed discoverable from ${url}`);
  }
  return discovered;
}

/** A feed resolved from a non-feed URL, with collection metadata to keep. */
export interface ResolvedShowFeed {
  feedUrl: string;
  /** Merged into the listed collection's metadata (e.g. `apple`). */
  collectionMetadata: Record<string, unknown>;
}

/**
 * Resolves an Apple Podcasts show URL to the show's RSS feed through Apple's
 * lookup, keeping the Apple link as `metadata.apple`. `undefined` for any
 * other URL; the fetcher is only requested for a show URL.
 */
export async function resolveAppleShowCollection(
  url: string,
  options: { fetcher: () => HttpFetcher; policy?: HttpFetchPolicy; signal?: AbortSignal },
): Promise<ResolvedShowFeed | undefined> {
  const reference = parseAppleShowUrl(url);
  if (reference === undefined) return undefined;
  const show = await resolveAppleShowFeed(reference, {
    fetcher: options.fetcher(),
    policy: options.policy,
    signal: options.signal,
  });
  return {
    feedUrl: show.feedUrl,
    collectionMetadata: { apple: { podcastId: show.podcastId, showUrl: show.showUrl } },
  };
}

/** The list result with extra collection metadata merged in. */
export function withCollectionMetadata(
  result: CollectionListResult,
  metadata: Record<string, unknown> | undefined,
): CollectionListResult {
  if (metadata === undefined) return result;
  return {
    ...result,
    collection: { ...result.collection, metadata: { ...result.collection.metadata, ...metadata } },
  };
}
