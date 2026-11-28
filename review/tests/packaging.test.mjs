import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertCleanRelease, injectReviewWidget, packageReview } from '../preview/package.mjs';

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
