import type {
  CollectionAdapter,
  CollectionListOptions,
  CollectionListResult,
  ContentCollection,
  ContentItem,
  ContentLocator,
  ExtractionOptions,
  ExtractionWarning,
  HttpFetcher,
  HttpFetchPolicy,
  ItemAdapter,
  NormalizedDocument,
  ResolutionOptions,
} from '@owlieio/core';
import {
  assertBoundedLimit,
  buildProvenance,
  CancelledError,
  ConfigurationError,
  DefaultHttpFetcher,
  ExtractionError,
  extractionFetchedAt,
  isJsonContentType,
} from '@owlieio/core';
import {
  githubReadmeId,
  githubReleaseId,
  githubReleaseUrl,
  githubReleasesUrl,
  githubRepoUrl,
  githubRepositoryId,
  parseGithubUrl,
} from './github-url.js';

/** The official GitHub REST API base URL. */
export const GITHUB_API_BASE_URL = 'https://api.github.com';

/** Pinned GitHub REST API version sent on every request. */
export const GITHUB_API_VERSION = '2022-11-28';

/** The most releases one `list` call may return. */
export const MAX_GITHUB_LIST_LIMIT = 200;

/** Releases requested per API page (GitHub's maximum). */
export const GITHUB_LIST_PER_PAGE = 100;

/** Hard cap on pages scanned for one `list`, so prerelease-heavy repos stay bounded. */
export const MAX_GITHUB_LIST_PAGES = 10;

/** Text written when a published release has no notes. */
export const GITHUB_NO_RELEASE_NOTES = 'No release notes published.';

/** Warning code when a published release has no notes. */
export const GITHUB_NO_RELEASE_NOTES_CODE = 'GITHUB_NO_RELEASE_NOTES';

/** Request headers GitHub recommends for the REST API. */
const GITHUB_API_HEADERS: Readonly<Record<string, string>> = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': GITHUB_API_VERSION,
};

export interface GithubAdapterOptions {
  /** Fetch seam; defaults to the safe core {@link DefaultHttpFetcher}. */
  fetcher?: HttpFetcher;
  /** Fetch policy (proxy-agnostic: timeouts, size, byte budget). */
  policy?: HttpFetchPolicy;
  /** API base URL; defaults to the official GitHub REST API. */
  apiBaseUrl?: string;
  /** Releases requested per page; defaults to {@link GITHUB_LIST_PER_PAGE}. */
  listPageSize?: number;
  /** Hard cap on pages scanned per listing; defaults to {@link MAX_GITHUB_LIST_PAGES}. */
  maxListPages?: number;
}

/** The subset of an official API release this adapter reads. */
interface ReleaseRecord {
  id: number;
  tag: string;
  name: string | null;
  draft: boolean;
  prerelease: boolean;
  publishedAt: string | null;
  body: string | null;
  author: string | null;
}

/** Parses one release entry, rejecting malformed or missing identity. */
function parseRelease(value: unknown): ReleaseRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'number' || !Number.isSafeInteger(record.id) || record.id <= 0) {
    return null;
  }
  if (typeof record.tag_name !== 'string' || record.tag_name.length === 0) return null;
  const author = record.author as { login?: unknown } | null | undefined;
  return {
    id: record.id,
    tag: record.tag_name,
    name: typeof record.name === 'string' ? record.name : null,
    draft: record.draft === true,
    prerelease: record.prerelease === true,
    publishedAt: typeof record.published_at === 'string' ? record.published_at : null,
    body: typeof record.body === 'string' ? record.body : null,
    author: typeof author?.login === 'string' ? author.login : null,
  };
}

function isStableRelease(release: ReleaseRecord): boolean {
  return !release.draft && !release.prerelease;
}

/** The `owner/repo` coordinate stored on collections and items. */
function repositoryName(owner: string, repo: string): string {
  return `${owner}/${repo}`;
}

/** Splits an `owner/repo` coordinate back into its two validated parts. */
function splitRepository(repository: unknown): { owner: string; repo: string } | null {
  if (typeof repository !== 'string') return null;
  const slash = repository.indexOf('/');
  if (slash <= 0 || slash === repository.length - 1) return null;
  const owner = repository.slice(0, slash);
  const repo = repository.slice(slash + 1);
  if (owner.includes('/') || repo.includes('/')) return null;
  return { owner, repo };
}

function publishedAtMs(value: string | null): number {
  if (value === null) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/** Validates a positive-integer adapter option and returns it. */
function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigurationError(`${name} must be a positive integer, received ${value}`);
  }
  return value;
}

/**
 * GitHub adapter over the official REST API (no key for public repositories).
 * Lists recent stable releases of a repository and extracts a repository's
 * README or a single published release's notes as plain Markdown. Recognition
 * is pure; any other GitHub path is left to other adapters.
 */
