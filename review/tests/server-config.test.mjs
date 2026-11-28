import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReviewServer } from '../server/main.mjs';
import { ReviewStore } from '../server/store.mjs';
import { commentOperation, configuredPreviews, configuredReview } from '../server/validation.mjs';

const origin = 'https://review.example.test';
const context = { project: 'ex-pilot', page: '/payments/direct-debit', screen: 'direct-debit', revision: '395bd24' };
const environment = {
  REVIEW_PROJECT: context.project,
  REVIEW_PAGE: context.page,
  REVIEW_SCREEN: context.screen,
  REVIEW_REVISION: context.revision,
  REVIEW_ORIGIN: origin,
  REVIEW_BIND: '0.0.0.0',
};
const api = '/__review/api';
const day = 24 * 60 * 60 * 1000;

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });
  return server.address().port;
}

function call(port, path, { headers = {}, body, method = body === undefined ? 'GET' : 'POST' } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: '127.0.0.1', port, path, method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
      response.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('explicit review configuration rejects incomplete, unsafe, and non-HTTPS deployments', () => {
  assert.deepEqual(configuredReview(environment), context);
  assert.throws(() => configuredReview({ REVIEW_PROJECT: 'ex-pilot' }), /Set REVIEW_PROJECT/);
  for (const REVIEW_PAGE of [
    'https://other.example.test/a', '//other.example.test/a', '/payments?foo=bar', '/payments#anchor',
    '/payments/../home', '/./payments', '/%2e%2e/payments', '/payments//home', '/\\other.example.test/a',
    '/__review', '/__review/inbox', '/payments" data-review-page="/other',
  ]) {
    assert.throws(() => configuredReview({ ...environment, REVIEW_PAGE }), /exact preview pathname/, REVIEW_PAGE);
  }
  assert.equal(configuredReview({ ...environment, REVIEW_PAGE: '/' }).page, '/');
  assert.throws(() => configuredReview({ ...environment, REVIEW_SCREEN: 'EX' }), /lowercase slugs/);
  assert.throws(() => configuredReview({ ...environment, REVIEW_REVISION: '' }), /Set REVIEW_PROJECT/);
  assert.throws(() => createReviewServer({ dbPath: ':memory:', environment: { REVIEW_BIND: '0.0.0.0' } }), /deployed review screen/);
  assert.throws(() => createReviewServer({ dbPath: ':memory:', environment: { ...environment, REVIEW_ORIGIN: '' } }), /HTTPS REVIEW_ORIGIN/);
  assert.throws(() => createReviewServer({ dbPath: ':memory:', environment: { REVIEW_BIND: '0.0.0.0', REVIEW_ORIGIN: origin } }), /deployed review screen/);
});

test('local mode still serves the built-in preview and inbox', async (t) => {
  const port = await listen(createReviewServer({ dbPath: ':memory:', environment: {} }), t);
  const home = await call(port, '/');
  assert.equal(home.status, 302);
  assert.equal(home.headers.location, '/cx');
  assert.match((await call(port, '/cx')).text, /data-project="cx-mock"/);
  const inbox = await call(port, '/__review/inbox');
  assert.match(inbox.text, /data-review-project="cx-mock" data-review-page="\/cx"/);
});

test('a remembered browser session rolls forward while invites still expire and redeem once', (t) => {
  let now = Date.UTC(2026, 10, 28);
  const store = new ReviewStore(':memory:', () => now);
  t.after(() => store.close());

  const invite = store.issueInvite('designer@example.test');
  const { session, user: invitedUser, maxAge } = store.redeemInvite(invite);
  const user = { ...invitedUser };
  assert.equal(maxAge, 365 * day / 1000);
  assert.throws(() => store.redeemInvite(invite), { status: 401 });

  now += 29 * day;
  assert.deepEqual(store.session(session, { renew: true }), { user, maxAge: 336 * day / 1000 });
  now += day;
  assert.deepEqual(store.session(session, { renew: true }), { user, maxAge });
  now += 364 * day;
  assert.deepEqual(store.identity(session), user);
  now += day;
  assert.equal(store.session(session, { renew: true }), null);

  const expiredInvite = store.issueInvite('designer@example.test');
  now += 30 * 60 * 1000;
  assert.throws(() => store.redeemInvite(expiredInvite), { status: 401 });
});

test('HTTPS session checks extend a still-valid short cookie and sign-out revokes it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-session-'));
  const dbPath = join(dir, 'review.sqlite');
  const initialTime = Date.now() - (365 - 14) * day;
  const store = new ReviewStore(dbPath, () => initialTime);
  const { session, user } = store.redeemInvite(store.issueInvite('designer@example.test'));
  store.close();

  const port = await listen(createReviewServer({ dbPath, environment }), t);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cookie = `uxfb_review_session=${session}`;
  const headers = { Host: 'review.example.test', Origin: origin, Cookie: cookie };
  const active = await call(port, `${api}/session`, { headers });
  assert.equal(active.status, 200);
  assert.deepEqual(JSON.parse(active.text), { user: { ...user } });
  assert.deepEqual(active.headers['set-cookie'], [
    `${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000; Secure`,
  ]);

  const signedOut = await call(port, `${api}/sign-out`, { headers, body: {} });
  assert.equal(signedOut.status, 200);
  assert.match(signedOut.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await call(port, `${api}/session`, { headers })).status, 401);
});

