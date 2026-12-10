'use strict';

/**
 * Local diagnostic Sentry endpoint for the postit-js example terminal
 * regression.
 *
 * It speaks just enough of the Sentry HTTP protocols used by this project:
 *
 *  - Browser SDK (Sentry 5.x UMD) store endpoint:
 *      POST /api/:projectId/store/
 *    DSN form: http(s)://<public-key>@<host>:<port>/<projectId>
 *    The auth header `X-Sentry-Auth` carries `sentry_key=<public-key>`.
 *
 *  - `@sentry/webpack-plugin` 2.x uploads via `@sentry/cli`:
 *      * release creation/finalization:
 *          POST /api/0/projects/:org/:project/releases/
 *      * classic release artefact upload (multipart):
 *          POST /api/0/projects/:org/:project/releases/:release/files/
 *      * modern artifact bundle upload (multipart zip):
 *          POST /api/0/organizations/:org/artifact-bundles/
 *
 * Every request is recorded under `<workdir>/requests/` and every uploaded
 * file is extracted/saved under `<workdir>/uploads/<batchId>/`.
 *
 * Control API (used by `run-regression.js`):
 *   GET  /regression/state                 -> recorded uploads and events
 *   POST /regression/resolve               -> { batchId, eventId } source-map
 *                                             resolution with the uploaded map
 *   POST /regression/label                 -> label an upload batch
 *   GET  /regression/health
 *
 * The server prints `MOCK_SENTRY_READY <port>` once listening.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let SourceMapConsumer;
try {

  // Hoisted by the workspace install at /workspace/node_modules.
  ({ SourceMapConsumer } = require('source-map'));
} catch (err) {
  SourceMapConsumer = null;
}

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const WORKDIR = argValue('--workdir', path.join(__dirname, '.work'));
const PORT = Number(argValue('--port', '0'));
const HOST = argValue('--host', '127.0.0.1');

const REQUESTS_DIR = path.join(WORKDIR, 'requests');
const UPLOADS_DIR = path.join(WORKDIR, 'uploads');
fs.mkdirSync(REQUESTS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const state = {
  startedAt: new Date().toISOString(),
  requests: [],
  uploads: [], // { id, label, kind, release, org, project, files: [{ name, size, path }], receivedAt }
  events: [], // { id, eventId, release, message, dsnProject, payload, frames, receivedAt }
};

let sequence = 0;
function nextId(prefix) {
  sequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${sequence}`;
}

function safeJsonParse(body) {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch (err) {
    return null;
  }
}

/**
 * Minimal multipart/form-data parser sufficient for sentry-cli uploads.
 * Returns { fields: {name: value}, files: [{ field, filename, contentType, data }] }.
 */
function parseMultipart(buffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!boundaryMatch) {
    return { fields: {}, files: [] };
  }
  const boundary = `--${boundaryMatch[1] || boundaryMatch[2].trim()}`;
  const fields = {};
  const files = [];

  let start = buffer.indexOf(boundary);
  if (start === -1) {
    return { fields, files };
  }
  start += boundary.length;

  for (;;) {

    // Skip CRLF after boundary.
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) {
      start += 2;
    }
    const headerEnd = buffer.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) {
      break;
    }
    const headers = buffer.slice(start, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextBoundary = buffer.indexOf(`\r\n${boundary}`, bodyStart);
    if (nextBoundary === -1) {
      break;
    }
    const body = buffer.slice(bodyStart, nextBoundary);

    const nameMatch = /name="([^"]*)"/i.exec(headers);
    const filenameMatch = /filename="([^"]*)"/i.exec(headers);
    const contentTypeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
    const fieldName = nameMatch ? nameMatch[1] : null;

    if (filenameMatch) {
      files.push({
        field: fieldName,
        filename: filenameMatch[1],
        contentType: contentTypeMatch ? contentTypeMatch[1].trim() : 'application/octet-stream',
        data: body,
      });
    } else if (fieldName) {
      fields[fieldName] = body.toString('utf8');
    }

    start = nextBoundary + 2 + boundary.length;

    // End of multipart: "--" follows the final boundary.
    if (buffer.slice(start, start + 2).toString() === '--') {
      break;
    }
  }

  return { fields, files };
}

