'use strict';

/**
 * Post-build cleanup for the example's publishable directory.
 *
 * The production webpack build uses `devtool: 'hidden-source-map'` so that
 * `app.js` has no `sourceMappingURL` reference, but webpack still emits
 * `app.js.map` for the Sentry upload. Once webpack (and the Sentry CLI
 * upload driven by its hooks) has exited, this script removes every `*.map`
 * file from the output directory so the delivered site contains no source
 * maps and no map data can be fetched.
 *
 * Usage:
 *   node scripts/clean-output-maps.js [outputDir]
 *
 * The output directory defaults to `public` (relative to the example root)
 * and can also be overridden with `EXAMPLE_OUTPUT_DIR`, the same variable the
 * webpack config honours for isolated regression builds.
 */

const fs = require('fs');
const path = require('path');

const exampleDir = path.resolve(__dirname, '..');
const requested = process.argv[2] || process.env.EXAMPLE_OUTPUT_DIR || 'public';
const outputDir = path.isAbsolute(requested)
  ? requested
  : path.resolve(exampleDir, requested);

function removeMapFiles(directory) {
  if (!fs.existsSync(directory)) {
    return 0;
  }

  let removed = 0;
  const entries = fs.readdirSync(directory, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      removed += removeMapFiles(fullPath);
    } else if (entry.isFile() && entry.name.endsWith('.map')) {
      fs.rmSync(fullPath, { force: true });
      removed += 1;
      console.log(`clean-output-maps: removed ${path.relative(exampleDir, fullPath)}`);
    }
  }

  return removed;
}

const count = removeMapFiles(outputDir);
console.log(`clean-output-maps: ${count} source map file(s) removed from ${path.relative(exampleDir, outputDir)}/`);
