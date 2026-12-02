import type {
  ContentProcessor,
  HttpFetcher,
  HttpFetchPolicy,
  ItemAdapter,
  ProviderCatalog,
} from '@owlieio/core';
import { ConfigurationError, DefaultHttpFetcher } from '@owlieio/core';
import { ArticleAdapter } from '@owlieio/adapter-article';
import { ArxivCollectionAdapter, ArxivPaperAdapter } from '@owlieio/adapter-arxiv';
import { BiorxivCollectionAdapter, BiorxivPaperAdapter } from '@owlieio/adapter-biorxiv';
import { PubmedArticleAdapter, PubmedSearchAdapter } from '@owlieio/adapter-pubmed';
import { HackerNewsAdapter } from '@owlieio/adapter-hackernews';
import type { HackerNewsCommentBounds } from '@owlieio/adapter-hackernews';
import { GithubAdapter } from '@owlieio/adapter-github';
import { PodcastAdapter } from '@owlieio/adapter-podcast';
import { WhisperLocalTranscriber } from '@owlieio/provider-whisper';
import { RssAdapter } from '@owlieio/adapter-rss';
import { YouTubeAdapter } from '@owlieio/adapter-youtube';
import { DeepSeekProcessor, DeepSeekCatalog, DEEPSEEK_BASE_URL } from '@owlieio/provider-deepseek';
import { OpenAIProcessor, OpenAICatalog, OPENAI_BASE_URL } from '@owlieio/provider-openai';
import type { NcbiSettings } from './ncbi.js';
import type { YouTubeNetwork } from './proxy.js';
import { createPodcastResolvers } from './resolvers.js';

/**
 * The functional adapters bundled into `owlie`: the YouTube video item
 * adapter, the direct-media podcast item adapter, the static article item
 * adapter (universal `extract` dispatch), the RSS/Atom collection adapter
 * (bounded `list` and feed extraction), the Hacker News list and item
 * adapter, the GitHub repository/release adapter, the arXiv paper and
 * collection adapter (ADR 0040), and the
 * bioRxiv/medRxiv preprint and collection adapter (ADR 0041), and the PubMed
 * article and search adapter (ADR 0042). Reddit
 * remains a deferred scaffold and is deliberately not registered.
 */
export const ADAPTER_IDS: readonly string[] = [
  YouTubeAdapter.id,
  PodcastAdapter.id,
  RssAdapter.id,
  ArticleAdapter.id,
  HackerNewsAdapter.id,
  GithubAdapter.id,
  ArxivPaperAdapter.id,
  BiorxivPaperAdapter.id,
  PubmedArticleAdapter.id,
];

/** The arXiv collection adapter (categories and API queries) on the invocation's network. */
export function createArxivCollectionAdapter(
  options: {
    fetcher?: HttpFetcher;
    networkPolicy?: HttpFetchPolicy;
    includeReplacements?: boolean;
  } = {},
): ArxivCollectionAdapter {
  return new ArxivCollectionAdapter({
    fetcher: options.fetcher ?? new DefaultHttpFetcher(),
    policy: options.networkPolicy,
    includeReplacements: options.includeReplacements,
  });
}

/** The bioRxiv/medRxiv collection adapter (subjects and whole servers) on the invocation's network. */
export function createBiorxivCollectionAdapter(
  options: {
    fetcher?: HttpFetcher;
    networkPolicy?: HttpFetchPolicy;
    includeReplacements?: boolean;
  } = {},
): BiorxivCollectionAdapter {
  return new BiorxivCollectionAdapter({
    fetcher: options.fetcher ?? new DefaultHttpFetcher(),
    policy: options.networkPolicy,
    includeReplacements: options.includeReplacements,
  });
}

/** The PubMed search adapter on the invocation's network, identified to NCBI. */
export function createPubmedSearchAdapter(
  options: {
    fetcher?: HttpFetcher;
    networkPolicy?: HttpFetchPolicy;
    ncbi?: NcbiSettings;
  } = {},
): PubmedSearchAdapter {
  return new PubmedSearchAdapter({
    fetcher: options.fetcher ?? new DefaultHttpFetcher(),
    policy: options.networkPolicy,
    contactEmail: options.ncbi?.contactEmail,
    apiKey: options.ncbi?.apiKey,
  });
}

