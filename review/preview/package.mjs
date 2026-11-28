import { lstat, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isReviewPage } from '../server/validation.mjs';

const widgetPath = '/__review/widget.js';
const assets = new Map([
  ['widget.js', new URL('../widget/widget.js', import.meta.url)],
  ['content.js', new URL('../../chrome-extension/scripts/content.js', import.meta.url)],
  ['content.css', new URL('../../chrome-extension/styles/content.css', import.meta.url)],
]);
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function reviewAttributes({ project, screen, revision, page, previewPrefix, defaultScreen, apiOrigin }) {
  if (!matches(project, namePattern) || !matches(screen, namePattern) ||
      !matches(revision, revisionPattern)) {
    throw new Error('Provide a project slug, screen slug, and deployed revision.');
  }
  if (page !== undefined && !isReviewPage(page)) {
    throw new Error('Provide an exact preview page pathname.');
  }
  const attributes = { project, screen, revision, page };
  if (previewPrefix !== undefined || defaultScreen !== undefined) {
    if (!isReviewPage(previewPrefix) || (previewPrefix !== '/' && previewPrefix.endsWith('/')) ||
        !matches(defaultScreen, namePattern)) {
      throw new Error('Provide a preview prefix without a trailing slash and a default screen slug.');
    }
    if (page && previewPrefix !== '/' && page !== previewPrefix && !page.startsWith(previewPrefix + '/')) {
      throw new Error('The legacy page must be inside the preview prefix.');
    }
    attributes['preview-prefix'] = previewPrefix;
    attributes['default-screen'] = defaultScreen;
  }
  if (apiOrigin !== undefined) {
    const url = new URL(apiOrigin);
    if (url.protocol !== 'https:' || url.origin !== apiOrigin) {
      throw new Error('Provide the exact HTTPS feedback origin.');
    }
    attributes['api-origin'] = apiOrigin;
  }
  return Object.entries(attributes).filter(([, value]) => value !== undefined)
    .map(([name, value]) => ` data-${name}="${value}"`).join('');
}

export function injectReviewWidget(html, identity) {
  const attributes = reviewAttributes(identity);
  if (html.includes(widgetPath)) throw new Error('The HTML already loads the review widget.');

  const closing = /<\/body\s*>\s*(?:<\/html\s*>\s*)?$/i.exec(html);
  if (!closing) throw new Error('The preview entry needs a closing body tag.');
  const instruction = `<script src="${widgetPath}"${attributes} defer referrerpolicy="no-referrer"></script>\n`;
  return html.slice(0, closing.index) + instruction + html.slice(closing.index);
}

export async function assertCleanRelease(directory) {
  const html = await readFile(join(directory, 'index.html'), 'utf8');
  if (html.includes(widgetPath)) throw new Error('The release HTML contains the review widget.');
  try {
    await lstat(join(directory, '__review'));
    throw new Error('The release contains review assets.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function packageReview(sourceDir, outputDir, identity) {
  const source = await realpath(sourceDir);
  const requestedOutput = resolve(outputDir);
  const parent = await realpath(dirname(requestedOutput));
  const output = join(parent, basename(requestedOutput));
  const outputFromSource = relative(source, output);
  if (outputFromSource !== '..' && !outputFromSource.startsWith('..' + sep) &&
      !isAbsolute(outputFromSource)) {
    throw new Error('Choose a separate directory for the review artifact.');
  }

  const entry = join(source, 'index.html');
  if (!(await lstat(entry)).isFile()) throw new Error('The preview entry must be a regular index.html.');
  const html = injectReviewWidget(await readFile(entry, 'utf8'), identity);
  const work = await mkdtemp(join(parent, '.review-artifact-'));
  const staged = join(work, 'preview');
  try {
    await cp(source, staged, {
      recursive: true,
      filter: async (path) => {
        if ((await lstat(path)).isSymbolicLink()) {
          throw new Error('The preview source must contain regular files and directories.');
        }
        return true;
      },
    });
    const reviewDir = join(staged, '__review');
    await mkdir(reviewDir);
    for (const [name, asset] of assets) {
      await cp(fileURLToPath(asset), join(reviewDir, name));
    }
    await writeFile(join(staged, 'index.html'), html);
    await mkdir(output);
    try {
      await rename(staged, output);
    } catch (error) {
      await rmdir(output);
      throw error;
    }
    return output;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 2 && args[0] === 'check-clean') {
      await assertCleanRelease(args[1]);
      console.log('Release artifact is clean.');
    } else if (args[0] === '--app' && args.length >= 5 && args.length <= 7) {
      const [, source, output, project, revision, previewPrefix = '/', apiOrigin] = args;
      console.log(await packageReview(source, output, {
        project, screen: project, revision, previewPrefix, defaultScreen: project, apiOrigin,
      }));
    } else if (args.length === 5 || args.length === 6) {
      const [source, output, project, screen, revision, page] = args;
      console.log(await packageReview(source, output, { project, screen, revision, page }));
    } else {
      throw new Error('Usage: node review/preview/package.mjs --app SOURCE OUTPUT PROJECT REVISION [PREFIX] [FEEDBACK_ORIGIN]\n' +
        '   or: node review/preview/package.mjs SOURCE OUTPUT PROJECT SCREEN REVISION [PAGE]\n' +
        '   or: node review/preview/package.mjs check-clean DIRECTORY');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
