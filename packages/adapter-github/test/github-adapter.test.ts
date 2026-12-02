import { describe, expect, it } from 'vitest';
import { ExtractionError } from '@owlieio/core';
import { FIXTURE_FETCHED_AT } from '@owlieio/testing';
import { collectionAdapterContract, itemAdapterContract } from '@owlieio/testing/contract-tests';
import {
  GITHUB_NO_RELEASE_NOTES,
  GITHUB_NO_RELEASE_NOTES_CODE,
  MAX_GITHUB_LIST_LIMIT,
  MAX_GITHUB_LIST_PAGES,
  GithubAdapter,
} from '../src/index.js';
import { API, README_TEXT, RELEASES, fakeApi } from './fixtures.js';

const REPO = 'https://github.com/acme/tools';

function adapter(options: ConstructorParameters<typeof GithubAdapter>[0] = {}) {
  const api = fakeApi();
  return { adapter: new GithubAdapter({ fetcher: api.fetcher, ...options }), calls: api.calls };
}

collectionAdapterContract('GithubAdapter', () => adapter().adapter, { url: REPO });
itemAdapterContract('GithubAdapter', () => adapter().adapter, { url: REPO });

describe('GithubAdapter.resolve', () => {
  it('resolves a repository as a canonical releases collection', async () => {
    const { adapter: github } = adapter();
    await expect(github.resolve({ url: REPO })).resolves.toEqual({
      id: 'github:repository:acme/tools',
      sourceType: 'github',
      canonicalUrl: 'https://github.com/acme/tools/releases',
      title: 'GitHub releases: acme/tools',
      metadata: { repository: 'acme/tools', owner: 'acme', repo: 'tools' },
    });
    await expect(github.resolve({ url: `${REPO}/releases` })).resolves.toMatchObject({
      id: 'github:repository:acme/tools',
    });
  });

  it('rejects a release URL as a collection', async () => {
    await expect(adapter().adapter.resolve({ url: `${REPO}/releases/latest` })).rejects.toThrow(
      /use "owlie extract"/,
    );
    await expect(adapter().adapter.resolve({ url: `${REPO}/releases/tag/v1.0.0` })).rejects.toThrow(
      /use "owlie extract"/,
    );
  });
});