/**
 * The Hacker News adapter on the invocation's extraction network, with the
 * caller's comment bounds (validated against their maximums).
 */
export function createHackerNewsAdapter(
  options: {
    fetcher?: HttpFetcher;
    networkPolicy?: HttpFetchPolicy;
    comments?: Partial<HackerNewsCommentBounds>;
  } = {},
): HackerNewsAdapter {
  return new HackerNewsAdapter({
    fetcher: options.fetcher ?? new DefaultHttpFetcher(),
    policy: options.networkPolicy,
    comments: options.comments,
  });
}

/**
 * The GitHub adapter on the invocation's extraction network: public
 * repositories (release listing), the default-branch README, and published
 * release notes.
 */
export function createGithubAdapter(
  options: {
    fetcher?: HttpFetcher;
    networkPolicy?: HttpFetchPolicy;
  } = {},
): GithubAdapter {
  return new GithubAdapter({
    fetcher: options.fetcher ?? new DefaultHttpFetcher(),
    policy: options.networkPolicy,
  });
}

/**
 * The default ordered item adapters for universal `extract` dispatch: the
 * specialized YouTube, Hacker News, arXiv, bioRxiv/medRxiv and PubMed adapters first, then podcast media and declarative
 * episode pages, then the article fallback for any remaining safe HTTP(S)
 * URL. The arXiv and bioRxiv/medRxiv adapters read a paper's HTML and PDF through the same
 * article adapter (adapters do not depend on each other). The CLI passes explicit language/transcription configuration and the
 * invocation's extraction network: one shared fetcher (proxied when a proxy is
 * configured) for every page, feed, lookup, and media download, plus how the
 * YouTube transcript client reaches YouTube.
 */
export function defaultItemAdapters(
  options: {
    languages?: string[];
    fetcher?: HttpFetcher;
    youtube?: YouTubeNetwork;
    cacheDir?: string;
    whisperModel?: string;
    mediaMaxBytes?: number;
    networkPolicy?: HttpFetchPolicy;
    hackerNewsComments?: Partial<HackerNewsCommentBounds>;
    /** arXiv, bioRxiv/medRxiv and PubMed papers: metadata and abstract only (`--abstract-only`). */
    abstractOnly?: boolean;
    /** How PubMed requests identify themselves to NCBI. */
    ncbi?: NcbiSettings;
  } = {},
): ItemAdapter[] {
  const fetcher = options.fetcher ?? new DefaultHttpFetcher();
  const article = new ArticleAdapter({ fetcher, policy: options.networkPolicy });
  return [
    new YouTubeAdapter({
      languages: options.languages,
      proxy: options.youtube?.proxy,
      fetchFn: options.youtube?.fetchFn,
    }),
    createHackerNewsAdapter({
      fetcher,
      networkPolicy: options.networkPolicy,
      comments: options.hackerNewsComments,
    }),
    new GithubAdapter({
      fetcher,
      policy: options.networkPolicy,
    }),
    new ArxivPaperAdapter({
      fetcher,
      policy: options.networkPolicy,
      article,
      abstractOnly: options.abstractOnly,
    }),
    new BiorxivPaperAdapter({
      fetcher,
      policy: options.networkPolicy,
      article,
      abstractOnly: options.abstractOnly,
    }),
    new PubmedArticleAdapter({
      fetcher,
      policy: options.networkPolicy,
      contactEmail: options.ncbi?.contactEmail,
      apiKey: options.ncbi?.apiKey,
      abstractOnly: options.abstractOnly,
    }),
    new PodcastAdapter({
      fetcher,
      transcriber: new WhisperLocalTranscriber({ model: options.whisperModel }),
      cacheDir: options.cacheDir ?? '.owlie-cache',
      mediaFetchPolicy: {
        ...(options.networkPolicy ?? {}),
        ...(options.mediaMaxBytes === undefined ? {} : { maxResponseBytes: options.mediaMaxBytes }),
      },
      resolvers: createPodcastResolvers(fetcher, options.networkPolicy),
    }),
    article,
  ];
}

/** Explicit configuration passed to a processor (loaded only by the CLI). */
export interface ProcessorConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
}

