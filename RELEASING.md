# Releasing

A version tag publishes to npm and makes a GitHub release that carries the tarball and the Homebrew formula
(`.github/workflows/release.yml`). Nothing is published without a tag.

## Once, before the first release

1. Make the repository public, and turn on **Private vulnerability reporting** in its security settings (`SECURITY.md`
   points there).
2. Check that the name is free: `npm view @usehandoff/agentenv` should answer 404. If it's taken, the new name goes in
   `package.json`, the release workflow, `packaging/homebrew/agentenv.rb`, `scripts/homebrew-formula.js` and the README.
3. Publish the first version by hand, from a clean checkout of the commit you will tag: `corepack pnpm install`,
   `corepack pnpm check`, `npm login`, `npm publish`.
4. In the package's settings on npmjs.com, add a trusted publisher: GitHub Actions, `UseHandoff/agentenv`, workflow
   `release.yml`. Later versions then need no npm token, and get a provenance statement.
5. Make a public repository `UseHandoff/homebrew-tap` with a `Formula/` folder.

## Each release

1. Set the version in `package.json` and `src/version.ts` (a test checks they match) and merge to `main`. An installed
   build is replaced only by a higher version, so every change people should get needs a new one.
2. Tag it: `git tag v<version> && git push origin v<version>`. For a version already published by hand, the workflow
   checks that npm has the same files and goes on.
3. Copy `agentenv.rb` from the GitHub release to `Formula/agentenv.rb` in the tap. Try it before you push:
   `brew style agentenv.rb`, then, from the tap, `brew install --build-from-source usehandoff/tap/agentenv`,
   `brew test usehandoff/tap/agentenv` and `brew audit --strict usehandoff/tap/agentenv`.

Homebrew holds back npm packages published in the last day (`--min-release-age`). agentenv has no dependencies, so that
shouldn't get in the way; if an install fails on it, wait a day.

## The README's Install section, once both are live

Replace "agentenv is not on npm yet. From the source folder:" and its commands with:

```sh
npm install -g @usehandoff/agentenv
# or
brew install usehandoff/tap/agentenv
# or, with mise
mise use -g npm:@usehandoff/agentenv
```

## homebrew-core, later

`brew install agentenv` with no tap needs Homebrew to accept the formula. A project submitted by its own maintainers
needs 225 stars, 90 forks or 90 watchers, and a repository at least 30 days old
([policy](https://docs.brew.sh/Package-Acceptance-Policy)).
