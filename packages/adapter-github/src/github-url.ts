/**
 * Pure, network-free recognition of GitHub repository and release URLs.
 *
 * Recognized shapes (on `github.com` only, http or https, no port or
 * credentials):
 * - `/OWNER/REPO` and `/OWNER/REPO/releases` — a repository (a release
 *   collection for `list`, the README for `extract`).
 * - `/OWNER/REPO/releases/latest` — the latest stable release.
 * - `/OWNER/REPO/releases/tag/TAG` — one published release by tag. Tags may
 *   contain slashes (`release/v1.0`, usually percent-encoded as `%2F`).
 *
 * Every other GitHub path returns `undefined` so it is never intercepted.
 */

export const GITHUB_HOST = 'github.com';

/** A repository root: `list` (releases) and `extract` (README) semantics. */
export type GithubRepositoryRef = { kind: 'repository'; owner: string; repo: string };

/** The `/releases` listing page: a release collection for `list` only. */
export type GithubReleasesRef = { kind: 'releases'; owner: string; repo: string };

/** One release, either the latest stable release or a specific tag. */
export type GithubReleaseRef =
  | { kind: 'latest'; owner: string; repo: string }
  | { kind: 'tag'; owner: string; repo: string; tag: string };

export type GithubRef = GithubRepositoryRef | GithubReleasesRef | GithubReleaseRef;

function parseUrl(input: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  return url;
}

function validOwner(value: string): boolean {
  if (value.length < 1 || value.length > 39) return false;
  if (!/^[A-Za-z0-9-]+$/.test(value)) return false;
  if (value.startsWith('-') || value.endsWith('-')) return false;
  return true;
}

function validRepo(value: string): boolean {
  if (value === '.' || value === '..') return false;
  if (value.length < 1 || value.length > 100) return false;
  return /^[A-Za-z0-9_.-]+$/.test(value);
}

/**
 * Recognizes a GitHub repository or release URL. Pure and network-free; any
 * other GitHub path (issues, pulls, trees, blobs, …) returns `undefined`.
 */
export function parseGithubUrl(input: string): GithubRef | undefined {
  const url = parseUrl(input);
  if (!url) return undefined;
  if (url.hostname.toLowerCase() !== GITHUB_HOST) return undefined;
  if (url.port !== '') return undefined;

  const path = url.pathname.replace(/\/+$/, '');
  const match = /^\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (!match) return undefined;
  const owner = match[1]!.toLowerCase();
  const repo = match[2]!.toLowerCase();
  if (!validOwner(owner) || !validRepo(repo)) return undefined;

  const rest = match[3] ?? '';
  if (rest === '') {
    return { kind: 'repository', owner, repo };
  }
  if (rest === 'releases') {
    return { kind: 'releases', owner, repo };
  }
  if (rest === 'releases/latest') {
    return { kind: 'latest', owner, repo };
  }
  const tagPrefix = 'releases/tag/';
  if (rest.startsWith(tagPrefix)) {
    const encoded = rest.slice(tagPrefix.length);
    if (encoded.length === 0) return undefined;
    let tag: string;
    try {
      tag = decodeURIComponent(encoded);
    } catch {
      return undefined;
    }
    if (tag.length === 0) return undefined;
    return { kind: 'tag', owner, repo, tag };
  }
  return undefined;
}

/** Whether a URL is a GitHub repository or release this adapter reads. */
export function isGithubUrl(input: string): boolean {
  return parseGithubUrl(input) !== undefined;
}

/** The canonical repository page URL. */
export function githubRepoUrl(owner: string, repo: string): string {
  return `https://${GITHUB_HOST}/${owner}/${repo}`;
}

/** The canonical releases listing page URL. */
export function githubReleasesUrl(owner: string, repo: string): string {
  return `https://${GITHUB_HOST}/${owner}/${repo}/releases`;
}

/** The canonical release page URL for a tag. */
export function githubReleaseUrl(owner: string, repo: string, tag: string): string {
  return `https://${GITHUB_HOST}/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`;
}

/** Stable identity for a repository's README. */
export function githubReadmeId(owner: string, repo: string): string {
  return `github:readme:${owner}/${repo}`;
}

/** Stable identity for a repository collection. */
export function githubRepositoryId(owner: string, repo: string): string {
  return `github:repository:${owner}/${repo}`;
}

/** Stable identity for a release (provider release id). */
export function githubReleaseId(releaseId: number): string {
  return `github:release:${releaseId}`;
}