interface ProcessorRegistration {
  id: string;
  /** Default base URL for authenticated live model discovery (`GET /models`). */
  baseUrl: string;
  /** Provider-neutral live model catalog for `owlie models` discovery. */
  catalog: ProviderCatalog;
  createProcessor(config: ProcessorConfig & { model: string }): ContentProcessor;
}

/**
 * Public description of a functional provider (used by `owlie setup`). The
 * model list is discovered live from the provider's authenticated `/models`
 * endpoint during setup, so it is not part of the static registration.
 */
export interface ProviderInfo {
  id: string;
  baseUrl: string;
}

/**
 * Provider → processor registry. Selection is explicit: the CLI resolves a
 * model reference (`provider/model-id` compound, or a plain model id with a
 * separately resolved provider) and then resolves a model within that
 * provider. A compound model reference implies its provider.
 */
const PROCESSOR_REGISTRY: readonly ProcessorRegistration[] = [
  {
    id: DeepSeekProcessor.id,
    baseUrl: DEEPSEEK_BASE_URL,
    catalog: new DeepSeekCatalog(),
    createProcessor: (config) => new DeepSeekProcessor(config),
  },
  {
    id: OpenAIProcessor.id,
    baseUrl: OPENAI_BASE_URL,
    catalog: new OpenAICatalog(),
    createProcessor: (config) => new OpenAIProcessor(config),
  },
];

/** Provider ids that are actually functional (used by `doctor`). */
export const PROVIDER_IDS: readonly string[] = PROCESSOR_REGISTRY.map((provider) => provider.id);

/** Lists the functional providers and their default model-discovery base URL. */
export function listProviders(): ProviderInfo[] {
  return PROCESSOR_REGISTRY.map((provider) => ({ id: provider.id, baseUrl: provider.baseUrl }));
}

/** Throws {@link ConfigurationError} when the provider id is not registered. */
export function assertKnownProvider(provider: string): void {
  if (!PROCESSOR_REGISTRY.some((entry) => entry.id === provider)) {
    throw new ConfigurationError(
      `unknown provider "${provider}" (known providers: ${PROVIDER_IDS.join(', ')})`,
    );
  }
}

/**
 * Resolves the processor for an explicitly selected provider and model.
 * Throws {@link ConfigurationError} when the provider is absent/unknown or the
 * model is absent. Unknown model ids are passed through to the provider (the
 * live model list is dynamic), which validates them at call time.
 */
export function resolveProcessor(
  provider: string | undefined,
  model: string | undefined,
  config: ProcessorConfig,
): ContentProcessor {
  if (provider === undefined || provider.trim() === '') {
    throw new ConfigurationError(
      'no provider selected: pass --provider <provider> or set OWLIE_PROVIDER',
    );
  }
  assertKnownProvider(provider);
  if (model === undefined || model.trim() === '') {
    throw new ConfigurationError(
      `no model selected for provider "${provider}": pass --model <model>`,
    );
  }
  const registration = PROCESSOR_REGISTRY.find((entry) => entry.id === provider);
  return registration!.createProcessor({ ...config, model });
}

/** A parsed `--model` reference: either compound (`provider/model-id`) or plain (`model-id`). */
export interface ModelReference {
  provider?: string;
  model: string;
}

/**
 * Parses a `--model` value into a {@link ModelReference}. `provider/model-id`
 * yields both parts; a value with no slash yields a plain model id with no
 * implied provider. Pure and total: malformed compound forms (a missing
 * provider or model part) fall back to a plain reference and are rejected
 * downstream by the provider-selection logic.
 */
export function resolveModelReference(model: string): ModelReference {
  const value = model.trim();
  const slash = value.indexOf('/');
  if (slash > 0) {
    const provider = value.slice(0, slash).trim();
    const id = value.slice(slash + 1).trim();
    if (provider && id) return { provider, model: id };
  }
  return { model: value };
}

/** Resolves a registered provider's live model catalog. */
export function getProviderCatalog(provider: string): ProviderCatalog {
  assertKnownProvider(provider);
  return PROCESSOR_REGISTRY.find((entry) => entry.id === provider)!.catalog;
}
