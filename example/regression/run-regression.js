'use strict';

/**
 * Terminal regression for the postit-js example source-map / Sentry workflow.
 *
 * It exercises, end to end:
 *
 *  1. Empty upload settings + `npm run build --workspace=example -- --mode
 *     production` (< 75s): `example/public` is the public deliverable — no
 *     `*.map`, no `sourceMappingURL` pointer to a map, index/scripts/styles/
 *     fonts present.
 *  2. `npm run dev --workspace=example` keeps its original address
 *     (http://127.0.0.1:3000): it serves the homepage, the development bundle
 *     and a source map that resolves to `example/app/app.js`. Editing one
 *     spot of the new-board entry (`app/app.js`) is picked up by the watcher
 *     and served, while `example/public` file list and bytes stay identical
 *     to the last production build and the diagnostic endpoint receives
 *     nothing from development.
 *  3. Two production builds with the SAME `SOURCE_VERSION`, the second one
 *     built from a modified board entry, both uploading their diagnostic
 *     artefacts to the local mock Sentry. The two published snapshots each
 *     emit a board-startup error from a real headless browser; both events
 *     carry the release and the mock resolves each event through its own
 *     uploaded map to the exact in-repo file, line and column.
 *  4. A final empty-settings production build restores the compliant
 *     `example/public`.
 *
 * Exit code 0 means every check passed.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

const REGRESSION_DIR = __dirname;
const EXAMPLE_DIR = path.resolve(REGRESSION_DIR, '..');
const REPO_ROOT = path.resolve(EXAMPLE_DIR, '..');
const WORKDIR = path.join(REGRESSION_DIR, '.work');
const MOCK_WORKDIR = path.join(WORKDIR, 'mock');
const SITE_ROOT = path.join(WORKDIR, 'sites');
const VENDOR_DIR = path.join(REGRESSION_DIR, 'vendor');
const VENDOR_SENTRY = path.join(VENDOR_DIR, 'sentry-5.15.5.bundle.min.js');
const APP_JS = path.join(EXAMPLE_DIR, 'app', 'app.js');
const PUBLIC_DIR = path.join(EXAMPLE_DIR, 'public');
const DEV_PORT = Number(process.env.REGRESSION_DEV_PORT || 3000);
const SOURCE_VERSION = process.env.REGRESSION_SOURCE_VERSION || 'postit-regression-source-version';
const DSN_PROJECT = '42';
const SENTRY_ORG = 'regression-org';
const SENTRY_PROJECT = 'postit-example';
const SENTRY_TOKEN = 'regression-auth-token';
const SENTRY_CDN_URL = 'https://browser.sentry-cdn.com/5.15.5/bundle.min.js';
const SENTRY_CDN_SHA384 = 'wF7Jc4ZlWVxe/L8Ji3hOIBeTgo/HwFuaeEfjGmS3EXAG7Y+7Kjjr91gJpJtr+PAT';

fs.mkdirSync(WORKDIR, { recursive: true });
fs.mkdirSync(MOCK_WORKDIR, { recursive: true });
fs.mkdirSync(SITE_ROOT, { recursive: true });

const results = [];
const managedProcesses = [];
const staticServers = [];
let browser = null;
let originalAppSource = null;
let mock = null;

function log(message) {
  console.log(`[regression] ${message}`);
}

function check(name, condition, detail) {
  const ok = Boolean(condition);
  results.push({ name, ok, detail: detail === undefined ? null : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function walkFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) {
    return out;
  }
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function buildManifest(rootDir) {
  const result = {};
  for (const file of walkFiles(rootDir)) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    const buffer = fs.readFileSync(file);
    result[rel] = { size: buffer.length, sha256: sha256Buffer(buffer) };
  }
  return result;
}

function diffManifest(before, after) {
  const problems = [];
  const keys = new Set([ ...Object.keys(before), ...Object.keys(after) ]);
  for (const key of keys) {
    const a = before[key];
    const b = after[key];
    if (!a) {
      problems.push(`added ${key} (${b.size} bytes)`);
    } else if (!b) {
      problems.push(`removed ${key} (${a.size} bytes)`);
    } else if (a.sha256 !== b.sha256 || a.size !== b.size) {
      problems.push(`changed ${key} (${a.size}b/${a.sha256.slice(0, 8)} -> ${b.size}b/${b.sha256.slice(0, 8)})`);
    }
  }
  return problems;
}

function httpRequest(method, urlString, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body === undefined || body === null ? null : Buffer.from(body);
    const req = http.request({
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname + url.search,
      method,
      headers: { ...(payload ? { 'content-length': payload.length } : {}), ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function httpJson(method, urlString, body) {
  const res = await httpRequest(method, urlString, body === undefined ? undefined : JSON.stringify(body), {
    'content-type': 'application/json',
  });
  try {
    return { status: res.status, json: JSON.parse(res.text), text: res.text };
  } catch (err) {
    return { status: res.status, json: null, text: res.text };
  }
}

async function waitFor(predicate, { timeout = 45000, interval = 800, label = 'condition' } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = await predicate();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`timed out waiting for ${label} after ${timeout}ms${lastError ? `: ${lastError.message}` : ''}`);
}

function spawnManaged(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    stdio: [ 'ignore', 'pipe', 'pipe' ],
    detached: process.platform !== 'win32',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', chunk => {
    stderr += chunk.toString();
  });
  child._regressionLogs = { get stdout() { return stdout; }, get stderr() { return stderr; } };
  managedProcesses.push(child);
  return child;
}

function killProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.killed) {
    return;
  }
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (err) {
    try {
      child.kill(signal);
    } catch (inner) {

      // already gone
    }
  }
}

function runCommand(command, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd: options.cwd || REPO_ROOT,
      env: options.env || process.env,
      stdio: [ 'ignore', 'pipe', 'pipe' ],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const timer = options.timeout ? setTimeout(() => {
      child.kill('SIGKILL');
    }, options.timeout) : null;
    child.on('error', err => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, signal: null, stdout, stderr: stderr + `\n${err.message}` });
    });
    child.on('exit', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function sanitizedEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'SENTRY_DSN', 'SENTRY_URL', 'SENTRY_ORG', 'SENTRY_PROJECT',
    'SENTRY_AUTH_TOKEN', 'SENTRY_RELEASE', 'SENTRY_PLUGIN_DEBUG',
  ]) {
    delete env[key];
  }
  delete env.SOURCE_VERSION;
  return { ...env, ...extra };
}

async function runProductionBuild(label, extraEnv) {
  const env = sanitizedEnv(extraEnv);
  const started = Date.now();
  const result = await runCommand(npmCommand(), [
    'run', 'build', '--workspace=example', '--', '--mode', 'production',
  ], { env, timeout: 240000 });
  const seconds = (Date.now() - started) / 1000;
  const logPath = path.join(WORKDIR, `build-${label}.log`);
  fs.writeFileSync(logPath, `$ npm run build --workspace=example -- --mode production\n\n[stdout]\n${result.stdout}\n[stderr]\n${result.stderr}\n`);
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout || '').slice(-5000);
    throw new Error(`production build "${label}" failed (exit ${result.code}, ${seconds.toFixed(1)}s, log ${logPath}):\n${tail}`);
  }
  return { seconds, logPath };
}

function startMockSentry() {
  return new Promise((resolve, reject) => {
    const child = spawnManaged(process.execPath, [
      path.join(REGRESSION_DIR, 'mock-sentry.js'),
      '--port', '0',
      '--workdir', MOCK_WORKDIR,
    ], { cwd: REGRESSION_DIR });

    let buffer = '';
    let settled = false;
    const onStdout = chunk => {
      buffer += chunk.toString();
      const match = buffer.match(/MOCK_SENTRY_READY (\d+)/);
      if (match && !settled) {
        settled = true;
        mock = { port: Number(match[1]), child };
        resolve(mock);
      }
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', () => {});
    child.on('exit', code => {
      if (!settled) {
        settled = true;
        reject(new Error(`mock Sentry exited before becoming ready (code ${code})`));
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('timed out waiting for mock Sentry'));
      }
    }, 20000);
  });
}

async function mockState() {
  const res = await httpJson('GET', `http://127.0.0.1:${mock.port}/regression/state`);
  if (res.status !== 200 || !res.json) {
    throw new Error(`mock state failed: ${res.status} ${res.text.slice(0, 200)}`);
  }
  return res.json;
}

async function mockResolve(batchId, eventId) {
  const res = await httpJson('POST', `http://127.0.0.1:${mock.port}/regression/resolve`, { batchId, eventId });
  return res.json;
}

function startStaticServer(rootDir) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') {
      rel = '/index.html';
    }
    const filePath = path.normalize(path.join(rootDir, rel));
    if (!filePath.startsWith(path.normalize(rootDir))) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
      }
      res.writeHead(200, {
        'content-type': mime[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'access-control-allow-origin': '*',
      });
      res.end(data);
    });
  });
  const handle = new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const entry = {
        port: server.address().port,
        close: () => new Promise(done => server.close(done)),
      };
      staticServers.push(entry);
      resolve(entry);
    });
  });
  return handle;
}

async function ensureVendorSentry() {
  if (fs.existsSync(VENDOR_SENTRY) && fs.statSync(VENDOR_SENTRY).size > 10000) {
    const hash = crypto.createHash('sha384').update(fs.readFileSync(VENDOR_SENTRY)).digest('base64');
    if (hash === SENTRY_CDN_SHA384) {
      log('vendored Sentry SDK matches the pinned SRI integrity');
      return VENDOR_SENTRY;
    }
  }
  log(`downloading Sentry SDK ${SENTRY_CDN_URL}`);
  const body = await downloadToBuffer(SENTRY_CDN_URL, 60000);
  const hash = crypto.createHash('sha384').update(body).digest('base64');
  if (hash !== SENTRY_CDN_SHA384) {
    log(`warning: downloaded Sentry SDK integrity mismatch (${hash}); using live CDN`);
    return null;
  }
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  fs.writeFileSync(VENDOR_SENTRY, body);
  return VENDOR_SENTRY;
}

function downloadToBuffer(urlString, timeoutMs) {
  return new Promise((resolve, reject) => {
    const get = (target, redirects = 0) => {
      https.get(target, { headers: { 'User-Agent': 'postit-regression/1.0' }, timeout: timeoutMs }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          res.resume();
          return get(new URL(res.headers.location, target).toString(), redirects + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`download ${target} failed: HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }).on('error', reject).on('timeout', function timeout() {
        this.destroy(new Error(`download timeout ${target}`));
      });
    };
    get(urlString);
  });
}

function findBrowserExecutable() {
  const candidates = [];
  if (process.env.REGRESSION_CHROME_BIN) {
    candidates.push(process.env.REGRESSION_CHROME_BIN);
  }

  // Rootless Debian Chromium extracted by the regression bootstrap on arm64.
  candidates.push('/tmp/chrome-root/usr/lib/chromium/chromium');
  candidates.push('/tmp/chrome-root/usr/bin/chromium');
  if (process.env.CHROME_BIN) {
    candidates.push(process.env.CHROME_BIN);
  }
  try {
    const puppeteer = require(path.join(REPO_ROOT, 'node_modules', 'puppeteer'));
    candidates.push(puppeteer.executablePath());
  } catch (err) {

    // puppeteer unavailable
  }
  candidates.push(
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
  );
  return candidates.find(candidate => candidate && fs.existsSync(candidate)) || null;
}

function chromiumLibraryPath(executablePath) {
  if (!executablePath.startsWith('/tmp/chrome-root')) {
    return process.env.LD_LIBRARY_PATH || '';
  }
  const libDirs = [
    '/tmp/chrome-root/usr/lib/aarch64-linux-gnu/pulseaudio',
    '/tmp/chrome-root/usr/lib/aarch64-linux-gnu',
    '/tmp/chrome-root/usr/lib/chromium',
    '/tmp/chrome-root/usr/lib',
    '/tmp/chrome-root/lib/aarch64-linux-gnu',
  ].filter(dir => fs.existsSync(dir));
  return `${libDirs.join(':')}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`;
}

async function launchBrowser() {
  const executablePath = findBrowserExecutable();
  check('headless browser available for event E2E', Boolean(executablePath), executablePath || 'no Chrome/Chromium found (set REGRESSION_CHROME_BIN)');
  if (!executablePath) {
    throw new Error('no headless browser; set REGRESSION_CHROME_BIN or install Chromium');
  }
  const puppeteer = require(path.join(REPO_ROOT, 'node_modules', 'puppeteer'));
  const env = { ...process.env, LD_LIBRARY_PATH: chromiumLibraryPath(executablePath) };
  browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    env,
    protocolTimeout: 60000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  const version = await browser.version().catch(() => 'unknown');
  log(`browser launched: ${executablePath} (${version})`);
  return browser;
}

async function driveBoardPage(sitePort, marker, vendorPath) {
  const page = await browser.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error && error.message ? error.message : error)));
  page.on('console', message => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });

  await page.setRequestInterception(true);
  page.on('request', request => {
    const requestUrl = request.url();
    if (requestUrl.includes('browser.sentry-cdn.com')) {
      if (vendorPath) {
        return request.respond({
          status: 200,
          contentType: 'application/javascript; charset=utf-8',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: fs.readFileSync(vendorPath),
        });
      }
      return request.continue();
    }
    if (requestUrl.includes('googletagmanager.com') || requestUrl.includes('google-analytics.com') || requestUrl.includes('gtag/')) {
      return request.abort();
    }
    return request.continue();
  });

  const failedRequests = [];
  page.on('requestfailed', request => {
    if (/sentry|127\.0\.0\.1/.test(request.url())) {
      failedRequests.push(`${request.url()} :: ${(request.failure() && request.failure().errorText) || 'failed'}`);
    }
  });
  const sentryResponses = [];
  page.on('response', response => {
    if (/\/api\/\d+\/(store|envelope)/.test(response.url())) {
      sentryResponses.push(`${response.status()} ${response.url()}`);
    }
  });

  try {
    await page.goto(`http://127.0.0.1:${sitePort}/index.html`, { waitUntil: 'load', timeout: 45000 });

    const event = await waitFor(async () => {
      const state = await mockState();
      const found = state.events.find(item =>
        item.release === SOURCE_VERSION &&
        item.message && item.message.includes(marker));
      return found || null;
    }, { timeout: 30000, interval: 700, label: `Sentry event for ${marker}` });

    // Give the transport a moment to finish.
    await new Promise(resolve => setTimeout(resolve, 1000));
    return { event, pageErrors, consoleErrors, failedRequests, sentryResponses };
  } catch (err) {
    const diagnostics = [
      `marker=${marker}`,
      `pageErrors=${JSON.stringify(pageErrors.slice(0, 5))}`,
      `consoleErrors=${JSON.stringify(consoleErrors.slice(0, 5))}`,
      `failedRequests=${JSON.stringify(failedRequests.slice(0, 5))}`,
      `sentryResponses=${JSON.stringify(sentryResponses.slice(0, 5))}`,
    ].join(' | ');
    throw new Error(`${err.message} :: ${diagnostics}`);
  } finally {
    await page.close().catch(() => {});
  }
}

function patchApp(transform) {
  const current = fs.readFileSync(APP_JS, 'utf8');
  const next = transform(current);
  fs.writeFileSync(APP_JS, next);
  return next;
}

function lineNumberOf(text, substring) {
  const index = text.indexOf(substring);
  if (index === -1) {
    return null;
  }
  return text.slice(0, index).split('\n').length;
}

async function phasePublicBuildAndScope() {
  log('phase 1: empty-settings production build (public scope)');
  fs.rmSync(PUBLIC_DIR, { recursive: true, force: true });
  const { seconds } = await runProductionBuild('clean-empty', {});
  check('empty-settings production build within 75s', seconds <= 75, `${seconds.toFixed(1)}s`);

  const mapFiles = walkFiles(PUBLIC_DIR).filter(file => file.endsWith('.map'));
  check('deliverable public/ contains no .map files', mapFiles.length === 0, mapFiles.map(f => path.relative(PUBLIC_DIR, f)).join(', '));

  const appJsPath = path.join(PUBLIC_DIR, 'app.js');
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  const cssPath = path.join(PUBLIC_DIR, 'css', 'app.css');
  check('public/index.html exists', fs.existsSync(indexPath));
  check('public/app.js exists', fs.existsSync(appJsPath));
  check('public/css/app.css exists', fs.existsSync(cssPath));
  const fontCount = walkFiles(PUBLIC_DIR).filter(f => /\.(woff2?|ttf|eot)$/.test(f)).length;
  check('public ships fonts used by the homepage styles', fontCount >= 3, `${fontCount} font files`);

  const appJs = fs.readFileSync(appJsPath, 'utf8');
  check('app.js has no sourceMappingURL pointing at a map',
    !/sourceMappingURL=app\.js\.map/.test(appJs) &&
    !/\/[*#]\s*#?\s*sourceMappingURL=(?!data:)/.test(appJs),
    'hidden-source-map keeps map references out of the bundle');

  const css = fs.readFileSync(cssPath, 'utf8');
  check('static css/app.css has no sourceMappingURL', !/sourceMappingURL/.test(css));
  check('index.html references the local app.js and css/app.css',
    /src="app\.js"/.test(fs.readFileSync(indexPath, 'utf8')) &&
    /href="css\/app\.css"/.test(fs.readFileSync(indexPath, 'utf8')));

  // HTTP-level proof that map data is not readable from the published site.
  const server = await startStaticServer(PUBLIC_DIR);
  try {
    const mapResponse = await httpRequest('GET', `http://127.0.0.1:${server.port}/app.js.map`);
    check('GET /app.js.map from the publish site is 404', mapResponse.status === 404, `status ${mapResponse.status}`);
    const appResponse = await httpRequest('GET', `http://127.0.0.1:${server.port}/app.js`);
    check('GET /app.js from the publish site is 200', appResponse.status === 200, `status ${appResponse.status}`);
    const cssResponse = await httpRequest('GET', `http://127.0.0.1:${server.port}/css/app.css`);
    check('GET /css/app.css from the publish site is 200', cssResponse.status === 200, `status ${cssResponse.status}`);
  } finally {
    await server.close();
  }

  const publicManifest = buildManifest(PUBLIC_DIR);
  fs.writeFileSync(path.join(WORKDIR, 'manifest-public-clean.json'), JSON.stringify(publicManifest, null, 2));
  log(`public manifest: ${Object.keys(publicManifest).length} files`);
  return publicManifest;
}

async function phaseDevWatch(cleanManifest) {
  log('phase 2: dev server, watch edit and public immutability');
  const stateBefore = await mockState();
  check('mock has no uploads/events before dev phase',
    stateBefore.uploads.length === 0 && stateBefore.events.length === 0,
    `uploads=${stateBefore.uploads.length} events=${stateBefore.events.length}`);

  const devEnv = sanitizedEnv({ DEV_PORT: String(DEV_PORT) });
  const devChild = spawnManaged(npmCommand(), [ 'run', 'dev', '--workspace=example' ], { env: devEnv });
  const devLogPath = path.join(WORKDIR, 'dev.log');
  const devLogStream = fs.createWriteStream(devLogPath);
  devChild.stdout.on('data', chunk => devLogStream.write(chunk));
  devChild.stderr.on('data', chunk => devLogStream.write(chunk));

  try {
    const baseUrl = `http://127.0.0.1:${DEV_PORT}`;

    // Wait for the initial webpack compile + CopyWebpackPlugin emit, not just
    // for `serve` to answer (it lists an empty directory / redirects
    // /index.html before assets exist). Polling `/` and matching the demo
    // title distinguishes the emitted homepage from a directory listing.
    await waitFor(async () => {
      const res = await httpRequest('GET', `${baseUrl}/`).catch(() => null);
      return res && res.status === 200 && /postit-js modeler demo/.test(res.text) ? res : null;
    }, { timeout: 90000, interval: 1000, label: 'dev homepage emitted by initial compile' });
    check('dev server answers on its original address', true, baseUrl);

    const indexRes = await httpRequest('GET', `${baseUrl}/`);
    check('dev homepage is the example index', indexRes.status === 200 && /postit-js modeler demo/.test(indexRes.text));
    check('dev homepage references the dev app.js', /src="app\.js"/.test(indexRes.text));

    await waitFor(async () => {
      const res = await httpRequest('GET', `${baseUrl}/app.js`).catch(() => null);
      return res && res.status === 200 && /sourceMappingURL=app\.js\.map/.test(res.text) ? res : null;
    }, { timeout: 90000, interval: 1000, label: 'dev app.js with map reference' });
    const devAppRes = await httpRequest('GET', `${baseUrl}/app.js`);
    check('dev serves the development bundle with a sourceMappingURL',
      /sourceMappingURL=app\.js\.map/.test(devAppRes.text), `${devAppRes.text.length} bytes`);

    const mapRes = await waitFor(async () => {
      const res = await httpRequest('GET', `${baseUrl}/app.js.map`).catch(() => null);
      if (!res || res.status !== 200) {
        return null;
      }
      try {
        const parsed = JSON.parse(res.text);
        return parsed && parsed.version === 3 ? { res, parsed } : null;
      } catch (err) {
        return null;
      }
    }, { timeout: 30000, interval: 500, label: 'dev app.js.map readable' });
    const devMap = mapRes.parsed;
    check('dev serves a readable app.js.map', Boolean(devMap), `status ${mapRes.res.status}`);
    check('dev map locates the in-repo entry app/app.js',
      Boolean(devMap && devMap.sources.some(source => /app\/app\.js$/.test(source))),
      devMap ? devMap.sources.filter(source => /app\.js/.test(source)).join(', ') : 'no map');

    // Edit one spot of the new-board entry source.
    const devMarker = `REGRESSION_DEV_MARKER_${crypto.randomBytes(4).toString('hex')}`;
    const anchor = "  openNew.on('click', function() {\n    openBoard(emptyBoardXML);";
    const patched = patchApp(source => {
      if (!source.includes(anchor)) {
        throw new Error('dev patch anchor not found in app/app.js');
      }
      return source.replace(anchor,
        `  openNew.on('click', function() {\n    // ${devMarker} — watched new-board entry edit\n    openBoard(emptyBoardXML);`);
    });
    const markerLine = lineNumberOf(patched, devMarker);
    log(`inserted dev marker at app/app.js line ${markerLine}`);

    const updated = await waitFor(async () => {
      const res = await httpRequest('GET', `${baseUrl}/app.js`).catch(() => null);
      return res && res.status === 200 && res.text.includes(devMarker) ? res : null;
    }, { timeout: 45000, interval: 1000, label: 'watched rebuild serving the edited entry' });
    check('watch rebuild serves the edited new-board entry script', Boolean(updated), `marker ${devMarker}`);

    const updatedMapRes = await httpRequest('GET', `${baseUrl}/app.js.map`);
    const updatedMap = JSON.parse(updatedMapRes.text);
    const entryContent = (updatedMap.sourcesContent || [])[updatedMap.sources.findIndex(s => /app\/app\.js$/.test(s))] || '';
    check('the rebuilt dev map contains the edited entry source', entryContent.includes(devMarker),
      `map sourcesContent includes marker at line ${markerLine}`);

    // The publish directory must be byte-identical to the last production build.
    const manifestAfterDev = buildManifest(PUBLIC_DIR);
    const problems = diffManifest(cleanManifest, manifestAfterDev);
    check('example/public file list and bytes unchanged while dev runs and edits',
      problems.length === 0, problems.join('; ') || `${Object.keys(manifestAfterDev).length} files identical`);

    const stateAfterDev = await mockState();
    check('diagnostic endpoint received no development uploads or events',
      stateAfterDev.uploads.length === 0 && stateAfterDev.events.length === 0,
      `uploads=${stateAfterDev.uploads.length} events=${stateAfterDev.events.length}`);

    // Revert the dev edit and wait for the watcher to serve the original again.
    fs.writeFileSync(APP_JS, originalAppSource);
    await waitFor(async () => {
      const res = await httpRequest('GET', `${baseUrl}/app.js`).catch(() => null);
      return res && res.text && !res.text.includes(devMarker) ? true : null;
    }, { timeout: 45000, interval: 1000, label: 'watch rebuild after revert' });
    check('watch rebuild serves the reverted entry', true);

    return { devChild, devMarker };
  } finally {
    devLogStream.end();
  }
}

async function phaseTwoBuildsAndEvents(vendorPath) {
  log('phase 3: two same-version production builds, two published pages, two events');

  // Sentry 5.x validates the DSN key with \w+, so use a word-only key.
  const dsn = `http://regression_key@127.0.0.1:${mock.port}/${DSN_PROJECT}`;
  const uploadEnv = {
    SENTRY_DSN: dsn,
    SOURCE_VERSION,
    SENTRY_URL: `http://127.0.0.1:${mock.port}`,
    SENTRY_ORG: SENTRY_ORG,
    SENTRY_PROJECT: SENTRY_PROJECT,
    SENTRY_AUTH_TOKEN: SENTRY_TOKEN,
    SENTRY_PLUGIN_DEBUG: '0',
  };

  // ---- Build / publish / event for version 1 (original-style entry + marker) ----
  const v1Marker = 'REGRESSION_BOARD_STARTUP_ERROR_V1';
  const v1Token = crypto.randomBytes(4).toString('hex');
  const v1Message = `${v1Marker}_${v1Token}`;
  const bootstrapAnchor = '// bootstrapping\ninitSentry();\ninitGA();';
  const v1Patch = `// bootstrapping\ninitSentry();\n// ${v1Marker} ${v1Token} injected by terminal regression\n  throw new Error('${v1Message}');\ninitGA();`;

  patchApp(source => {
    if (!source.includes(bootstrapAnchor)) {
      throw new Error('bootstrap anchor not found for V1 patch');
    }
    return source.replace(bootstrapAnchor, v1Patch);
  });
  const v1Source = fs.readFileSync(APP_JS, 'utf8');
  const v1ExpectedLine = lineNumberOf(v1Source, `throw new Error('${v1Message}')`);
  const v1ThrowColumn = v1Source.split('\n')[v1ExpectedLine - 1].indexOf('throw') + 1;
  log(`V1 marker throw at app/app.js line ${v1ExpectedLine}, column ${v1ThrowColumn}`);

  await runProductionBuild('sentry-v1', uploadEnv);
  const v1MapBatch = await waitFor(async () => {
    const state = await mockState();
    const batches = state.uploads.filter(u => u.release === SOURCE_VERSION && u.files.some(f => f.name === 'app.js.map'));
    return batches.length ? batches[batches.length - 1] : null;
  }, { timeout: 90000, interval: 1000, label: 'V1 uploaded app.js.map batch' });
  await httpJson('POST', `http://127.0.0.1:${mock.port}/regression/label`, { batchId: v1MapBatch.id, label: 'v1-map' });
  log(`V1 map batch ${v1MapBatch.id}`);

  const v1Site = path.join(SITE_ROOT, 'v1');
  fs.rmSync(v1Site, { recursive: true, force: true });
  fs.cpSync(PUBLIC_DIR, v1Site, { recursive: true });
  const v1Server = await startStaticServer(v1Site);
  log(`V1 published snapshot on http://127.0.0.1:${v1Server.port}`);

  // ---- Build / publish / event for version 2 (modified entry, same release) ----
  fs.writeFileSync(APP_JS, originalAppSource);
  const v2Marker = 'REGRESSION_BOARD_STARTUP_ERROR_V2';
  const v2Token = crypto.randomBytes(4).toString('hex');
  const v2Message = `${v2Marker}_${v2Token}`;
  const v2Patch = `// bootstrapping\ninitSentry();\n// ${v2Marker} ${v2Token} modified board entry\n// extra source line shifts the throw to a distinct location\n  throw new Error('${v2Message}');\ninitGA();`;

  patchApp(source => source.replace(bootstrapAnchor, v2Patch));
  const v2Source = fs.readFileSync(APP_JS, 'utf8');
  const v2ExpectedLine = lineNumberOf(v2Source, `throw new Error('${v2Message}')`);
  const v2ThrowColumn = v2Source.split('\n')[v2ExpectedLine - 1].indexOf('throw') + 1;
  log(`V2 marker throw at app/app.js line ${v2ExpectedLine}, column ${v2ThrowColumn}`);
  check('V2 entry modification moves the error to a different source line',
    v2ExpectedLine !== v1ExpectedLine, `v1 line ${v1ExpectedLine} -> v2 line ${v2ExpectedLine}`);

  await runProductionBuild('sentry-v2', uploadEnv);
  const v2MapBatch = await waitFor(async () => {
    const state = await mockState();
    const batches = state.uploads.filter(u => u.release === SOURCE_VERSION && u.files.some(f => f.name === 'app.js.map'));

    // The V2 batch is the newest map batch; wait until there are at least two.
    return batches.length >= 2 ? batches[batches.length - 1] : null;
  }, { timeout: 90000, interval: 1000, label: 'V2 uploaded app.js.map batch' });
  await httpJson('POST', `http://127.0.0.1:${mock.port}/regression/label`, { batchId: v2MapBatch.id, label: 'v2-map' });
  log(`V2 map batch ${v2MapBatch.id}`);

  const v2Site = path.join(SITE_ROOT, 'v2');
  fs.rmSync(v2Site, { recursive: true, force: true });
  fs.cpSync(PUBLIC_DIR, v2Site, { recursive: true });
  const v2Server = await startStaticServer(v2Site);
  log(`V2 published snapshot on http://127.0.0.1:${v2Server.port}`);

  // Restore the fixed (marker-free) entry before driving the pages.
  fs.writeFileSync(APP_JS, originalAppSource);

  // ---- Real browser events from the old and new published pages ----
  await launchBrowser();
  const v1Drive = await driveBoardPage(v1Server.port, v1Message, vendorPath);
  check('old page delivered a canvas-startup error event to local Sentry',
    Boolean(v1Drive.event), v1Drive.pageErrors.join(' | ') || v1Message);
  check('V1 event retains the shared SOURCE_VERSION release',
    v1Drive.event && v1Drive.event.release === SOURCE_VERSION,
    v1Drive.event ? `release=${v1Drive.event.release}` : 'no event');

  const v2Drive = await driveBoardPage(v2Server.port, v2Message, vendorPath);
  check('new page delivered a canvas-startup error event to local Sentry',
    Boolean(v2Drive.event), v2Drive.pageErrors.join(' | ') || v2Message);
  check('V2 event retains the shared SOURCE_VERSION release',
    v2Drive.event && v2Drive.event.release === SOURCE_VERSION,
    v2Drive.event ? `release=${v2Drive.event.release}` : 'no event');

  // ---- Resolve each event with its own uploaded materials ----
  const v1Resolution = await mockResolve(v1MapBatch.id, v1Drive.event.id);
  const v2Resolution = await mockResolve(v2MapBatch.id, v2Drive.event.id);
  fs.writeFileSync(path.join(WORKDIR, 'resolve-v1.json'), JSON.stringify(v1Resolution, null, 2));
  fs.writeFileSync(path.join(WORKDIR, 'resolve-v2.json'), JSON.stringify(v2Resolution, null, 2));

  const findAppFrame = resolution => (resolution.frames || []).find(frame =>
    frame.resolved && /app\/app\.js$/.test(frame.resolved.source || ''));

  const v1Frame = findAppFrame(v1Resolution);
  const v2Frame = findAppFrame(v2Resolution);

  check('V1 event resolves through V1 map to repo file example/app/app.js',
    Boolean(v1Frame) && /app\/app\.js$/.test(v1Frame.resolved.source),
    v1Frame ? v1Frame.resolved.source : JSON.stringify(v1Resolution.error || 'no app frame'));
  check('V1 event resolves to the exact V1 marker line',
    v1Frame && v1Frame.resolved.line === v1ExpectedLine,
    v1Frame ? `resolved line ${v1Frame.resolved.line} col ${v1Frame.resolved.column} (expected ${v1ExpectedLine}:${v1ThrowColumn}) source=${(v1Frame.resolved.sourceLine || '').trim()}` : 'no frame');
  check('V1 resolved column points at the injected throw statement',
    v1Frame && v1Frame.resolved.column >= v1ThrowColumn &&
      v1Frame.resolved.sourceLine && v1Frame.resolved.sourceLine.includes(v1Marker),
    v1Frame ? `col ${v1Frame.resolved.column}; line: ${(v1Frame.resolved.sourceLine || '').trim()}` : 'no frame');

  check('V2 event resolves through V2 map to repo file example/app/app.js',
    Boolean(v2Frame) && /app\/app\.js$/.test(v2Frame.resolved.source),
    v2Frame ? v2Frame.resolved.source : JSON.stringify(v2Resolution.error || 'no app frame'));
  check('V2 event resolves to the exact V2 marker line',
    v2Frame && v2Frame.resolved.line === v2ExpectedLine,
    v2Frame ? `resolved line ${v2Frame.resolved.line} col ${v2Frame.resolved.column} (expected ${v2ExpectedLine}:${v2ThrowColumn}) source=${(v2Frame.resolved.sourceLine || '').trim()}` : 'no frame');
  check('V2 resolved column points at the modified throw statement',
    v2Frame && v2Frame.resolved.column >= v2ThrowColumn &&
      v2Frame.resolved.sourceLine && v2Frame.resolved.sourceLine.includes(v2Marker),
    v2Frame ? `col ${v2Frame.resolved.column}; line: ${(v2Frame.resolved.sourceLine || '').trim()}` : 'no frame');

  // Version correspondence: each event resolves exactly with its own batch;
  // cross-resolving with the other build's map must not reproduce the marker.
  const crossV1 = await mockResolve(v2MapBatch.id, v1Drive.event.id);
  const crossV2 = await mockResolve(v1MapBatch.id, v2Drive.event.id);
  const crossV1Frame = findAppFrame(crossV1);
  const crossV2Frame = findAppFrame(crossV2);
  check('V1 event does not resolve to the V2 marker through the V2 map',
    !crossV1Frame || !(crossV1Frame.resolved.sourceLine || '').includes(v1Marker) || crossV1Frame.resolved.line !== v1ExpectedLine,
    crossV1Frame ? `cross line ${crossV1Frame.resolved.line}: ${(crossV1Frame.resolved.sourceLine || '').trim()}` : 'no frame');
  check('V2 event does not resolve to the V2 marker through the V1 map',
    !crossV2Frame || !(crossV2Frame.resolved.sourceLine || '').includes(v2Marker) || crossV2Frame.resolved.line !== v2ExpectedLine,
    crossV2Frame ? `cross line ${crossV2Frame.resolved.line}: ${(crossV2Frame.resolved.sourceLine || '').trim()}` : 'no frame');

  const state = await mockState();
  fs.writeFileSync(path.join(WORKDIR, 'mock-state-final.json'), JSON.stringify(state, null, 2));
  return { v1Drive, v2Drive };
}

async function phaseFinalCleanBuild() {
  log('phase 4: restore the compliant empty-settings public build');
  fs.writeFileSync(APP_JS, originalAppSource);
  fs.rmSync(PUBLIC_DIR, { recursive: true, force: true });
  const { seconds } = await runProductionBuild('clean-final', {});
  const mapFiles = walkFiles(PUBLIC_DIR).filter(file => file.endsWith('.map'));
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  check('final empty-settings build is clean (no maps, no map references)',
    mapFiles.length === 0 && !/sourceMappingURL=app\.js\.map/.test(appJs),
    `build ${seconds.toFixed(1)}s, maps=${mapFiles.length}`);
  const finalManifest = buildManifest(PUBLIC_DIR);
  fs.writeFileSync(path.join(WORKDIR, 'manifest-public-final.json'), JSON.stringify(finalManifest, null, 2));
  return finalManifest;
}

async function main() {
  originalAppSource = fs.readFileSync(APP_JS, 'utf8');
  log(`repo root ${REPO_ROOT}`);
  log(`source version ${SOURCE_VERSION}; dev port ${DEV_PORT}`);

  const vendorPath = await ensureVendorSentry().catch(err => {
    log(`vendor Sentry unavailable (${err.message}); pages will use the CDN`);
    return null;
  });

  mock = await startMockSentry();
  check('local diagnostic Sentry mock is listening', Boolean(mock && mock.port), `port ${mock ? mock.port : '?'}`);
  log(`mock Sentry on http://127.0.0.1:${mock.port} (workdir ${MOCK_WORKDIR})`);

  let cleanManifest;
  try {
    cleanManifest = await phasePublicBuildAndScope();
  } catch (err) {
    check('phase 1 production build', false, err.message);
    throw err;
  }

  try {
    await phaseDevWatch(cleanManifest);
  } catch (err) {
    check('phase 2 dev/watch workflow', false, err.message);
    throw err;
  }

  try {
    await phaseTwoBuildsAndEvents(vendorPath);
  } catch (err) {
    check('phase 3 two-build Sentry scenario', false, err.message);
    throw err;
  }

  try {
    await phaseFinalCleanBuild();
  } catch (err) {
    check('phase 4 final clean build', false, err.message);
    throw err;
  }

  const failed = results.filter(result => !result.ok);
  const report = {
    finishedAt: new Date().toISOString(),
    sourceVersion: SOURCE_VERSION,
    checks: results,
    passed: results.length - failed.length,
    failed: failed.length,
  };
  fs.writeFileSync(path.join(WORKDIR, 'regression-report.json'), JSON.stringify(report, null, 2));
  console.log('\n================ regression summary ================');
  console.log(`passed ${report.passed}/${results.length}`);
  if (failed.length) {
    console.log('failed checks:');
    for (const item of failed) {
      console.log(`  - ${item.name}${item.detail ? `: ${item.detail}` : ''}`);
    }
    process.exitCode = 1;
  } else {
    console.log('ALL TERMINAL REGRESSION CHECKS PASSED');
  }
}

function restoreAppSource() {
  try {
    if (originalAppSource !== null && fs.existsSync(APP_JS)) {
      const current = fs.readFileSync(APP_JS, 'utf8');
      if (current !== originalAppSource) {
        fs.writeFileSync(APP_JS, originalAppSource);
        log('restored app/app.js to the fixed source');
      }
    }
  } catch (err) {
    console.error('restore app.js failed:', err.message);
  }
}

function cleanup() {
  restoreAppSource();
  for (const server of staticServers) {
    try { server.close(); } catch (err) { /* noop */ }
  }
  if (browser) {
    browser.close().catch(() => {});
  }
  for (const child of managedProcesses) {
    killProcessTree(child);
  }
}

async function shutdownAndExit(code) {
  restoreAppSource();
  try {
    if (browser) {
      await Promise.race([
        browser.close(),
        new Promise(resolve => setTimeout(resolve, 5000)),
      ]);
    }
  } catch (err) {

    // best effort
  }
  for (const server of staticServers) {
    try {

      // Do not await: keep-alive connections from the browser can delay the
      // close callback, and process.exit below reclaims the servers anyway.
      server.close();
    } catch (err) {

      // best effort
    }
  }
  for (const child of managedProcesses) {
    killProcessTree(child);
  }

  // Detached children were signalled above; exit without waiting on pipes.
  process.exit(code);
}

process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

main().then(() => {
  const failed = results.some(result => !result.ok);
  shutdownAndExit(failed ? 1 : 0);
}).catch(err => {
  console.error('[regression] fatal error:', err && err.stack ? err.stack : err);
  shutdownAndExit(1);
});
