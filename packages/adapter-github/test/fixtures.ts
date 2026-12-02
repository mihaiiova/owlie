import type { HttpFetcher } from '@owlieio/core';
import { ExtractionError } from '@owlieio/core';

export const API = 'https://api.github.com';

export interface FakeRelease {
  id: number;
  tag_name: string;
  name?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  body?: string | null;
  author?: { login?: string } | null;
}

function release(value: {
  id: number;
  tag: string;
  publishedAt: string;
  body?: string;
  name?: string | null;
}): FakeRelease {
  return {
    id: value.id,
    tag_name: value.tag,
    name: value.name === undefined ? null : value.name,
    draft: false,
    prerelease: false,
    published_at: value.publishedAt,
    body: value.body === undefined ? 'release notes' : value.body,
    author: { login: 'dev' },
  };
}

/**
 * Fixture releases in GitHub's `created_at` order (highest id first), with a
 * prerelease, a draft, a slash-containing tag, and one release with empty
 * notes. Note `release/v1.4` (id 4) is published later than `v1.5.0` (id 6),
 * so publication-date ordering differs from creation-date ordering.
 */
export const RELEASES: FakeRelease[] = [
  release({ id: 8, tag: 'v2.0.0', publishedAt: '2026-11-01T00:00:00Z', body: '# Two' }),
  {
    id: 7,
    tag_name: 'v2.0.0-rc.1',
    name: 'RC',
    draft: false,
    prerelease: true,
    published_at: '2026-10-30T00:00:00Z',
    body: 'rc notes',
    author: { login: 'dev' },
  },
  release({ id: 6, tag: 'v1.5.0', publishedAt: '2026-10-20T00:00:00Z' }),
  {
    id: 5,
    tag_name: 'draft',
    name: null,
    draft: true,
    prerelease: false,
    published_at: null,
    body: 'secret',
    author: { login: 'dev' },
  },
  release({
    id: 4,
    tag: 'release/v1.4',
    publishedAt: '2026-10-25T00:00:00Z',
    body: 'Slash tag notes',
  }),
  release({ id: 3, tag: 'v1.3.0', publishedAt: '2026-10-01T00:00:00Z', body: '' }),
  release({ id: 2, tag: 'v1.2.0', publishedAt: '2026-09-20T00:00:00Z' }),
  release({ id: 1, tag: 'v1.1.0', publishedAt: '2026-09-10T00:00:00Z' }),
];

export const README_TEXT = '# Example\n\nA repository.\n';
export const README = {
  name: 'README.md',
  path: 'README.md',
  encoding: 'base64',
  content: Buffer.from(README_TEXT, 'utf8').toString('base64'),
};

export interface FakeApiOptions {
  /** Releases served by the list/latest/tag endpoints. */
  releases?: FakeRelease[];
  /** README payload (or `null` for a missing repo). */
  readme?: unknown | null;
  /** Page size for list pagination (GitHub's real maximum is 100). */
  pageSize?: number;
  /** Exact-URL overrides for negative cases (status or response). */
  overrides?: Record<string, { status: number } | { contentType: string | null; text: string }>;
}

function notFound(url: string): ExtractionError {
  return new ExtractionError(`HTTP 404 Not Found for ${url}`, {
    details: { httpStatus: 404 },
  });
}

/** A fake fetcher serving the fixtures as the GitHub REST API would, recording calls. */
export function fakeApi(options: FakeApiOptions = {}) {
  const releases = options.releases ?? RELEASES;
  const readme = options.readme === undefined ? README : options.readme;
  const pageSize = options.pageSize ?? 100;
  const calls: string[] = [];

  const fetcher: HttpFetcher = {
    async fetch(url) {
      calls.push(url);
      const override = options.overrides?.[url];
      if (override) {
        if ('status' in override) {
          throw new ExtractionError(`HTTP ${override.status} for ${url}`, {
            details: { httpStatus: override.status },
          });
        }
        return { url, ...override };
      }

      const parsed = new URL(url);
      const path = parsed.pathname;

      const listMatch = /^\/repos\/[^/]+\/[^/]+\/releases$/.exec(path);
      if (listMatch && parsed.searchParams.get('per_page') !== null) {
        const page = Number(parsed.searchParams.get('page') ?? '1');
        const start = (page - 1) * pageSize;
        const slice = releases.slice(start, start + pageSize);
        return {
          url,
          contentType: 'application/json; charset=utf-8',
          text: JSON.stringify(slice),
        };
      }

      const latestMatch = /^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.exec(path);
      if (latestMatch) {
        const latest = releases.find((entry) => entry.draft !== true && entry.prerelease !== true);
        if (!latest) throw notFound(url);
        return {
          url,
          contentType: 'application/json; charset=utf-8',
          text: JSON.stringify(latest),
        };
      }

      const tagMatch = /^\/repos\/[^/]+\/[^/]+\/releases\/tags\/(.+)$/.exec(path);
      if (tagMatch) {
        let tag: string;
        try {
          tag = decodeURIComponent(tagMatch[1]!);
        } catch {
          throw notFound(url);
        }
        const entry = releases.find((r) => r.tag_name === tag && r.draft !== true);
        if (!entry) throw notFound(url);
        return {
          url,
          contentType: 'application/json; charset=utf-8',
          text: JSON.stringify(entry),
        };
      }

      const readmeMatch = /^\/repos\/[^/]+\/[^/]+\/readme$/.exec(path);
      if (readmeMatch) {
        if (readme === null) throw notFound(url);
        return {
          url,
          contentType: 'application/json; charset=utf-8',
          text: JSON.stringify(readme),
        };
      }

      throw new ExtractionError(`unexpected fetch: ${url}`);
    },
  };

  return { fetcher, calls };
}
