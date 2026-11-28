import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { injectReviewWidget } from '../preview/package.mjs';
import { ReviewStore } from './store.mjs';
import {
  commentOperation, configuredOrigin, configuredPreviews, configuredReview, HttpError,
  id, pilot, proposalFor, record, scope,
} from './validation.mjs';

const api = '/__review/api';
const health = '/__review/health';
const previewMethods = new Map([
  [`${api}/session`, ['GET']],
  [`${api}/comments`, ['GET', 'POST']],
]);
const cookieName = 'uxfb_review_session';
const maxBody = 32 * 1024;
const assets = new Map([
  ['/__review/inbox', ['../pages/inbox.html', 'text/html']],
  ['/__review/review.css', ['../pages/review.css', 'text/css']],
  ['/__review/inbox.js', ['../pages/inbox.js', 'text/javascript']],
  ['/__review/widget.js', ['../widget/widget.js', 'text/javascript']],
  ['/__review/content.js', ['../../chrome-extension/scripts/content.js', 'text/javascript']],
  ['/__review/content.css', ['../../chrome-extension/styles/content.css', 'text/css']],
]);
const previewAssets = new Set(['/__review/widget.js', '/__review/content.js', '/__review/content.css']);
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; " +
    "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function databasePath(environment) {
  return environment.REVIEW_DB || fileURLToPath(new URL('../../.review-local/pilot.sqlite', import.meta.url));
}

function send(response, status, type, body, headers = {}) {
  response.writeHead(status, { ...securityHeaders, 'Content-Type': `${type}; charset=utf-8`, ...headers });
  response.end(body);
}

function sendJson(response, status, body, headers) {
  send(response, status, 'application/json', JSON.stringify(body), headers);
}

function sessionCookie(token, age, secure) {
  return `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}` +
    (secure ? '; Secure' : '');
}

function getSession(request) {
  const prefix = `${cookieName}=`;
  const cookie = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return cookie?.slice(prefix.length);
}

function reviewSettings(environment, origin = environment.REVIEW_ORIGIN) {
  const legacy = configuredReview(environment);
  const expectedOrigin = configuredOrigin(origin);
  const previews = configuredPreviews(environment.REVIEW_PREVIEWS, expectedOrigin, legacy);
  const review = environment.REVIEW_PREVIEWS === undefined
    ? legacy : previews.find((preview) => preview.origin === expectedOrigin.origin) ?? previews[0];
  const bind = environment.REVIEW_BIND ?? '127.0.0.1';
  if (review !== pilot && !expectedOrigin) {
    throw new Error('Set an HTTPS REVIEW_ORIGIN for the configured review screen.');
  }
  const mockScope = Object.keys(pilot).every((key) => review[key] === pilot[key]);
  if (bind !== '127.0.0.1' && (bind !== '0.0.0.0' || !expectedOrigin || mockScope)) {
    throw new Error('REVIEW_BIND=0.0.0.0 requires an HTTPS REVIEW_ORIGIN and a deployed review screen.');
  }
  return { review, previews, expectedOrigin, bind };
}

function requestOrigin(request, expectedOrigin) {
  if (expectedOrigin) {
    if (request.headers.host !== expectedOrigin.host) {
      throw new HttpError(400, 'Use the configured review address.');
    }
    return expectedOrigin.origin;
  }
  const port = request.socket.localPort;
  const defaultPort = port === 80 ? '' : `:${port}`;
  const origins = [`127.0.0.1${defaultPort}`, `localhost${defaultPort}`];
  if (!origins.includes(request.headers.host)) {
    throw new HttpError(400, 'Use the local review address.');
  }
  return `http://${request.headers.host}`;
}