function extractZipEntries(zipBuffer, targetDir) {

  // Use the system `unzip` when available; fall back to a tiny store/deflate
  // reader via Python is unnecessary in this environment (unzip exists).
  const zipPath = path.join(targetDir, 'bundle.zip');
  fs.writeFileSync(zipPath, zipBuffer);
  fs.mkdirSync(targetDir, { recursive: true });
  try {
    execFileSync('unzip', [ '-o', '-q', zipPath, '-d', targetDir ], { stdio: 'ignore' });
  } catch (err) {

    // Keep the zip around for inspection even if extraction fails.
  }
  fs.rmSync(zipPath, { force: true });
  return listFilesRecursive(targetDir);
}

function listFilesRecursive(rootDir, base = rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) {
    return out;
  }
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base));
    } else {
      out.push({
        name: path.relative(base, full).split(path.sep).join('/'),
        size: fs.statSync(full).size,
        path: full,
      });
    }
  }
  return out;
}

function saveUploadBatch({ kind, release, org, project, rawBody, contentType, url }) {
  const id = nextId('upload');
  const batchDir = path.join(UPLOADS_DIR, id);
  fs.mkdirSync(batchDir, { recursive: true });

  const recorded = {
    id,
    label: null,
    kind,
    release: release || null,
    org: org || null,
    project: project || null,
    url,
    receivedAt: new Date().toISOString(),
    files: [],
  };

  const isMultipart = /multipart\/form-data/i.test(contentType || '');

  if (isMultipart) {
    const { fields, files } = parseMultipart(rawBody, contentType);

    // Some sentry-cli versions send the artefact bundle as a zip in a field
    // named `artifact_bundle`; classic uploads send individual `file` parts.
    for (const file of files) {
      const safeName = path.basename(file.filename || file.field || 'upload.bin');
      const destPath = path.join(batchDir, safeName);
      fs.writeFileSync(destPath, file.data);
      recorded.files.push({ name: safeName, size: file.data.length, path: destPath, field: file.field });

      if (safeName.endsWith('.zip')) {
        const extracted = extractZipEntries(file.data, path.join(batchDir, 'extracted'));
        for (const f of extracted) {
          recorded.files.push({ name: `zip:${f.name}`, size: f.size, path: f.path });
        }
      }
    }

    for (const [ key, value ] of Object.entries(fields)) {
      if (key === 'artifact_bundle' || key === 'zip') {

        // already handled as a file part when it has a filename
        continue;
      }
      recorded[`field_${key}`] = value;
    }
  } else if (rawBody && rawBody.length) {
    const destPath = path.join(batchDir, 'body.bin');
    fs.writeFileSync(destPath, rawBody);
    recorded.files.push({ name: 'body.bin', size: rawBody.length, path: destPath });

    // Artifact bundle endpoints sometimes receive the raw zip body.
    if (rawBody.slice(0, 2).toString('latin1') === 'PK') {
      const extracted = extractZipEntries(rawBody, path.join(batchDir, 'extracted'));
      for (const f of extracted) {
        recorded.files.push({ name: `zip:${f.name}`, size: f.size, path: f.path });
      }
    }
  }

  state.uploads.push(recorded);
  return recorded;
}

function extractFrames(payload) {
  const frames = [];
  const exception = payload && payload.exception;
  if (exception && Array.isArray(exception.values)) {
    for (const value of exception.values) {
      const stacktrace = value.stacktrace || (value.mechanism && value.mechanism.data && value.mechanism.data.stacktrace);
      if (stacktrace && Array.isArray(stacktrace.frames)) {
        frames.push(...stacktrace.frames);
      }
    }
  }
  if (payload && payload.stacktrace && Array.isArray(payload.stacktrace.frames)) {
    frames.push(...payload.stacktrace.frames);
  }
  return frames;
}

