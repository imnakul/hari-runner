# Publishing to npm

For maintainers. Nothing here works without the maintainer's own npm login and two-factor code.

## Set up once

Let GitHub hand new versions to npm. No npm token is saved anywhere, and nothing goes live until you approve it.

```bash
npm login
npx npm@latest trust github hari-runner --file publish.yml --repo imnakul/hari-runner --allow-stage-publish
```

npm keeps one such rule for each package. To replace an older one, find its ID with `npx npm@latest trust list hari-runner`, then run `npx npm@latest trust revoke --id <id> hari-runner`.

## Every new version

1. On an up-to-date `main`, run `npm version patch` for fixes or `npm version minor` for new features. Then run `git push --follow-tags`.
2. On GitHub, create a release from the new tag, such as `v0.2.0`. This starts [publish.yml](../.github/workflows/publish.yml), which runs all checks and sends the version to npm.
3. Approve it with your two-factor code:
   ```bash
   npx npm@latest stage list hari-runner
   npx npm@latest stage approve <id>
   ```

A published version can never be changed. If something is wrong, publish a new one.
