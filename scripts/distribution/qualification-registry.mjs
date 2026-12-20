// SPDX-License-Identifier: MIT
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileDigest, packageNames, readPackMetadata } from './ci-common.mjs';

// Only the selected, prebuilt release artifacts are available through this registry.
export async function qualificationRegistry(directory, edition, version) {
  const metadata = new Map(), tarballs = new Map();
  for (const { name, file } of packageNames(edition, version)) {
    const path = join(directory, file);
    const manifest = readPackMetadata(path);
    if (manifest.name !== name || manifest.version !== version) throw Error('Package identity mismatch: ' + file);
    const size = (await stat(path)).size;
    const key = '/tarball/' + file;
    tarballs.set(key, { path, size });
    metadata.set('/' + name, { ...manifest, dist: {
      integrity: 'sha512-' + await fileDigest(path, 'sha512', 'base64'),
      shasum: await fileDigest(path, 'sha1'),
      tarball: key
    } });
  }
  const server = createServer((request, response) => {
    const notFound = () => response.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}');
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname); }
    catch { return notFound(); }
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
    const archive = tarballs.get(pathname);
    if (archive) {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': archive.size });
      if (request.method === 'HEAD') return response.end();
      const source = createReadStream(archive.path);
      source.on('error', error => response.destroy(error));
      response.on('close', () => source.destroy());
      return source.pipe(response);
    }
    const manifest = metadata.get(pathname);
    if (!manifest) return notFound();
    const record = { ...manifest, dist: { ...manifest.dist, tarball: url + manifest.dist.tarball.slice(1) } };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({
      name: manifest.name, 'dist-tags': { latest: version, candidate: version }, versions: { [version]: record }
    }));
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  return { url, close: () => new Promise((done, reject) => server.close(error => error ? reject(error) : done())) };
}
