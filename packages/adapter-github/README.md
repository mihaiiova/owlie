# @owlieio/adapter-github

GitHub source adapter for Owlie CLI.

Reads public GitHub repositories over the official REST API:

- `owlie list https://github.com/OWNER/REPO` — recent stable releases.
- `owlie extract https://github.com/OWNER/REPO` — the repository's default-branch README.
- `owlie extract https://github.com/OWNER/REPO/releases/latest` — the latest stable release notes.
- `owlie extract https://github.com/OWNER/REPO/releases/tag/TAG` — a specific published release (a prerelease tag is allowed when named explicitly).

See the adapter and URL-parsing tests for the pure recognition rules and the
fixture-based API behavior.