function recordEvent({ payload, url, dsnProject }) {
  const id = nextId('event');
  const frames = extractFrames(payload).map(frame => ({
    filename: frame.filename || null,
    abs_path: frame.abs_path || null,
    function: frame.function || null,
    module: frame.module || null,
    lineno: frame.lineno || frame.line || null,
    colno: frame.colno || frame.column || null,
    pre_context: frame.pre_context || null,
    context_line: frame.context_line || null,
    post_context: frame.post_context || null,
  }));

  const event = {
    id,
    eventId: payload.event_id || null,
    release: payload.release || null,
    environment: payload.environment || null,
    message: payload.message || (payload.exception && payload.exception.values && payload.exception.values[0] && payload.exception.values[0].value) || null,
    dsnProject: dsnProject || null,
    url,
    receivedAt: new Date().toISOString(),
    frames,
    payload,
  };
  state.events.push(event);
  fs.writeFileSync(path.join(REQUESTS_DIR, `${id}-event.json`), JSON.stringify(payload, null, 2));
  return event;
}

function normalizeSource(source) {
  if (!source) {
    return null;
  }
  return source
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^file:\/\//, '')
    .replace(/^\.\//, '')
    .replace(/\\/g, '/');
}

function findSourceIndex(mapJson, source) {
  if (!source || !Array.isArray(mapJson.sources)) {
    return -1;
  }
  const exact = mapJson.sources.indexOf(source);
  if (exact !== -1) {
    return exact;
  }
  const normalized = normalizeSource(source);
  return mapJson.sources.findIndex(entry => normalizeSource(entry) === normalized);
}

function findMapForBatch(batch) {

  // Prefer an uploaded `app.js.map`, then any `*.js.map` (including maps
  // extracted from an artifact bundle zip).
  const candidates = batch.files
    .filter(f => /\.js\.map$/.test(f.name) || /\.map$/.test(f.name))
    .map(f => f.path);
  const appMap = candidates.find(p => /(^|\/)app\.js\.map$/.test(p));
  return appMap || candidates[0] || null;
}

function resolveWithBatch(batchId, eventId) {
  const batch = state.uploads.find(u => u.id === batchId);
  const event = state.events.find(e => e.id === eventId);
  if (!batch) {
    return { ok: false, error: `unknown upload batch ${batchId}` };
  }
  if (!event) {
    return { ok: false, error: `unknown event ${eventId}` };
  }
  if (!SourceMapConsumer) {
    return { ok: false, error: 'source-map library unavailable' };
  }

  const mapPath = findMapForBatch(batch);
  if (!mapPath) {
    return { ok: false, error: `no source map in batch ${batchId}`, batchFiles: batch.files.map(f => f.name) };
  }

  const mapJson = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const consumer = new SourceMapConsumer(mapJson);

  const resolvedFrames = event.frames.map(frame => {
    const targetLine = Number(frame.lineno);
    const targetColumn = Number(frame.colno || 0);
    const position = consumer.originalPositionFor({
      line: targetLine,
      column: targetColumn - 1, // Sentry columns are 1-based; source-map expects 0-based
    });
    let sourceLine = null;
    if (position.source && mapJson.sourcesContent) {
      const sourceIndex = findSourceIndex(mapJson, position.source);
      if (sourceIndex !== -1 && typeof mapJson.sourcesContent[sourceIndex] === 'string') {
        const lines = mapJson.sourcesContent[sourceIndex].split('\n');
        sourceLine = lines[position.line - 1] || null;
      }
    }
    return {
      from: { filename: frame.filename, lineno: frame.lineno, colno: frame.colno },
      resolved: {
        source: normalizeSource(position.source),
        rawSource: position.source,
        line: position.line,
        column: position.column === null || position.column === undefined ? null : position.column + 1, // report 1-based column like Sentry
        name: position.name,
        sourceLine,
      },
    };
  });

  // source-map 0.6's synchronous Consumer has no destroy() method.
  if (typeof consumer.destroy === 'function') {
    consumer.destroy();
  }
  return { ok: true, mapPath, mapSources: mapJson.sources.map(normalizeSource), frames: resolvedFrames };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 256 * 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;
  const contentType = req.headers['content-type'] || '';
  const body = await readBody(req).catch(() => Buffer.alloc(0));

  const requestRecord = {
    id: nextId('req'),
    method: req.method,
    url: req.url,
    path: pathname,
    headers: req.headers,
    bodyBytes: body.length,
    receivedAt: new Date().toISOString(),
  };
  state.requests.push(requestRecord);

  // Persist raw traffic for debugging (bodies that are not huge).
  try {
    fs.writeFileSync(
      path.join(REQUESTS_DIR, `${requestRecord.id}-${req.method.toLowerCase()}-${pathname.replace(/[^a-z0-9]+/gi, '_').slice(0, 120)}.bin`),
      body
    );
  } catch (err) {

    // ignore recording failures
  }

  const sendJson = (status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(payload));
  };

  try {

    // ---- regression control API ----
    if (pathname === '/regression/health') {
      return sendJson(200, { ok: true, port: server.address().port });
    }

    if (pathname === '/regression/state' && req.method === 'GET') {
      return sendJson(200, {
        ok: true,
        uploads: state.uploads.map(u => ({ ...u, files: u.files.map(f => ({ name: f.name, size: f.size })) })),
        events: state.events.map(e => ({
          id: e.id, eventId: e.eventId, release: e.release, message: e.message,
          dsnProject: e.dsnProject, receivedAt: e.receivedAt, frames: e.frames,
        })),
        requestCount: state.requests.length,
      });
    }

    if (pathname === '/regression/label' && req.method === 'POST') {
      const payload = safeJsonParse(body) || {};
      const batch = state.uploads.find(u => u.id === payload.batchId);
      if (!batch) {
        return sendJson(404, { ok: false, error: 'unknown batch' });
      }
      batch.label = payload.label || null;
      return sendJson(200, { ok: true, batch });
    }

    if (pathname === '/regression/resolve' && req.method === 'POST') {
      const payload = safeJsonParse(body) || {};
      return sendJson(200, resolveWithBatch(payload.batchId, payload.eventId));
    }

    // CORS preflight from the browser page.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': '*',
      });
      return res.end();
    }

    // ---- Sentry event ingestion (browser SDK store + envelope) ----
    const storeMatch = /^\/api\/(\d+)\/store\/?$/.exec(pathname);
    const envelopeMatch = /^\/api\/(\d+)\/envelope\/?$/.exec(pathname);
    if (storeMatch && req.method === 'POST') {
      const payload = safeJsonParse(body);
      if (payload) {
        recordEvent({ payload, url: req.url, dsnProject: storeMatch[1] });
      }

      // Sentry store API acknowledges with the event id.
      return sendJson(200, { id: payload && payload.event_id ? payload.event_id : nextId('evt') });
    }

    if (envelopeMatch && req.method === 'POST') {

      // Envelope format: headers line, newline, item headers, newline, item
      // payload, newline ... We only need the embedded event JSON(s).
      const text = body.toString('utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line && line.startsWith('{') && line.includes('"exception"') === false && /^\{"event_id"/.test(line)) {
          const payload = safeJsonParse(Buffer.from(line));
          if (payload) {
            recordEvent({ payload, url: req.url, dsnProject: envelopeMatch[1] });
          }
        }
        if (line && line.includes('"exception"') && line.trim().startsWith('{')) {
          const payload = safeJsonParse(Buffer.from(line));
          if (payload) {
            recordEvent({ payload, url: req.url, dsnProject: envelopeMatch[1] });
          }
        }
      }
      return sendJson(200, { id: nextId('evt') });
    }

    // ---- Sentry release / source-map upload API ----
    // sentry-cli probes the chunk-upload capability first. We deliberately
    // answer 404 so it falls back to the classic multipart release-files
    // upload, which preserves the original `app.js` / `app.js.map` names and
    // is the protocol the terminal regression resolves events against.
    const chunkUploadMatch = /^\/api\/0\/organizations\/([^/]+)\/chunk-upload\/?$/.exec(pathname);
    if (chunkUploadMatch && req.method === 'GET') {
      res.writeHead(404, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      return res.end(JSON.stringify({ detail: 'chunk upload not supported by this diagnostic endpoint' }));
    }

    const releaseFilesListMatch = /^\/api\/0\/projects\/([^/]+)\/([^/]+)\/releases\/([^/]+)\/files\/?$/.exec(pathname);
    if (releaseFilesListMatch && req.method === 'GET') {

      // Dedupe/checksum listing; an empty array tells the CLI to upload all
      // artefacts. `checksum` query parameters identify already known blobs.
      return sendJson(200, []);
    }

    const releaseFilesMatch = /^\/api\/0\/projects\/([^/]+)\/([^/]+)\/releases\/([^/]+)\/files\/?$/.exec(pathname);
    if (releaseFilesMatch && req.method === 'POST') {
      const [ , org, project, release ] = releaseFilesMatch;
      const batch = saveUploadBatch({ kind: 'release-files', release: decodeURIComponent(release), org, project, rawBody: body, contentType, url: req.url });

      // sentry-cli uploads one artefact per multipart request and parses the
      // ReleaseFile-shaped acknowledgement.
      const uploaded = batch.files.find(f => !f.name.startsWith('zip:')) || batch.files[0];
      return sendJson(201, {
        id: nextId('file'),
        name: batch.field_name || (uploaded ? uploaded.name : 'app.js'),
        sha1: '0'.repeat(40),
        size: uploaded ? uploaded.size : body.length,
        headers: {},
      });
    }

    const releaseMatch = /^\/api\/0\/projects\/([^/]+)\/([^/]+)\/releases\/?$/.exec(pathname);
    if (releaseMatch && (req.method === 'POST' || req.method === 'PUT')) {
      const [ , org, project ] = releaseMatch;
      const payload = safeJsonParse(body) || {};
      const version = payload.version || payload.name || null;
      return sendJson(200, {
        id: nextId('rel'),
        version,
        shortVersion: version,
        dateCreated: new Date().toISOString(),
        dateReleased: new Date().toISOString(),
        dateStarted: new Date().toISOString(),
        project: { slug: project, name: project },
        projects: [ { slug: project, name: project } ],
        organization: { slug: org, name: org },
        commit: null,
        url: null,
      });
    }

    const releaseFinalizeMatch = /^\/api\/0\/projects\/([^/]+)\/([^/]+)\/releases\/([^/]+)\/?$/.exec(pathname);
    if (releaseFinalizeMatch && req.method === 'PUT') {
      const [ , org, project, release ] = releaseFinalizeMatch;
      return sendJson(200, {
        id: nextId('rel'),
        version: decodeURIComponent(release),
        shortVersion: decodeURIComponent(release),
        dateCreated: new Date().toISOString(),
        dateReleased: new Date().toISOString(),
        project: { slug: project, name: project },
        projects: [ { slug: project, name: project } ],
        organization: { slug: org, name: org },
      });
    }

    const artifactBundlesMatch = /^\/api\/0\/organizations\/([^/]+)\/artifact-bundles\/?$/.exec(pathname);
    if (artifactBundlesMatch && req.method === 'POST') {
      const [ , org ] = artifactBundlesMatch;
      const batch = saveUploadBatch({ kind: 'artifact-bundle', release: url.searchParams.get('release') || null, org, project: null, rawBody: body, contentType, url: req.url });

      // Artifact bundle upload response: the bundle id and associated URLs.
      return sendJson(200, { id: batch.id, bundleId: batch.id, fileCount: batch.files.length });
    }

    // sentry-cli may probe organization/project endpoints or chunk uploads.
    const orgMatch = /^\/api\/0\/organizations\/([^/]+)\/?$/.exec(pathname);
    if (orgMatch) {
      return sendJson(200, { slug: orgMatch[1], name: orgMatch[1] });
    }

    const projectMatch = /^\/api\/0\/projects\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
    if (projectMatch) {
      return sendJson(200, { slug: projectMatch[2], name: projectMatch[2], organization: { slug: projectMatch[1] } });
    }

    if (pathname === '/api/0/' || pathname === '/api/0') {
      return sendJson(200, { auth: { scopes: [ 'project:releases', 'org:read' ] } });
    }

    // Generic success for any other Sentry API call so the CLI flow can be
    // observed end-to-end; the raw request is still recorded above.
    if (pathname.startsWith('/api/')) {
      return sendJson(200, { ok: true, recorded: requestRecord.id });
    }

    // Serve a tiny status page for browser health checks.
    if (pathname === '/' || pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('mock-sentry ok');
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found', path: pathname }));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
});

server.listen(PORT, HOST, () => {
  const actualPort = server.address().port;
  console.log(`MOCK_SENTRY_READY ${actualPort}`);
  console.log(`MOCK_SENTRY_WORKDIR ${WORKDIR}`);
  if (process.send) {
    process.send({ type: 'ready', port: actualPort, workdir: WORKDIR });
  }
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
