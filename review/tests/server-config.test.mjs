import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReviewServer } from '../server/main.mjs';
import { ReviewStore } from '../server/store.mjs';
import { commentOperation, configuredReview } from '../server/validation.mjs';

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

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });
  return server.address().port;
}

function call(port, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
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
