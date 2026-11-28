import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { isPreviewPath, isReviewPage } from '../server/validation.mjs';

const decompress = new Map([['br', brotliDecompressSync], ['gzip', gunzipSync]]);

async function buildAssets(build, directory) {
  const { origin, prefix, entry, assets = [] } = build;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !isReviewPage(prefix) ||
      (prefix !== '/' && prefix.endsWith('/'))) {
    throw new Error('Each preview needs its exact HTTPS origin and route prefix.');
  }
  const files = new Map();
  for (const { route, file, encoding } of assets) {
    const decode = decompress.get(encoding);
    if (!isReviewPage(route) || files.has(route) || !decode) {
      throw new Error('Each preview asset needs a unique route and supported encoding.');
    }
    const compressed = await readFile(new URL(file, directory));
    files.set(route, { compressed, plain: decode(compressed), encoding });
  }
  return [url.host, { prefix, html: await readFile(new URL(entry, directory)), files }];
}

function acceptsEncoding(request, encoding) {
  return (request.headers['accept-encoding'] ?? '').split(',').some((value) => {
    const [name, quality] = value.trim().split(';').map((part) => part.trim());
    return name.toLowerCase() === encoding && (quality === undefined || Number(quality.replace(/^q=/i, '')) > 0);
  });
}

export async function createPreviewServer(builds, directory) {
  const mapped = await Promise.all(builds.map((build) => buildAssets(build, directory)));
  const byHost = new Map(mapped);
  if (byHost.size !== builds.length) throw new Error('Preview origins must be unique.');

  return createServer((request, response) => {
    const build = byHost.get(request.headers.host);
    const target = request.url ?? '';
    const path = target.split('?', 1)[0];
    const asset = build?.files.get(path);
    const isPage = build && isPreviewPath(path, build.prefix);
    if (!(asset || isPage) || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }

    const encoded = asset && acceptsEncoding(request, asset.encoding);
    const body = asset ? (encoded ? asset.compressed : asset.plain) : build.html;
    const headers = {
      'Cache-Control': asset ? 'public, max-age=86400, immutable' : 'no-store',
      'Content-Type': asset ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'X-Content-Type-Options': 'nosniff',
    };
    if (asset) headers.Vary = 'Accept-Encoding';
    if (encoded) headers['Content-Encoding'] = asset.encoding;
    response.writeHead(200, headers).end(request.method === 'HEAD' ? undefined : body);
  });
}