export class GithubAdapter implements CollectionAdapter, ItemAdapter {
  static readonly id = 'github';
  readonly id = GithubAdapter.id;
  readonly sourceType = 'github' as const;

  private readonly fetcher: HttpFetcher;
  private readonly policy: HttpFetchPolicy | undefined;
  private readonly apiBaseUrl: string;
  private readonly listPageSize: number;
  private readonly maxListPages: number;

  constructor(options: GithubAdapterOptions = {}) {
    this.fetcher = options.fetcher ?? new DefaultHttpFetcher();
    this.policy = options.policy;
    this.apiBaseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '');
    this.listPageSize = positiveInteger(
      options.listPageSize ?? GITHUB_LIST_PER_PAGE,
      'listPageSize',
    );
    this.maxListPages = positiveInteger(
      options.maxListPages ?? MAX_GITHUB_LIST_PAGES,
      'maxListPages',
    );
  }

  recognize(locator: ContentLocator): boolean {
    return parseGithubUrl(locator.url) !== undefined;
  }

  async resolve(locator: ContentLocator): Promise<ContentCollection> {
    const ref = parseGithubUrl(locator.url);
    if (ref === undefined) {
      throw new ConfigurationError(`not a GitHub URL: ${locator.url}`);
    }
    if (ref.kind === 'latest' || ref.kind === 'tag') {
      throw new ConfigurationError(
        `not a GitHub repository URL (a release; use "owlie extract"): ${locator.url}`,
      );
    }
    return {
      id: githubRepositoryId(ref.owner, ref.repo),
      sourceType: 'github',
      canonicalUrl: githubReleasesUrl(ref.owner, ref.repo),
      title: `GitHub releases: ${ref.owner}/${ref.repo}`,
      metadata: {
        repository: repositoryName(ref.owner, ref.repo),
        owner: ref.owner,
        repo: ref.repo,
      },
    };
  }

  async list(
    collection: ContentCollection,
    options: CollectionListOptions,
  ): Promise<CollectionListResult> {
    const limit = assertBoundedLimit(options.limit, { max: MAX_GITHUB_LIST_LIMIT });
    const coordinate = splitRepository(collection.metadata.repository);
    if (coordinate === null) {
      throw new ConfigurationError(`not a GitHub collection: ${collection.id}`);
    }
    const { owner, repo } = coordinate;

    const items: ContentItem[] = [];
    let page = 1;
    let exhausted = false;
    let moreEligible = false;
    let pageBudgetHit = false;

    // GitHub returns releases newest-first by creation date. Walk pages until
    // an eligible release beyond `limit` is found, the listing ends, or the page budget
    // is exhausted, then order the collected set by publication date.
    while (page <= this.maxListPages) {
      const releases = await this.listReleasesPage(owner, repo, page, options.signal);
      for (const release of releases) {
        if (!isStableRelease(release)) continue;
        if (items.length >= limit) {
          moreEligible = true;
          break;
        }
        items.push(this.toReleaseItem(owner, repo, release));
      }
      if (moreEligible) break;
      if (releases.length < this.listPageSize) {
        exhausted = true;
        break;
      }
      page += 1;
    }
    if (page > this.maxListPages && !exhausted) pageBudgetHit = true;

    items.sort((a, b) => {
      const aMs = publishedAtMs(a.publishedAt ?? null);
      const bMs = publishedAtMs(b.publishedAt ?? null);
      if (bMs !== aMs) return bMs - aMs;
      const aId = a.metadata.releaseId as number;
      const bId = b.metadata.releaseId as number;
      return bId - aId;
    });

    return {
      collection: pageBudgetHit
        ? { ...collection, metadata: { ...collection.metadata, scanLimitReached: true } }
        : collection,
      items,
      truncated: moreEligible || pageBudgetHit,
    };
  }

  async resolveItem(locator: ContentLocator, _options?: ResolutionOptions): Promise<ContentItem> {
    const ref = parseGithubUrl(locator.url);
    if (ref === undefined) {
      throw new ConfigurationError(`not a GitHub URL: ${locator.url}`);
    }
    if (ref.kind === 'releases') {
      throw new ConfigurationError(
        `not a GitHub item URL (a release listing; use "owlie list"): ${locator.url}`,
      );
    }
    if (ref.kind === 'repository') {
      return {
        id: githubReadmeId(ref.owner, ref.repo),
        sourceType: 'github',
        canonicalUrl: githubRepoUrl(ref.owner, ref.repo),
        metadata: { repository: repositoryName(ref.owner, ref.repo), kind: 'readme' },
      };
    }
    return {
      id:
        ref.kind === 'latest'
          ? `github:release:latest:${ref.owner}/${ref.repo}`
          : `github:release:tag:${ref.owner}/${ref.repo}:${ref.tag}`,
      sourceType: 'github',
      canonicalUrl:
        ref.kind === 'latest'
          ? `${githubReleasesUrl(ref.owner, ref.repo)}/latest`
          : githubReleaseUrl(ref.owner, ref.repo, ref.tag),
      metadata: {
        repository: repositoryName(ref.owner, ref.repo),
        kind: 'release',
        ...(ref.kind === 'latest' ? { latest: true } : { tag: ref.tag }),
      },
    };
  }

  async extract(item: ContentItem, options: ExtractionOptions = {}): Promise<NormalizedDocument> {
    const target = item.id;
    options.progress?.emit({ type: 'started', target });
    try {
      const coordinate = splitRepository(item.metadata.repository);
      if (coordinate === null) {
        throw new ExtractionError(`GitHub item is missing its repository (${item.id})`);
      }
      const { owner, repo } = coordinate;
      const kind = item.metadata.kind;

      let document: NormalizedDocument;
      if (kind === 'readme') {
        document = await this.extractReadme(owner, repo, options);
      } else if (kind === 'release') {
        document = await this.extractRelease(owner, repo, item, options);
      } else {
        throw new ConfigurationError(`not a GitHub item: ${item.id}`);
      }

      options.progress?.emit({ type: 'completed', target, result: document });
      return document;
    } catch (error) {
      if (error instanceof CancelledError) {
        options.progress?.emit({ type: 'cancelled', target });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        options.progress?.emit({ type: 'failed', target, error: message });
      }
      throw error;
    }
  }

  /** Reads the repository's default-branch README as plain Markdown. */
  private async extractReadme(
    owner: string,
    repo: string,
    options: ExtractionOptions,
  ): Promise<NormalizedDocument> {
    const readme = await this.getReadme(owner, repo, options.signal);
    if (readme === null) {
      throw new ExtractionError(`GitHub README not found or not accessible: ${owner}/${repo}`, {
        details: { httpStatus: 404 },
      });
    }
    const canonicalUrl = githubRepoUrl(owner, repo);
    const sourceId = githubReadmeId(owner, repo);
    return {
      schemaVersion: 2,
      id: sourceId,
      sourceType: 'github',
      canonicalUrl,
      mediaType: 'text',
      title: `${owner}/${repo} README`,
      text: readme.content,
      metadata: {
        repository: repositoryName(owner, repo),
        kind: 'readme',
        readmePath: readme.path,
      },
      provenance: buildProvenance({
        sourceId,
        canonicalUrl,
        adapterId: GithubAdapter.id,
        text: readme.content,
        fetchedAt: extractionFetchedAt(options),
      }),
    };
  }

  /** Reads one published release (`latest` or a named tag) as plain Markdown. */
  private async extractRelease(
    owner: string,
    repo: string,
    item: ContentItem,
    options: ExtractionOptions,
  ): Promise<NormalizedDocument> {
    const isLatest = item.metadata.latest === true;
    const tag = typeof item.metadata.tag === 'string' ? item.metadata.tag : undefined;
    const release = isLatest
      ? await this.getLatestRelease(owner, repo, options.signal)
      : tag !== undefined
        ? await this.getReleaseByTag(owner, repo, tag, options.signal)
        : null;
    if (release === null) {
      throw new ExtractionError(
        isLatest
          ? `no stable release found for ${owner}/${repo}`
          : `no release found for tag "${tag}" in ${owner}/${repo}`,
      );
    }
    if (release.draft) {
      throw new ExtractionError(`release "${release.tag}" in ${owner}/${repo} is not published`);
    }

    const canonicalUrl = githubReleaseUrl(owner, repo, release.tag);
    const sourceId = githubReleaseId(release.id);
    const empty = release.body === null || release.body.trim().length === 0;
    const text = empty ? GITHUB_NO_RELEASE_NOTES : release.body!;
    const warnings: ExtractionWarning[] = empty
      ? [{ code: GITHUB_NO_RELEASE_NOTES_CODE, message: 'the release has no notes' }]
      : [];

    return {
      schemaVersion: 2,
      id: sourceId,
      sourceType: 'github',
      canonicalUrl,
      mediaType: 'text',
      title: release.name !== null && release.name.length > 0 ? release.name : release.tag,
      text,
      ...(release.publishedAt !== null ? { publishedAt: release.publishedAt } : {}),
      ...(release.author !== null ? { author: release.author } : {}),
      metadata: {
        repository: repositoryName(owner, repo),
        kind: 'release',
        releaseId: release.id,
        tag: release.tag,
        prerelease: release.prerelease,
      },
      provenance: buildProvenance({
        sourceId,
        canonicalUrl,
        adapterId: GithubAdapter.id,
        text,
        fetchedAt: extractionFetchedAt(options),
        warnings,
      }),
    };
  }

  private toReleaseItem(owner: string, repo: string, release: ReleaseRecord): ContentItem {
    const item: ContentItem = {
      id: githubReleaseId(release.id),
      sourceType: 'github',
      canonicalUrl: githubReleaseUrl(owner, repo, release.tag),
      title: release.name !== null && release.name.length > 0 ? release.name : release.tag,
      metadata: {
        repository: repositoryName(owner, repo),
        kind: 'release',
        releaseId: release.id,
        tag: release.tag,
        prerelease: release.prerelease,
      },
    };
    if (release.publishedAt !== null) item.publishedAt = release.publishedAt;
    if (release.author !== null) item.author = release.author;
    return item;
  }

  private async listReleasesPage(
    owner: string,
    repo: string,
    page: number,
    signal: AbortSignal | undefined,
  ): Promise<ReleaseRecord[]> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/releases?per_page=${this.listPageSize}&page=${page}`;
    let body: unknown;
    try {
      body = await this.fetchJson(url, signal);
    } catch (error) {
      if (error instanceof ExtractionError && error.details?.httpStatus === 404) {
        throw new ExtractionError(
          `GitHub repository not found or not accessible: ${owner}/${repo}`,
          { cause: error, details: { httpStatus: 404 } },
        );
      }
      throw error;
    }
    if (!Array.isArray(body)) {
      throw new ExtractionError('GitHub API returned an unexpected releases response');
    }
    const releases: ReleaseRecord[] = [];
    for (const entry of body) {
      const release = parseRelease(entry);
      if (release === null) {
        throw new ExtractionError('GitHub API returned a malformed release in its listing');
      }
      releases.push(release);
    }
    return releases;
  }

  private async getLatestRelease(
    owner: string,
    repo: string,
    signal: AbortSignal | undefined,
  ): Promise<ReleaseRecord | null> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/releases/latest`;
    const body = await this.fetchJsonOrNull(url, signal);
    return body === null ? null : requireRelease(body);
  }

  private async getReleaseByTag(
    owner: string,
    repo: string,
    tag: string,
    signal: AbortSignal | undefined,
  ): Promise<ReleaseRecord | null> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/releases/tags/${encodeURIComponent(tag)}`;
    const body = await this.fetchJsonOrNull(url, signal);
    return body === null ? null : requireRelease(body);
  }

  private async getReadme(
    owner: string,
    repo: string,
    signal: AbortSignal | undefined,
  ): Promise<{ content: string; path: string } | null> {
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}/readme`;
    const body = await this.fetchJsonOrNull(url, signal);
    if (body === null) return null;
    if (typeof body !== 'object' || body === null) {
      throw new ExtractionError('GitHub API returned an unexpected README response');
    }
    const record = body as Record<string, unknown>;
    if (record.encoding === 'none') {
      throw new ExtractionError('GitHub README is too large to read inline');
    }
    if (record.encoding !== 'base64') {
      throw new ExtractionError(
        `GitHub API returned an unsupported README encoding: ${String(record.encoding)}`,
      );
    }
    if (typeof record.content !== 'string') {
      throw new ExtractionError('GitHub API returned a README without content');
    }
    return {
      content: Buffer.from(record.content, 'base64').toString('utf8'),
      path: typeof record.path === 'string' ? record.path : 'README',
    };
  }

  private async fetchJson(url: string, signal: AbortSignal | undefined): Promise<unknown> {
    if (signal?.aborted) throw new CancelledError('extraction cancelled');
    const response = await this.fetcher.fetch(url, {
      signal,
      policy: this.policy,
      headers: GITHUB_API_HEADERS,
    });
    if (!isJsonContentType(response.contentType)) {
      throw new ExtractionError(
        `GitHub API returned ${response.contentType ?? 'no content type'}, expected JSON`,
      );
    }
    try {
      return JSON.parse(response.text) as unknown;
    } catch (error) {
      throw new ExtractionError('GitHub API returned invalid JSON', { cause: error });
    }
  }

  /** Like {@link fetchJson}, but `null` for a 404 (missing repo, release, or tag). */
  private async fetchJsonOrNull(url: string, signal: AbortSignal | undefined): Promise<unknown> {
    try {
      return await this.fetchJson(url, signal);
    } catch (error) {
      if (error instanceof ExtractionError && error.details?.httpStatus === 404) return null;
      throw error;
    }
  }
}

/** Validates a single-release payload and returns its parsed record. */
function requireRelease(body: unknown): ReleaseRecord {
  const release = parseRelease(body);
  if (release === null) {
    throw new ExtractionError('GitHub API returned an unexpected release response');
  }
  return release;
}
