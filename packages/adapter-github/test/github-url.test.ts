import { describe, expect, it } from 'vitest';
import {
  githubReleaseUrl,
  githubReleasesUrl,
  githubRepoUrl,
  isGithubUrl,
  parseGithubUrl,
} from '../src/index.js';

const REPO = 'https://github.com/acme/tools';

describe('parseGithubUrl', () => {
  it('recognizes a repository root and its releases page as a collection', () => {
    expect(parseGithubUrl(`${REPO}`)).toEqual({
      kind: 'repository',
      owner: 'acme',
      repo: 'tools',
    });
    expect(parseGithubUrl(`${REPO}/`)).toEqual({
      kind: 'repository',
      owner: 'acme',
      repo: 'tools',
    });
    expect(parseGithubUrl(`${REPO}/releases`)).toEqual({
      kind: 'releases',
      owner: 'acme',
      repo: 'tools',
    });
    expect(parseGithubUrl(`${REPO}/releases/`)).toEqual({
      kind: 'releases',
      owner: 'acme',
      repo: 'tools',
    });
  });

  it('recognizes latest and tag release URLs', () => {
    expect(parseGithubUrl(`${REPO}/releases/latest`)).toEqual({
      kind: 'latest',
      owner: 'acme',
      repo: 'tools',
    });
    expect(parseGithubUrl(`${REPO}/releases/tag/v1.0.0`)).toEqual({
      kind: 'tag',
      owner: 'acme',
      repo: 'tools',
      tag: 'v1.0.0',
    });
  });

  it('normalizes repository casing without changing release tag casing', () => {
    expect(parseGithubUrl('https://github.com/Acme/Tools/releases/tag/Release%2FV1')).toEqual({
      kind: 'tag',
      owner: 'acme',
      repo: 'tools',
      tag: 'Release/V1',
    });
    expect(parseGithubUrl('https://github.com/Acme/Tools')).toEqual(parseGithubUrl(REPO));
  });

  it('decodes slash-containing tags', () => {
    expect(parseGithubUrl(`${REPO}/releases/tag/release%2Fv1.4`)).toEqual({
      kind: 'tag',
      owner: 'acme',
      repo: 'tools',
      tag: 'release/v1.4',
    });
  });

  it('accepts http URLs but rejects credentials, ports, and other hosts', () => {
    expect(parseGithubUrl(`http://github.com/acme/tools`)).toEqual({
      kind: 'repository',
      owner: 'acme',
      repo: 'tools',
    });
    expect(parseGithubUrl('https://user:pass@github.com/acme/tools')).toBeUndefined();
    expect(parseGithubUrl('https://github.com:8080/acme/tools')).toBeUndefined();
    expect(parseGithubUrl('https://www.github.com/acme/tools')).toBeUndefined();
    expect(parseGithubUrl('https://example.com/acme/tools')).toBeUndefined();
    expect(parseGithubUrl('not a url')).toBeUndefined();
  });

  it('rejects invalid owner/repo names', () => {
    expect(parseGithubUrl('https://github.com/-bad/tools')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/bad-/tools')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/.')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/..')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/')).toBeUndefined();
  });

  it('does not intercept arbitrary GitHub subpages', () => {
    expect(parseGithubUrl('https://github.com/acme/tools/issues/1')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/tools/pulls')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/tools/tree/main/src')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/tools/blob/main/README.md')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/tools/releases/tag/')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/tools/releases/other')).toBeUndefined();
    expect(parseGithubUrl('https://github.com/acme/tools/wiki')).toBeUndefined();
  });

  it('rejects malformed percent-encoding in tags', () => {
    expect(parseGithubUrl(`${REPO}/releases/tag/%E0%A4%A`)).toBeUndefined();
  });
});

describe('isGithubUrl', () => {
  it('is true only for recognized shapes', () => {
    expect(isGithubUrl(REPO)).toBe(true);
    expect(isGithubUrl(`${REPO}/releases/latest`)).toBe(true);
    expect(isGithubUrl('https://github.com/acme/tools/issues')).toBe(false);
  });
});

describe('canonical URL helpers', () => {
  it('builds stable, credential-free canonical URLs', () => {
    expect(githubRepoUrl('acme', 'tools')).toBe('https://github.com/acme/tools');
    expect(githubReleasesUrl('acme', 'tools')).toBe('https://github.com/acme/tools/releases');
    expect(githubReleaseUrl('acme', 'tools', 'v1.0.0')).toBe(
      'https://github.com/acme/tools/releases/tag/v1.0.0',
    );
    expect(githubReleaseUrl('acme', 'tools', 'release/v1.0')).toBe(
      'https://github.com/acme/tools/releases/tag/release%2Fv1.0',
    );
  });
});
