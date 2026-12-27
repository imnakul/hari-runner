# Publishing to npm

For maintainers.

## The first time

npm can only trust a package that exists, so publish the first version by hand. You need an [npm account](https://www.npmjs.com/signup) with two-factor authentication.

```bash
git switch main
git pull
npm install
npm run check
npm login
npm publish
```

Then let GitHub publish every later version, so that no npm token is saved anywhere:

```bash
npx npm@latest trust github hari-runner --file publish.yml --repo imnakul/hari-runner --allow-publish
```

## Every new version

1. On an up-to-date `main`, run `npm version patch` for fixes or `npm version minor` for new features.
2. Run `git push --follow-tags`.
3. On GitHub, create a release from the new tag, such as `v0.2.0`. This starts [publish.yml](../.github/workflows/publish.yml), which runs all checks and publishes.

A published version can never be changed. If something is wrong, publish a new one.
