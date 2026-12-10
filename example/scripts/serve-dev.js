'use strict';

/**
 * Development static server for the postit-js example.
 *
 * `npm run dev` runs the webpack watcher (which emits the development bundle
 * and its source map into `dev-public/`) together with this server. The
 * server keeps the original development address (http://localhost:3000 by
 * default, via `serve`) but serves the separate development output directory,
 * so starting the dev workflow can never overwrite the finished production
 * site in `public/`.
 *
 * Environment:
 *   DEV_PORT / PORT  port to listen on (default 3000, the original `serve`
 *                    default)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const exampleDir = path.resolve(__dirname, '..');
const devDir = path.join(exampleDir, 'dev-public');
const port = process.env.DEV_PORT || process.env.PORT || '3000';

fs.mkdirSync(devDir, { recursive: true });

const serveBin = path.join(exampleDir, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'serve.cmd' : 'serve');

const child = spawn(serveBin, [ 'dev-public', '--listen', String(port), '--no-clipboard' ], {
  cwd: exampleDir,
  stdio: [ 'inherit', 'inherit', 'inherit' ],
  env: process.env,
});

function forwardSignal(signal) {
  if (!child.killed) {
    child.kill(signal);
  }
}

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code || 0);
  }
});
