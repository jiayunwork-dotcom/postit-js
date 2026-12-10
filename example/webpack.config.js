'use strict';

const path = require('path');

const webpack = require('webpack');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const { sentryWebpackPlugin: createSentryWebpackPlugin } = require('@sentry/webpack-plugin');

const EXAMPLE_DIR = __dirname;
const PUBLIC_DIR = path.join(EXAMPLE_DIR, 'public');
const DEV_PUBLIC_DIR = path.join(EXAMPLE_DIR, 'dev-public');

// Runtime configuration that is baked into the bundle.
//
// `SENTRY_DSN` is only consumed by the browser-side Sentry initialisation in
// `app/app.js`. Build-time upload settings are separate variables so that a
// DSN alone never triggers (or fails) a source-map upload.
const SENTRY_DSN = process.env.SENTRY_DSN || '';
const SOURCE_VERSION =
  process.env.SOURCE_VERSION || process.env.npm_package_gitHead || 'dev';

// Sentry-compatible upload settings (Sentry SaaS or a local/self-hosted
// diagnostic endpoint). When any of the required values is missing the build
// simply ships the public site without uploading anything.
const SENTRY_URL = process.env.SENTRY_URL || '';
const SENTRY_ORG = process.env.SENTRY_ORG || '';
const SENTRY_PROJECT = process.env.SENTRY_PROJECT || '';
const SENTRY_AUTH_TOKEN = process.env.SENTRY_AUTH_TOKEN || '';

const SENTRY_UPLOAD_CONFIGURED = Boolean(
  SENTRY_AUTH_TOKEN && SENTRY_ORG && SENTRY_PROJECT
);

// Production builds generate the map for the Sentry upload but emit no
// `sourceMappingURL` comment (`hidden-source-map`). The `*.map` files are
// removed from the publishable directory by `scripts/clean-output-maps.js`,
// which runs as the post-build step of `npm run build` — after the webpack
// process (and the Sentry CLI uploads it drives) has finished. Cleaning in a
// separate step also avoids racing the Sentry plugin's upload hooks.

function sentryIntegration({ isProduction, outputPath }) {

  // Source-map uploads are a release-build concern. The watch/dev build writes
  // its maps next to the dev bundle and must never talk to the diagnostic
  // endpoint, even when Sentry environment variables are present.
  if (!isProduction) {
    return [];
  }

  if (!SENTRY_UPLOAD_CONFIGURED) {
    return [];
  }

  return [
    createSentryWebpackPlugin({
      org: SENTRY_ORG,
      project: SENTRY_PROJECT,
      authToken: SENTRY_AUTH_TOKEN,
      ...(SENTRY_URL ? { url: SENTRY_URL } : {}),

      // The regression/diagnostic setup runs a local mock endpoint and does
      // not want the plugin's own telemetry calls to Sentry SaaS.
      telemetry: false,
      debug: process.env.SENTRY_PLUGIN_DEBUG === '1',
      errorHandler(err) {

        // Upload problems must fail the release build instead of silently
        // producing a site whose diagnostic artefacts were not received.
        throw err;
      },
      release: {
        name: SOURCE_VERSION,

        // The app wires the release into the browser SDK itself via
        // DefinePlugin; skip the extra global banner so the shipped bundle
        // keeps stable line numbers relative to its source map.
        inject: false,
        create: true,
        finalize: true,

        // Classic release artefact upload keeps the original file names
        // (`app.js`, `app.js.map`) so a diagnostic endpoint can resolve event
        // frames by the page URL and the received map.
        uploadLegacySourcemaps: [
          {
            paths: [ outputPath ],
            ext: [ 'js', 'map' ],
            ignore: [ '**/node_modules/**' ],
          },
        ],
      },
    }),
  ];
}

module.exports = (env = {}, argv = {}) => {

  // `webpack` (used by `npm run build`) defaults to a production build while
  // `webpack -w` (the dev watcher) defaults to development. An explicit
  // `--mode` flag (as in `npm run build -- --mode production`) always wins.
  const mode = argv.mode || (argv.watch ? 'development' : 'production');
  const isProduction = mode === 'production';

  // The publishable site always lives in `example/public`. The dev watcher
  // writes to a separate directory so starting `npm run dev` can never
  // overwrite the finished release in `public`. `EXAMPLE_OUTPUT_DIR` exists
  // for terminal regression harnesses that publish isolated build snapshots.
  const outputPath = process.env.EXAMPLE_OUTPUT_DIR
    ? path.resolve(EXAMPLE_DIR, process.env.EXAMPLE_OUTPUT_DIR)
    : isProduction
      ? PUBLIC_DIR
      : DEV_PUBLIC_DIR;

  return {
    mode,
    entry: {
      bundle: [ './app/app.js' ],
    },
    output: {
      path: outputPath,
      filename: 'app.js',
      clean: true,
    },
    module: {
      rules: [
        {
          test: /\.xml$/,
          use: 'raw-loader',
        },
        {
          test: /\.css$/i,
          use: [
            'style-loader',
            {
              loader: 'css-loader',
              options: {

                // No inline CSS source maps in shipped builds; the JS bundle
                // map (when generated) covers the imported stylesheets.
                sourceMap: !isProduction,
              },
            },
          ],
        },
        {
          test: /\.(woff(2)?|ttf|eot|svg)(\?v=\d+\.\d+\.\d+)?$/,
          type: 'asset/resource',
        },
        {
          test: /\.less$/i,
          use: [
            'style-loader',
            {
              loader: 'css-loader',
              options: {
                sourceMap: !isProduction,
              },
            },
            {
              loader: 'less-loader',
              options: {
                sourceMap: !isProduction,
              },
            },
          ],
        },
      ],
    },
    plugins: [
      new CopyWebpackPlugin({
        patterns: [
          {
            from: '**/*.{html,css,woff,ttf,eot,svg,woff2}',
            context: 'app/',
          },
        ],
      }),
      new webpack.DefinePlugin({
        'process.env.SENTRY_DSN': JSON.stringify(SENTRY_DSN || null),
        'process.env.SOURCE_VERSION': JSON.stringify(SOURCE_VERSION || null),
      }),

      // Sentry upload runs inside the plugin's webpack hooks. The build script
      // deletes the emitted `*.map` files only after webpack has exited.
      ...sentryIntegration({ isProduction, outputPath }),
    ],

    // Production builds generate the map for the Sentry upload but emit no
    // `sourceMappingURL` comment, so the shipped `app.js` never points at a
    // map. Development keeps the full reference for DevTools.
    devtool: isProduction ? 'hidden-source-map' : 'source-map',
  };
};
