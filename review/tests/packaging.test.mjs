import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { assertCleanRelease, injectReviewWidget, packageReview } from '../preview/package.mjs';
import { createPreviewServer } from '../preview/serve.mjs';

const compiledHtml = '<!doctype html><html><body><div id="root"></div><script src="/main.js"></script></body></html>\n';
const identity = { project: 'cx-mock', screen: 'cx-home', revision: 'abc0123' };

test('only the separate review artifact includes the widget', async () => {
  const work = await mkdtemp(join(tmpdir(), 'uxfb-package-'));
  try {
    const input = join(work, 'dist');
    const output = join(work, 'review-dist');
    await mkdir(input);
    await writeFile(join(input, 'index.html'), compiledHtml);
    await writeFile(join(input, 'main.js'), 'console.log("compiled app");');

    const packaged = await packageReview(input, output, identity);
    assert.equal(packaged, await realpath(output));
    assert.equal(await readFile(join(input, 'index.html'), 'utf8'), compiledHtml);
    assert.deepEqual((await readdir(input)).sort(), ['index.html', 'main.js']);
    await assertCleanRelease(input);
    await assert.rejects(assertCleanRelease(output), /release HTML contains/);
    const review = await readFile(join(output, 'index.html'), 'utf8');
    assert.match(review, /src="\/main\.js"/);
    assert.match(review, /src="\/__review\/widget\.js" data-project="cx-mock" data-screen="cx-home" data-revision="abc0123" defer/);
    assert.deepEqual((await readdir(join(output, '__review'))).sort(), ['content.css', 'content.js', 'widget.js']);
    await assert.rejects(packageReview(input, output, identity), { code: 'EEXIST' });
    await assert.rejects(packageReview(input, join(input, 'review-dist'), identity), /separate directory/);
    assert.equal(await readFile(join(output, 'index.html'), 'utf8'), review);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('injection requires valid context and refuses duplicate or incomplete HTML', () => {
  assert.throws(() => injectReviewWidget(compiledHtml, { ...identity, project: 'cx" unsafe' }), /project slug/);
  assert.throws(() => injectReviewWidget(compiledHtml, {}), /project slug/);
  assert.throws(() => injectReviewWidget(compiledHtml, { ...identity, page: '//other.example.test' }), /pathname/);
  assert.throws(() => injectReviewWidget(compiledHtml, { ...identity, page: '/cx/../settings' }), /pathname/);
  assert.throws(() => injectReviewWidget(compiledHtml, { ...identity, page: '/cx?debug=1' }), /pathname/);
  assert.throws(() => injectReviewWidget(compiledHtml, { ...identity, page: '/__review/inbox' }), /pathname/);
  assert.match(injectReviewWidget(compiledHtml, { ...identity, page: '/payments/direct-debit' }),
    /data-page="\/payments\/direct-debit"/);
  assert.throws(() => injectReviewWidget('<div>partial response</div>', identity), /closing body tag/);
  assert.throws(() => injectReviewWidget(injectReviewWidget(compiledHtml, identity), identity), /already loads/);
});

test('one app packaging command covers its preview paths and keeps the source clean', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'uxfb-app-package-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const source = join(work, 'dist');
  const output = join(work, 'review-dist');
  await mkdir(source);
  await writeFile(join(source, 'index.html'), compiledHtml);

  const command = fileURLToPath(new URL('../preview/package.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [command, '--app', source, output, 'cx-web',
    'abc0123', '/preview', 'https://feedback.example.test']);
  const html = await readFile(join(output, 'index.html'), 'utf8');
  assert.match(html, /data-preview-prefix="\/preview"/);
  assert.match(html, /data-default-screen="cx-web"/);
  assert.match(html, /data-api-origin="https:\/\/feedback\.example\.test"/);
  assert.doesNotMatch(html, /data-page=/);
  assert.equal(await readFile(join(source, 'index.html'), 'utf8'), compiledHtml);
  assert.throws(() => injectReviewWidget(compiledHtml, {
    ...identity, page: '/preview-copy/home', previewPrefix: '/preview', defaultScreen: 'cx-web',
  }), /inside the preview prefix/);
  assert.throws(() => injectReviewWidget(compiledHtml, {
    ...identity, apiOrigin: 'https://feedback.example.test/path',
  }), /HTTPS feedback origin/);
});

test('preview hosting selects the app by host and confines assets and routes', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'uxfb-preview-host-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  await writeFile(join(work, 'backoffice.html'), 'Backoffice preview');
  await writeFile(join(work, 'cx.html'), 'CX preview');
  const module = Buffer.from('console.log("preview build");');
  const asset = { route: '/assets/preview.js', file: 'preview.gz', encoding: 'gzip' };
  await writeFile(join(work, asset.file), gzipSync(module));
  const server = await createPreviewServer([
    { origin: 'https://backoffice.example.test', prefix: '/preview', entry: 'backoffice.html' },
    { origin: 'https://cx.example.test', prefix: '/preview', entry: 'cx.html', assets: [asset] },
  ], new URL('file://' + work + '/'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const fetchPage = (host, path, encoding) => new Promise((resolve, reject) => {
    const headers = { Host: host };
    if (encoding) headers['Accept-Encoding'] = encoding;
    request({ host: '127.0.0.1', port: server.address().port, path, headers }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
      } catch (error) {
        reject(error);
      }
    }).on('error', reject).end();
  });

  assert.equal((await fetchPage('backoffice.example.test', '/preview/settings/deep')).body.toString(), 'Backoffice preview');
  assert.equal((await fetchPage('cx.example.test', '/preview/users/Ada%20Lovelace')).body.toString(), 'CX preview');
  assert.equal((await fetchPage('cx.example.test', '/preview-other')).status, 404);
  assert.equal((await fetchPage('wrong.example.test', '/preview')).status, 404);
  assert.equal((await fetchPage('backoffice.example.test', asset.route)).status, 404);
  assert.deepEqual((await fetchPage('cx.example.test', asset.route, 'gzip;q=0')).body, module);
  assert.equal((await fetchPage('cx.example.test', asset.route, 'gzip')).headers['content-encoding'], 'gzip');
});