test('structured CSS and XPath steps preserve stored anchors and reject invalid steps', () => {
  const selectorSteps = [{ tagName: 'html' }, { tagName: 'body' }, { tagName: 'svg', index: 2 }];
  const xpathSteps = [{ tagName: 'html' }, { tagName: 'body' }, { tagName: 'svg', index: 2, useLocalName: true }];
  const anchor = { id: 'note', tagName: 'svg', reviewId: null };
  const decode = (metadata) => commentOperation(context, {
    screen: context.screen, revision: context.revision,
    operation: { kind: 'add', comment: { id: 'note', text: 'SVG feedback', metadata } },
  }).metadata;
  const structured = { ...anchor, selectorSteps, xpathSteps };
  const legacy = { ...anchor, selector: 'html > body > svg:nth-of-type(2)', xpath: '/html/body/*[local-name()="svg"][2]' };
  assert.deepEqual(decode(structured), legacy);
  assert.deepEqual(decode(legacy), legacy);
  assert.deepEqual(decode({ ...structured, reviewId: 'marker', selectorSteps: [] }), {
    ...legacy, reviewId: 'marker', selector: '[data-review-id="marker"]',
  });
  for (const invalid of [
    { ...structured, selector: legacy.selector },
    { ...structured, xpathSteps: [] },
    { ...structured, selectorSteps: [{ tagName: 'div > span' }] },
    { ...structured, selectorSteps: [{ tagName: 'div', index: 0 }] },
    { ...structured, selectorSteps: [{ tagName: 'div', index: '2' }] },
    { ...structured, selectorSteps: [{ tagName: 'div', useLocalName: true }] },
    { ...structured, xpathSteps: [{ tagName: 'body', useLocalName: 'true' }] },
    { ...structured, reviewId: 'marker' },
    { ...structured, reviewId: 'marker"]', selectorSteps: [] },
  ]) {
    assert.throws(() => decode(invalid), { status: 400 });
  }
});

test('HTTPS pilot probes health and confines inbox, mutations, and the harness to its approved screen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-screen-'));
  const dbPath = join(dir, 'review.sqlite');
  const store = new ReviewStore(dbPath);
  const invite = store.issueInvite('reviewer@example.test', 'reviewer');
  const reviewer = store.redeemInvite(invite);
  const metadata = { id: 'note', selector: 'html > body', xpath: '/html/body', tagName: 'body', reviewId: null };
  const baseNote = { kind: 'add', id: 'note', text: 'Old note', metadata, screen: context.screen, revision: context.revision };
  for (const otherScope of [{ project: context.project, page: '/old-preview' }, { project: 'old-project', page: context.page }]) {
    store.mutate(otherScope, baseNote, reviewer.user);
    store.markReady(otherScope, baseNote.id);
  }
  store.close();
  const harnessToken = 'fixture-only-harness-token-for-the-test';
  const port = await listen(createReviewServer({ dbPath, harnessToken, environment }), t);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const health = await call(port, '/__review/health', { headers: { Host: '10.99.0.1:4178' } });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), { status: 'ok' });
  const staff = { Host: 'review.example.test', Origin: origin, Cookie: `uxfb_review_session=${reviewer.session}` };
  assert.equal((await call(port, '/__review/inbox')).status, 400);
  assert.equal((await call(port, '/', { headers: staff })).status, 404);
  assert.equal((await call(port, '/cx', { headers: staff })).status, 404);
  assert.equal((await call(port, context.page, { headers: staff })).status, 404);
  const inbox = await call(port, '/__review/inbox', { headers: staff });
  assert.equal(inbox.status, 200);
  assert.match(inbox.text, /data-review-project="ex-pilot" data-review-page="\/payments\/direct-debit"/);
  assert.match(inbox.text, /href="\/payments\/direct-debit"/);

  const query = `${api}/comments?project=${context.project}`;
  const pageQuery = `${query}&page=${encodeURIComponent(context.page)}`;
  const list = await call(port, query, { headers: staff });
  assert.deepEqual(JSON.parse(list.text), { comments: [] });
  assert.equal((await call(port, `${query}&page=/old-preview`, { headers: staff })).status, 404);
  assert.equal((await call(port, `${api}/comments?project=old-project`, { headers: staff })).status, 404);

  const operation = { kind: 'add', comment: { id: 'note', text: 'EX screen feedback', metadata } };
  const posting = { screen: context.screen, revision: context.revision, operation };
  assert.equal((await call(port, pageQuery, { headers: staff, body: { ...posting, revision: 'wrong' } })).status, 400);
  assert.equal((await call(port, pageQuery, { headers: staff, body: { ...posting, screen: 'wrong' } })).status, 400);
  assert.equal((await call(port, pageQuery, { headers: { ...staff, Origin: 'https://other.example.test' }, body: posting })).status, 403);
  const posted = await call(port, pageQuery, { headers: staff, body: posting });
  assert.equal(posted.status, 200);
  const { comments } = JSON.parse(posted.text);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].page, context.page);
  assert.equal(comments[0].screen, context.screen);
  assert.equal(comments[0].revision, context.revision);
  const queued = await call(port, `${api}/ready`, {
    headers: staff, body: { project: context.project, page: context.page, id: comments[0].id },
  });
  assert.equal(queued.status, 200);
  const ready = await call(port, `${api}/harness/ready`, {
    headers: { Host: staff.Host, Authorization: `Bearer ${harnessToken}` },
  });
  assert.equal(ready.status, 200);
  assert.deepEqual(JSON.parse(ready.text).comments.map((comment) => comment.text), ['EX screen feedback']);
});

