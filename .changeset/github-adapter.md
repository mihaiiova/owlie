---
'@owlieio/owlie': minor
---

Add GitHub as a source. `owlie list https://github.com/OWNER/REPO` lists a repository's recent stable releases (newest first, drafts and prereleases skipped). `owlie extract` on a repository root returns its default-branch README as Markdown; on `/releases/latest` it returns the latest stable release notes; on `/releases/tag/TAG` it returns one published release (a prerelease is allowed when its tag is named). Release documents carry a stable `github:release:<id>` identity with `releaseId`, `tag`, `prerelease` and `repository` metadata, and empty notes are explicit (`GITHUB_NO_RELEASE_NOTES`). Requests use the official GitHub REST API on a fixed host with the shared safe HTTP fetcher, pinned API version, JSON content-type validation, and bounded pagination. Only repository, releases, latest and tag URLs are recognized; other GitHub paths are left to other adapters.
