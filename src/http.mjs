import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import { RequestError } from './errors.mjs';
import { parseJsonl } from './intake.mjs';
import { bugBrief } from './brief.mjs';

const files = new Map([
  ['/', ['../public/index.html', 'text/html; charset=utf-8']],
  ['/desk.css', ['../public/desk.css', 'text/css; charset=utf-8']],
  ['/desk.mjs', ['../public/desk.mjs', 'text/javascript; charset=utf-8']],
  ['/sample.jsonl', ['../examples/conversations.jsonl', 'text/plain; charset=utf-8']],
]);
const securityHeaders = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function send(response, status, content, type, headers = {}) {
  response.writeHead(status, { ...securityHeaders, 'content-type': type, ...headers });
  response.end(content);
}

function json(response, status, value) {
  send(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

async function readBody(request, limit, type) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) {
    throw new RequestError(415, 'Use ' + type);
  }
  if (Number(request.headers['content-length']) > limit) throw new RequestError(413, 'Request body exceeds the import limit');
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, 'Request body exceeds the import limit');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new RequestError(422, 'Use a UTF-8 file');
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestError(422, 'Invalid JSON body');
  }
}

function query(params, key) {
  return params.get(key) ?? undefined;
}

function incidentQuery(params) {
  return Object.fromEntries(['category', 'severity', 'channel', 'promptVersion']
    .map((key) => [key, query(params, key)]));
}

function idFrom(match) {
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id < 1) throw new RequestError(404, 'Conversation not found');
  return id;
}

export function createDeskServer(store, { onError = console.error } = {}) {
  return createServer({
    requestTimeout: 20000,
    headersTimeout: 10000,
  }, async (request, response) => {
    try {
      const host = request.headers.host;
      if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host ?? '')) {
        throw new RequestError(403, 'Use the local server address');
      }
      const origin = 'http://' + host;
      const url = new URL(request.url, origin);
      if (url.origin !== origin ||
          (request.method === 'POST' && request.headers.origin && request.headers.origin !== origin)) {
        throw new RequestError(403, 'Cross-origin requests are disabled');
      }
      if (request.method === 'GET') {
        const asset = files.get(url.pathname);
        if (asset) {
          const [file, type] = asset;
          return send(response, 200, await readFile(new URL(file, import.meta.url)), type);
        }
        if (url.pathname === '/api/queue') {
          const values = url.searchParams;
          const limit = query(values, 'limit');
          const items = store.queue({
            status: query(values, 'status'), channel: query(values, 'channel'),
            order: query(values, 'order'), limit: limit === undefined ? undefined : Number(limit),
          });
          return json(response, 200, { items });
        }
        if (url.pathname === '/api/metrics') return json(response, 200, { rows: store.metrics() });
        if (url.pathname === '/api/incidents') {
          return json(response, 200, { items: store.incidents(incidentQuery(url.searchParams)) });
        }
        if (url.pathname === '/api/incidents/cases.jsonl') {
          const cases = store.reviewedCases(incidentQuery(url.searchParams));
          response.writeHead(200, { ...securityHeaders,
            'content-type': 'application/x-ndjson; charset=utf-8',
            'content-disposition': 'attachment; filename="support-qa-failures.jsonl"',
          });
          await pipeline(cases.map((item) => JSON.stringify(item) + '\n'), response);
          return;
        }
        if (url.pathname === '/api/incidents/export') {
          const report = store.exportIncident(incidentQuery(url.searchParams));
          return send(response, 200, bugBrief(report), 'text/markdown; charset=utf-8',
            { 'content-disposition': 'attachment; filename="support-qa-incident.md"' });
        }
        const match = /^\/api\/conversations\/(\d+)$/.exec(url.pathname);
        if (match) return json(response, 200, store.detail(idFrom(match)));
      }
      if (request.method === 'POST') {
        if (url.pathname === '/api/import') {
          const records = parseJsonl(await readBody(request, 2 * 1024 * 1024, 'text/plain'));
          return json(response, 200, store.importRecords(records));
        }
        const match = /^\/api\/conversations\/(\d+)\/review$/.exec(url.pathname);
        if (match) {
          const input = parseJson(await readBody(request, 16 * 1024, 'application/json'));
          return json(response, 200, store.saveReview(idFrom(match), input));
        }
      }
      throw new RequestError(404, 'Not found');
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof RequestError) {
        if (error.status === 413) response.setHeader('connection', 'close');
        return json(response, error.status, { error: error.message });
      }
      onError(error);
      return json(response, 500, { error: 'Support QA Desk could not complete the request' });
    }
  });
}