describe('GithubAdapter.list', () => {
  it('lists stable releases in publication order, skipping drafts and prereleases', async () => {
    const { adapter: github } = adapter();
    const collection = await github.resolve({ url: REPO });
    const result = await github.list(collection, { limit: 10 });
    expect(result.truncated).toBe(false);
    expect(result.items.map((item) => item.metadata.tag)).toEqual([
      'v2.0.0',
      'release/v1.4',
      'v1.5.0',
      'v1.3.0',
      'v1.2.0',
      'v1.1.0',
    ]);
    expect(result.items[0]).toEqual({
      id: 'github:release:8',
      sourceType: 'github',
      canonicalUrl: 'https://github.com/acme/tools/releases/tag/v2.0.0',
      title: 'v2.0.0',
      publishedAt: '2026-11-01T00:00:00Z',
      author: 'dev',
      metadata: {
        repository: 'acme/tools',
        kind: 'release',
        releaseId: 8,
        tag: 'v2.0.0',
        prerelease: false,
      },
    });
    expect(result.items[1]).toMatchObject({
      canonicalUrl: 'https://github.com/acme/tools/releases/tag/release%2Fv1.4',
      metadata: { releaseId: 4, tag: 'release/v1.4' },
    });
  });

  it('stops at the limit and reports truncation when more eligible releases exist', async () => {
    const { adapter: github } = adapter();
    const collection = await github.resolve({ url: REPO });
    const result = await github.list(collection, { limit: 3 });
    expect(result.items.map((item) => item.metadata.tag)).toEqual([
      'v2.0.0',
      'release/v1.4',
      'v1.5.0',
    ]);
    expect(result.truncated).toBe(true);
  });

  it('pages through small API pages', async () => {
    const api = fakeApi({ pageSize: 2 });
    const github = new GithubAdapter({ fetcher: api.fetcher, listPageSize: 2 });
    const collection = await github.resolve({ url: REPO });
    const result = await github.list(collection, { limit: 5 });
    expect(result.items.map((item) => item.metadata.tag)).toEqual([
      'v2.0.0',
      'release/v1.4',
      'v1.5.0',
      'v1.3.0',
      'v1.2.0',
    ]);
    expect(result.truncated).toBe(true);
  });

  it('reports a later page when the limit is reached exactly at a page boundary', async () => {
    const api = fakeApi({ pageSize: 1 });
    const github = new GithubAdapter({ fetcher: api.fetcher, listPageSize: 1 });
    const collection = await github.resolve({ url: REPO });
    const result = await github.list(collection, { limit: 1 });
    expect(result.items).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it('reports an empty listing for a repo with no stable releases', async () => {
    const api = fakeApi({ releases: [RELEASES[1]!] }); // one prerelease
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const collection = await github.resolve({ url: REPO });
    const result = await github.list(collection, { limit: 10 });
    expect(result.items).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it('bounds a prerelease-heavy listing and reports the scan limit', async () => {
    const prereleases = Array.from({ length: 2_000 }, (_, index) => ({
      id: 1000 + index,
      tag_name: `rc-${index}`,
      draft: false,
      prerelease: true,
      published_at: '2026-01-01T00:00:00Z',
      body: 'rc',
      author: { login: 'dev' },
    }));
    const api = fakeApi({ releases: prereleases, pageSize: 100 });
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const collection = await github.resolve({ url: REPO });
    const result = await github.list(collection, { limit: 5 });
    expect(result.items).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.collection.metadata.scanLimitReached).toBe(true);
    expect(api.calls.filter((url) => url.includes('/releases?')).length).toBe(
      MAX_GITHUB_LIST_PAGES,
    );
  });

  it('rejects unbounded and oversized limits', async () => {
    const { adapter: github } = adapter();
    const collection = await github.resolve({ url: REPO });
    await expect(github.list(collection, { limit: 0 })).rejects.toThrow();
    await expect(github.list(collection, { limit: MAX_GITHUB_LIST_LIMIT + 1 })).rejects.toThrow(
      /exceeds the maximum/,
    );
  });

  it('maps a missing repository to a clear error without inferring why', async () => {
    const api = fakeApi({
      overrides: {
        [`${API}/repos/acme/tools/releases?per_page=100&page=1`]: { status: 404 },
      },
    });
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const collection = await github.resolve({ url: REPO });
    await expect(github.list(collection, { limit: 10 })).rejects.toThrow(
      /GitHub repository not found or not accessible: acme\/tools/,
    );
  });
});

describe('GithubAdapter.resolveItem', () => {
  it('resolves a repository root as its README', async () => {
    await expect(adapter().adapter.resolveItem({ url: REPO })).resolves.toEqual({
      id: 'github:readme:acme/tools',
      sourceType: 'github',
      canonicalUrl: 'https://github.com/acme/tools',
      metadata: { repository: 'acme/tools', kind: 'readme' },
    });
  });

  it('resolves latest and tag release locators', async () => {
    await expect(
      adapter().adapter.resolveItem({ url: `${REPO}/releases/latest` }),
    ).resolves.toMatchObject({
      metadata: { repository: 'acme/tools', kind: 'release', latest: true },
    });
    await expect(
      adapter().adapter.resolveItem({ url: `${REPO}/releases/tag/v2.0.0` }),
    ).resolves.toMatchObject({
      metadata: { repository: 'acme/tools', kind: 'release', tag: 'v2.0.0' },
    });
  });

  it('rejects a releases listing URL as an item', async () => {
    await expect(adapter().adapter.resolveItem({ url: `${REPO}/releases` })).rejects.toThrow(
      /use "owlie list"/,
    );
  });
});

describe('GithubAdapter.extract', () => {
  it('extracts the default-branch README as plain Markdown', async () => {
    const { adapter: github } = adapter();
    const item = await github.resolveItem({ url: REPO });
    const document = await github.extract(item, { fetchedAt: FIXTURE_FETCHED_AT });
    expect(document).toMatchObject({
      id: 'github:readme:acme/tools',
      sourceType: 'github',
      canonicalUrl: 'https://github.com/acme/tools',
      mediaType: 'text',
      title: 'acme/tools README',
      text: README_TEXT,
      metadata: { repository: 'acme/tools', kind: 'readme', readmePath: 'README.md' },
    });
    expect(document.provenance.sourceId).toBe('github:readme:acme/tools');
  });

  it('extracts the latest stable release notes', async () => {
    const { adapter: github } = adapter();
    const item = await github.resolveItem({ url: `${REPO}/releases/latest` });
    const document = await github.extract(item, { fetchedAt: FIXTURE_FETCHED_AT });
    expect(document).toMatchObject({
      id: 'github:release:8',
      title: 'v2.0.0',
      text: '# Two',
      publishedAt: '2026-11-01T00:00:00Z',
      author: 'dev',
      metadata: {
        repository: 'acme/tools',
        kind: 'release',
        releaseId: 8,
        tag: 'v2.0.0',
        prerelease: false,
      },
    });
    expect(document.provenance.canonicalUrl).toBe(
      'https://github.com/acme/tools/releases/tag/v2.0.0',
    );
  });

  it('extracts a named release by tag, including an explicit prerelease', async () => {
    const { adapter: github } = adapter();
    const item = await github.resolveItem({ url: `${REPO}/releases/tag/v2.0.0-rc.1` });
    const document = await github.extract(item);
    expect(document).toMatchObject({
      id: 'github:release:7',
      title: 'RC',
      text: 'rc notes',
      metadata: { releaseId: 7, tag: 'v2.0.0-rc.1', prerelease: true },
    });
  });

  it('extracts a slash-containing tag', async () => {
    const { adapter: github } = adapter();
    const item = await github.resolveItem({ url: `${REPO}/releases/tag/release%2Fv1.4` });
    const document = await github.extract(item);
    expect(document.metadata.tag).toBe('release/v1.4');
    expect(document.canonicalUrl).toBe('https://github.com/acme/tools/releases/tag/release%2Fv1.4');
  });

  it('marks a release with no notes explicitly', async () => {
    const { adapter: github } = adapter();
    const item = await github.resolveItem({ url: `${REPO}/releases/tag/v1.3.0` });
    const document = await github.extract(item);
    expect(document.text).toBe(GITHUB_NO_RELEASE_NOTES);
    expect(document.provenance.warnings).toEqual([
      { code: GITHUB_NO_RELEASE_NOTES_CODE, message: 'the release has no notes' },
    ]);
  });

  it('fails clearly for a missing release tag', async () => {
    const { adapter: github } = adapter();
    const item = await github.resolveItem({ url: `${REPO}/releases/tag/nope` });
    await expect(github.extract(item)).rejects.toThrow(/no release found for tag "nope"/);
  });

  it('fails clearly when a repo has no stable release for latest', async () => {
    const api = fakeApi({ releases: [RELEASES[1]!] }); // one prerelease
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const item = await github.resolveItem({ url: `${REPO}/releases/latest` });
    await expect(github.extract(item)).rejects.toThrow(/no stable release found/);
  });

  it('fails clearly for a missing repository README', async () => {
    const api = fakeApi({ readme: null });
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const item = await github.resolveItem({ url: REPO });
    await expect(github.extract(item)).rejects.toThrow(
      /GitHub README not found or not accessible: acme\/tools/,
    );
  });

  it('rejects a non-JSON API response', async () => {
    const api = fakeApi({
      overrides: {
        [`${API}/repos/acme/tools/releases/latest`]: {
          contentType: 'text/plain',
          text: 'hi',
        },
      },
    });
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const item = await github.resolveItem({ url: `${REPO}/releases/latest` });
    await expect(github.extract(item)).rejects.toThrow(/expected JSON/);
  });

  it('propagates a rate-limit response with its HTTP status', async () => {
    const api = fakeApi({
      overrides: {
        [`${API}/repos/acme/tools/releases/latest`]: { status: 403 },
      },
    });
    const github = new GithubAdapter({ fetcher: api.fetcher });
    const item = await github.resolveItem({ url: `${REPO}/releases/latest` });
    const error = await github.extract(item).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ExtractionError);
    expect((error as ExtractionError).details?.httpStatus).toBe(403);
  });
});
