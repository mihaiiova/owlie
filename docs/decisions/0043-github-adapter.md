# ADR 0043: GitHub README and release extraction

## Decision

Use the [GitHub REST API](https://docs.github.com/en/rest/releases/releases) to list
and extract published releases and the [README endpoint](https://docs.github.com/en/rest/repos/contents#get-a-repository-readme)
to read a repository's default-branch README. A repository root denotes the
release collection for `list` and the README for `extract`. Explicit release
URLs select notes instead of README content. The notes are publisher-authored
Markdown, not a reconstruction from tags, commits, or package registry events.

Use the shared HTTP fetcher and bounds; do not clone repositories, download
assets, scrape HTML, or require credentials for public content. Listings are
bounded, exclude prereleases and drafts, and carry the upstream release ID
for downstream deduplication. Monitoring and persistent state remain outside
the CLI.
