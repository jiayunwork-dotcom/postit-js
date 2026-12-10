# Example terminal regression

This directory contains the terminal regression cases for the example's
source-map / diagnostic workflow. It is part of the fix for the release
directory leaking `app.js.map` and the dev workflow overwriting the published
`example/public/app.js`.

## Run

From the repository root (dependencies installed at the workspace root):

```sh
npm run regression --workspace=example
# or directly:
bash example/regression/run-regression.sh
```

The suite is self-contained:

- `mock-sentry.js` — a zero-external-dependency local diagnostic endpoint
  implementing the Sentry store/envelope event API and the
  `@sentry/webpack-plugin` / `sentry-cli` release + source-map upload
  protocol (classic multipart release-files flow). It records every upload and
  event under `.work/mock/` and resolves event frames with the uploaded map.
- `run-regression.js` — the orchestrator and assertions. It uses the
  workspace's Puppeteer to drive a real headless browser. Set
  `REGRESSION_CHROME_BIN` to a Chromium/Chrome binary if Puppeteer's cached
  browser is not usable (e.g. an ARM64 host).
- `run-regression.sh` — thin terminal entry point.

All generated state (build logs, snapshots, mock traffic, report) is written
to `.work/`, which is git-ignored. The pinned Sentry browser SDK used by
`index.html` is vendored into `vendor/` only when the orchestrator downloads
and verifies it against the SRI hash already declared in `index.html`; the
browser driver redirects the CDN request to that verified copy so the event
flow works without external network access.

## What it verifies

1. **Public scope of the empty-settings production build**
   (`npm run build --workspace=example -- --mode production`, timed at ≤ 75s):
   - `example/public` contains no `*.map` file;
   - `app.js` contains no `sourceMappingURL` pointer to a map and
     `GET /app.js.map` against the published directory is 404;
   - the homepage, local `app.js`, `css/app.css` and fonts are present and
     served.
2. **Development isolation and watch behaviour** (`npm run dev --workspace=example`):
   - the original address `http://127.0.0.1:3000` serves the homepage, the
     development `app.js` (with `sourceMappingURL=app.js.map`) and a readable
     `app.js.map` whose sources reach `example/app/app.js`;
   - editing one spot of the new-board entry (`app/app.js`, the
     `#js-open-new` handler) makes the watcher serve the changed script and
     regenerated map;
   - `example/public` file list and SHA-256 bytes are identical to the last
     production build throughout;
   - the mock diagnostic endpoint receives no uploads or events from dev.
3. **Two same-`SOURCE_VERSION` production builds** (the second from a modified
   board entry) both upload maps to the local Sentry; the two published
   snapshots each produce a board-startup error from a headless page; both
   events keep the shared release and resolve, through their own uploaded
   map, to the exact in-repo `example/app/app.js` line/column (and do not
   cross-resolve to the other version's marker).
4. **Restoration**: a final empty-settings production build leaves
   `example/public` compliant, and `app/app.js` is restored to the fixed
   source (the permanent Sentry startup-error reporting stays).

The same guarantees are provided by the production configuration itself:

- `example/webpack.config.js` is mode-aware; production uses
  `devtool: 'hidden-source-map'` and the post-build
  `scripts/clean-output-maps.js` removes maps from `public/` after the Sentry
  upload; development writes to the separate `dev-public/` directory served
  by `scripts/serve-dev.js` on the original port 3000.
- The Sentry webpack plugin is only instantiated for production builds with
  complete upload settings (`SENTRY_AUTH_TOKEN`/`SENTRY_ORG`/`SENTRY_PROJECT`,
  optional `SENTRY_URL`); with `SENTRY_DSN` and upload settings empty the
  build emits the public site and performs no upload.
