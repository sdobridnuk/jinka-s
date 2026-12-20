// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withDownloadedRelease } from '../../src/distribution/manager.js';

test('only a complete archive matching the approved digest reaches candidate preparation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jinka-download-test-'));
  try {
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    const archive = join(root, 'archive.tar.gz');
    const manifest = '{"Schema":1}\n';
    await writeFile(join(root, 'portable.json'), manifest);
    execFileSync(tar, ['--format=ustar', '-czf', archive, '-C', root, 'portable.json']);
    const bytes = await readFile(archive);
    const digest = value => createHash('sha256').update(value).digest('hex');
    const update = { url: 'https://example.com/archive.tar.gz', artifactDigest: digest(bytes), manifestDigest: digest(manifest) };
    let prepared = 0;
    const prepare = async (directory, manifestDigest) => {
      prepared++;
      assert.equal(digest(await readFile(join(directory, 'portable.json'))), manifestDigest);
    };
    const response = async () => new Response(bytes);
    await assert.rejects(withDownloadedRelease({ ...update, artifactDigest: '0'.repeat(64) }, prepare, response), /archive SHA-256 mismatch/u);
    const interrupted = async () => new Response(new ReadableStream({
      pull(controller) { controller.error(new Error('interrupted download')); }
    }));
    await assert.rejects(withDownloadedRelease(update, prepare, interrupted), /interrupted download/u);
    assert.equal(prepared, 0);
    await withDownloadedRelease(update, prepare, response);
    assert.equal(prepared, 1);
  } finally { await rm(root, { force: true, recursive: true }); }
});