const cx = {
  origin: 'https://cx.example.test', project: 'cx-review', page: '/accounts',
  screen: 'accounts', revision: 'cx-a8ba', prefix: '/accounts', defaultScreen: 'cx-page',
};
const ex = { ...context, origin, prefix: '/', defaultScreen: 'ex-page' };

test('multi-preview configuration requires distinct origins and confined path prefixes', () => {
  const create = (...previews) => createReviewServer({
    dbPath: ':memory:', environment: { ...environment, REVIEW_PREVIEWS: JSON.stringify(previews) },
  });
  assert.throws(() => create(cx), /preview registry must preserve/);
  assert.throws(() => create(ex, { ...cx, origin }), /distinct project and origin/);
  assert.throws(() => create(ex, { ...cx, project: ex.project }), /distinct project and origin/);
  const remoteOrigin = 'https://cx.other.test';
  const portable = configuredPreviews(JSON.stringify([ex, { ...cx, origin: remoteOrigin }]), new URL(origin), context);
  assert.equal(portable[1].origin, remoteOrigin);
  assert.throws(() => create(ex, { ...cx, origin: 'http://cx.example.test' }), /HTTPS origin/);
  assert.throws(() => create(ex, { ...cx, prefix: '/account' }), /approved preview paths/);
  assert.throws(() => create(ex, { ...cx, prefix: '/__review' }), /approved preview paths/);
});