function previewCors(request, response, pathname, origin, previews) {
  const methods = previewMethods.get(pathname);
  if (!methods) return false;
  response.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  const source = request.headers.origin;
  if (!source || source === origin) return false;
  if (!previews.some((preview) => preview.origin === source)) {
    throw new HttpError(403, 'Open this action from the review page.');
  }

  if (request.method === 'OPTIONS') {
    const method = request.headers['access-control-request-method'];
    const headers = request.headers['access-control-request-headers'];
    if (!methods.includes(method) || (headers && headers.toLowerCase().trim() !== 'content-type')) {
      throw new HttpError(403, 'This preview request is not allowed.');
    }
    response.writeHead(204, {
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': source,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': methods.join(', '),
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    response.end();
    return true;
  }

  if (!methods.includes(request.method)) throw new HttpError(403, 'This preview request is not allowed.');
  response.setHeader('Access-Control-Allow-Origin', source);
  response.setHeader('Access-Control-Allow-Credentials', 'true');
  return false;
}

function selectPreview(previews, project) {
  const preview = previews.find((entry) => entry.project === project);
  if (!preview) throw new HttpError(404, 'Review page not found.');
  return preview;
}

function commentPreview(previews, searchParams, source, origin) {
  const preview = selectPreview(previews, searchParams.get('project'));
  if (source && source !== preview.origin && source !== origin) {
    throw new HttpError(403, 'Open this action from the review page.');
  }
  return preview;
}

function readyComments(store, previews, searchParams) {
  const project = searchParams.get('project');
  const page = searchParams.get('page');
  if (project === null && page !== null) throw new HttpError(404, 'Review page not found.');
  const selected = project === null ? previews : [selectPreview(previews, project)];
  return selected.flatMap((preview) => store.ready(scope(preview, preview.project, page, { optionalPage: true })))
    .sort((first, second) => first.updatedAt.localeCompare(second.updatedAt) || first.number - second.number);
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Send an application/json request.');
  }
  if (Number(request.headers['content-length']) > maxBody) {
    request.resume();
    throw new HttpError(413, 'Request is too large.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) {
      request.resume();
      throw new HttpError(413, 'Request is too large.');
    }
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
  return record(data);
}

function identity(store, token, role) {
  const user = store.identity(token);
  if (!user) throw new HttpError(401, 'Sign in to the review pilot.');
  if (role && user.role !== role) {
    throw new HttpError(403, 'Only reviewers can queue feedback for AI.');
  }
  return user;
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function authenticateHarness(request, harnessDigest) {
  if (!harnessDigest) throw new HttpError(503, 'Configure the review harness token on the server.');
  const authorization = request.headers.authorization ?? '';
  if (!authorization.startsWith('Bearer ') ||
      !timingSafeEqual(digest(authorization.slice(7)), harnessDigest)) {
    throw new HttpError(401, 'A valid review harness token is required.');
  }
}

async function servePage(response, pathname, review) {
  if (review === pilot && pathname === '/') {
    send(response, 302, 'text/plain', '', { Location: pilot.page });
    return;
  }
  const mockPage = review === pilot && pathname === pilot.page;
  const asset = mockPage ? ['../pages/cx.html', 'text/html'] : assets.get(pathname);
  if (!asset) throw new HttpError(404, 'Page not found.');
  const [path, type] = asset;
  let content = await readFile(new URL(path, import.meta.url), 'utf8');
  if (mockPage) {
    content = injectReviewWidget(content, review);
  } else if (pathname === '/__review/inbox') {
    // Scope validation restricts these values to HTML-attribute-safe characters.
    content = content.replaceAll('__REVIEW_PROJECT__', review.project).replaceAll('__REVIEW_PAGE__', review.page);
  }
  send(response, 200, type, content);
}

async function handleRequest(request, response, store, harnessDigest, { review, previews, expectedOrigin }) {
  if (request.method === 'GET' && request.url === health) {
    sendJson(response, 200, { status: 'ok' });
    return;
  }
  if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')) {
    throw new HttpError(400, 'Invalid request path.');
  }
  const url = new URL(request.url, expectedOrigin ?? 'http://localhost');
  const { pathname, searchParams } = url;
  const method = request.method;
  if (method === 'GET' && previewAssets.has(pathname) &&
      previews.some((preview) => preview.origin === 'https://' + request.headers.host)) {
    await servePage(response, pathname, review);
    return;
  }
  const origin = requestOrigin(request, expectedOrigin);
  const source = request.headers.origin;
  if (previewCors(request, response, pathname, origin, previews)) return;

  if (method === 'GET' && !pathname.startsWith(`${api}/`)) {
    await servePage(response, pathname, review);
    return;
  }

  if (pathname.startsWith(`${api}/harness/`)) {
    authenticateHarness(request, harnessDigest);
    if (method === 'GET' && pathname === `${api}/harness/ready`) {
      sendJson(response, 200, { comments: readyComments(store, previews, searchParams) });
      return;
    }
    if (method === 'POST' && pathname === `${api}/harness/proposal`) {
      const data = await readJson(request);
      if (typeof data.expectedUpdatedAt !== 'string' || data.expectedUpdatedAt.length > 64) {
        throw new HttpError(400, 'Include the updatedAt value from the harness queue.');
      }
      const comment = store.recordProposal(
        scope(selectPreview(previews, data.project), data.project, data.page),
        id(data.id), data.expectedUpdatedAt, proposalFor(data),
      );
      sendJson(response, 200, { comment });
      return;
    }
    throw new HttpError(404, 'Harness route not found.');
  }

  if (method === 'GET' && pathname === `${api}/previews`) {
    sendJson(response, 200, { previews: previews.map((entry) => ({
      origin: entry.origin ?? origin, project: entry.project, page: entry.page, prefix: entry.prefix,
    })) });
    return;
  }
  const token = getSession(request);
  if (method === 'GET' && pathname === `${api}/session`) {
    const session = store.session(token, { renew: true });
    if (!session) throw new HttpError(401, 'Sign in to the review pilot.');
    const cookie = sessionCookie(token, session.maxAge, Boolean(expectedOrigin));
    sendJson(response, 200, { user: session.user }, { 'Set-Cookie': cookie });
    return;
  }
  if (method === 'GET' && pathname === `${api}/comments`) {
    identity(store, token);
    const preview = commentPreview(previews, searchParams, source, origin);
    const page = searchParams.get('page');
    const selection = scope(preview, preview.project, page, { optionalPage: true });
    sendJson(response, 200, { comments: store.list(selection, { newestFirst: page === null }) });
    return;
  }

  if (method !== 'POST') throw new HttpError(404, 'Review route not found.');
  if (source !== origin && !(pathname === `${api}/comments` &&
      previews.some((preview) => preview.origin === source))) {
    throw new HttpError(403, 'Open this action from the review page.');
  }
  if (pathname === `${api}/sign-in`) {
    const data = await readJson(request);
    const { user, session, maxAge } = store.redeemInvite(data.token);
    store.signOut(token);
    sendJson(response, 200, { user }, { 'Set-Cookie': sessionCookie(session, maxAge, Boolean(expectedOrigin)) });
    return;
  }
  if (pathname === `${api}/sign-out`) {
    await readJson(request);
    store.signOut(token);
    sendJson(response, 200, { success: true }, { 'Set-Cookie': sessionCookie('', 0, Boolean(expectedOrigin)) });
    return;
  }
  if (pathname === `${api}/comments`) {
    const user = identity(store, token);
    const preview = commentPreview(previews, searchParams, source, origin);
    if (preview.origin && source !== preview.origin) throw new HttpError(403, 'Open this action from the review page.');
    const selection = scope(preview, preview.project, searchParams.get('page'));
    const screen = selection.page === preview.page ? preview.screen : preview.defaultScreen;
    const operation = commentOperation({ screen, revision: preview.revision }, await readJson(request));
    sendJson(response, 200, { comments: store.mutate(selection, operation, user) });
    return;
  }
  if (pathname === `${api}/ready`) {
    identity(store, token, 'reviewer');
    const data = await readJson(request);
    const comment = store.markReady(scope(selectPreview(previews, data.project), data.project, data.page), id(data.id));
    sendJson(response, 200, { comment });
    return;
  }
  throw new HttpError(404, 'Review route not found.');
}

export function createReviewServer({ environment = process.env, dbPath = databasePath(environment),
  harnessToken = environment.REVIEW_HARNESS_TOKEN, origin = environment.REVIEW_ORIGIN } = {}) {
  if (harnessToken && !/^[^\s]{32,256}$/.test(harnessToken)) {
    throw new Error('Use 32–256 non-whitespace characters for REVIEW_HARNESS_TOKEN.');
  }
  const settings = reviewSettings(environment, origin);
  const store = new ReviewStore(dbPath);
  const harnessDigest = harnessToken ? digest(harnessToken) : null;
  const server = createServer((request, response) => {
    handleRequest(request, response, store, harnessDigest, settings).catch((error) => {
      if (!response.headersSent && !response.destroyed) {
        const known = error instanceof HttpError;
        if (!known) console.error('Review request failed', error.code ?? error.name);
        sendJson(response, known ? error.status : 500, { error: known ? error.message : 'Review request failed.' });
      }
    });
  });
  server.once('close', () => store.close());
  return server;
}

function run(args) {
  const { review, expectedOrigin, bind } = reviewSettings(process.env);
  const publicOrigin = expectedOrigin?.origin;
  const port = Number(process.env.REVIEW_PORT ?? 4178);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid REVIEW_PORT.');
  if (args[0] === 'invite' && (args.length === 2 || args.length === 3)) {
    if (!publicOrigin && !port) throw new Error('Set a fixed REVIEW_PORT when issuing an invitation.');
    const store = new ReviewStore(databasePath(process.env));
    try {
      const token = store.issueInvite(args[1], args[2]);
      const origin = publicOrigin ?? `http://127.0.0.1:${port}`;
      process.stdout.write(`${origin}/__review/inbox#invite=${token}\n`);
    } finally {
      store.close();
    }
    return;
  }
  if (args.length) throw new Error('Usage: node review/server/main.mjs [invite <email> [designer|reviewer]]');
  const server = createReviewServer();
  server.once('error', (error) => {
    console.error('Could not start the review server', error.code ?? error.name);
    process.exitCode = 1;
  });
  server.listen(port, bind, () => {
    const origin = publicOrigin ?? `http://127.0.0.1:${server.address().port}`;
    console.log(`Review pilot available at ${origin}${review.page}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