test('two previews share an inbox and session while limiting origins, paths, and build labels', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-previews-'));
  const dbPath = join(dir, 'review.sqlite');
  const store = new ReviewStore(dbPath);
  const reviewer = store.redeemInvite(store.issueInvite('reviewer@example.test', 'reviewer'));
  const metadata = { id: 'same-id', selector: 'html > body', xpath: '/html/body', tagName: 'body', reviewId: null };
  const legacyNote = { kind: 'add', id: 'same-id', text: 'Original EX note', metadata, screen: ex.screen, revision: ex.revision };
  store.mutate(ex, legacyNote, reviewer.user);
  store.markReady(ex, legacyNote.id);
  const retired = { project: cx.project, page: '/accounts-retired' };
  store.mutate(retired, { ...legacyNote, text: 'Retired scope' }, reviewer.user);
  store.markReady(retired, legacyNote.id);
  store.close();

  const harnessToken = 'integration-test-harness-token-000';
  const port = await listen(createReviewServer({
    dbPath, harnessToken, environment: { ...environment, REVIEW_PREVIEWS: JSON.stringify([ex, cx]) },
  }), t);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const read = (response) => JSON.parse(response.text);
  const staff = { Host: new URL(origin).host, Origin: origin, Cookie: `uxfb_review_session=${reviewer.session}` };
  const browser = { ...staff, Origin: cx.origin };
  const unauthorized = { ...staff, Origin: 'https://unregistered.example.test' };
  const project = `${api}/comments?project=${cx.project}`;
  const savings = '/accounts/savings';
  const savingsUrl = `${project}&page=${encodeURIComponent(savings)}`;
  const preflight = { ...browser, 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type' };
  const allowed = await call(port, savingsUrl, { headers: preflight, method: 'OPTIONS' });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], cx.origin);
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  assert.match(allowed.headers.vary, /Origin/);
  const blocked = await call(port, savingsUrl, {
    headers: { ...preflight, Origin: unauthorized.Origin }, method: 'OPTIONS',
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers['access-control-allow-origin'], undefined);
  assert.equal((await call(port, savingsUrl, {
    headers: { ...preflight, 'Access-Control-Request-Headers': 'Authorization' }, method: 'OPTIONS',
  })).status, 403);
  assert.equal((await call(port, `${api}/sign-in`, { headers: browser, body: {} })).status, 403);
  const established = await call(port, `${api}/session`, { headers: browser });
  assert.equal(established.status, 200);
  assert.equal(established.headers['access-control-allow-origin'], cx.origin);
  assert.match(established.headers['set-cookie'][0], /SameSite=Strict/);
  assert.doesNotMatch(established.headers['set-cookie'][0], /Domain=/i);
  assert.deepEqual(read(await call(port, `${api}/previews`, { headers: staff })), {
    previews: [ex, cx].map(({ origin, project, page, prefix }) => ({ origin, project, page, prefix })),
  });
  const cxHost = { Host: new URL(cx.origin).host };
  assert.equal((await call(port, '/__review/widget.js', { headers: cxHost })).status, 200);
  assert.equal((await call(port, '/__review/inbox', { headers: cxHost })).status, 400);
  assert.equal((await call(port, `${api}/session`, { headers: cxHost })).status, 400);
  assert.equal((await call(port, '/__review/widget.js', { headers: { Host: 'foreign.example.test' } })).status, 400);

  const operation = { kind: 'add', comment: { id: 'same-id', text: 'New CX note', metadata } };
  const write = { screen: cx.defaultScreen, revision: cx.revision, operation };
  assert.equal((await call(port, savingsUrl, { headers: staff, body: write })).status, 403);
  assert.equal((await call(port, savingsUrl, { headers: unauthorized, body: write })).status, 403);
  assert.equal((await call(port, `${project}&page=/accounts-retired`, {
    headers: browser, body: write,
  })).status, 404);
  assert.equal((await call(port, savingsUrl, { headers: browser, body: { ...write, screen: cx.screen } })).status, 400);
  const added = await call(port, savingsUrl, { headers: browser, body: write });
  assert.equal(added.status, 200);
  const addedNote = read(added).comments[0];
  assert.equal(addedNote.page, savings);
  assert.equal(addedNote.screen, cx.defaultScreen);
  assert.equal(addedNote.revision, cx.revision);
  const addPath = (app, page) => `${api}/comments?project=${app.project}&page=${encodeURIComponent(page)}`;
  const encodedPage = '/accounts/Ada%20Lovelace';
  assert.equal((await call(port, addPath(cx, encodedPage), { headers: browser })).status, 200);
  for (const invalid of ['/accounts/%2fblocked', '/accounts/%5cblocked', '/accounts/%2e%2e',
    '/accounts/%252e%252e', '/accounts/savings?form=blocked', '/accounts/savings#blocked']) {
    assert.equal((await call(port, addPath(cx, invalid), { headers: browser })).status, 404, invalid);
  }
  assert.equal((await call(port, addPath(ex, '/users'), { headers: staff, body: {
    screen: ex.defaultScreen, revision: ex.revision,
    operation: { ...operation, comment: { ...operation.comment, text: 'New EX note' } },
  } })).status, 200);
  assert.equal((await call(port, addPath(ex, ex.page), { headers: browser })).status, 403);
  assert.deepEqual(read(await call(port, project, { headers: staff })).comments.map(({ text }) => text), ['New CX note']);
  assert.deepEqual(
    read(await call(port, `${api}/comments?project=${ex.project}`, { headers: staff })).comments.map(({ text }) => text),
    ['New EX note', 'Original EX note'],
  );
  const queue = `${api}/ready`;
  assert.equal((await call(port, queue, {
    headers: staff, body: { project: cx.project, id: addedNote.id },
  })).status, 404);
  assert.equal((await call(port, queue, {
    headers: staff, body: { project: cx.project, page: savings, id: addedNote.id },
  })).status, 200);
  const ready = `${api}/harness/ready`;
  const harness = { Host: staff.Host, Authorization: `Bearer ${harnessToken}` };
  assert.deepEqual(read(await call(port, ready, { headers: harness })).comments.map(({ text }) => text),
    ['Original EX note', 'New CX note']);
  assert.deepEqual(read(await call(port, `${ready}?project=${cx.project}`, { headers: harness })).comments.map(({ text }) => text),
    ['New CX note']);
});
