// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { platformName, requiredPlatformFiles, sha256, verifiedPlatform }
  from '../../src/distribution/installed.js';
import { releaseManager } from '../../src/distribution/manager.js';
import { productPath, releaseFixture } from './distribution-fixture.mjs';

async function waitFor(file) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (value) return value;
    await delay(30);
  }
  throw new Error('Pinned fixture did not start');
}

test('a pinned running command finishes on N after N+1 stages; activation needs a safe point and digest', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jinka-manager-test-'));
  const original = join(directory, 'original');
  const candidate = join(directory, 'candidate');
  const home = join(directory, 'managed');
  const first = await releaseFixture(original, '4.0.0', 'a'.repeat(40));
  const next = await releaseFixture(candidate, '4.0.1', 'b'.repeat(40));
  const environment = { ...process.env };
  delete environment.JINKA_RELEASE_APPROVAL_SHA256;
  delete environment.JINKA_CONFIG;
  const manager = releaseManager({ root: first.product, managedHome: home, environment, checkHealth: async value => ({
    Result: 'PASS', Version: value.manifest.Version, SourceSHA: value.manifest.SourceSHA
  }) });
  const marker = join(directory, 'marker');
  const gate = join(directory, 'gate');
  const result = join(directory, 'result');
  const command = manager.launch('jinka', ['run-fixture', marker, gate, result]);
  t.after(async () => {
    await writeFile(gate, 'continue');
    await command;
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  assert.equal(await waitFor(marker), '4.0.0');
  const ledger = join(home, 'shared', 'state', 'ledger.jsonl');
  await writeFile(ledger, '{"State":"UNKNOWN"}\n');
  await assert.rejects(manager.update(candidate, '0'.repeat(64)), /digest mismatch/);
  assert.equal((await manager.status()).Revision, 0);
  assert.equal((await manager.update(candidate, next.digest)).Health, 'PASS');
  const status = await manager.status();
  assert.equal(status.Active.Version, '4.0.0');
  const approvalPath = join(directory, 'approval.json');
  const approve = async changes => {
    const bytes = JSON.stringify({ Schema: 1, Action: 'activate', InstallationID: status.InstallationID,
      ManifestSHA256: next.digest, ExpectedRevision: status.Revision, ExpiresAt: new Date(Date.now() + 60000).toISOString(),
      ...changes });
    await writeFile(approvalPath, bytes);
    environment.JINKA_RELEASE_APPROVAL_SHA256 = sha256(bytes);
  };
  await assert.rejects(manager.activate(next.digest, status.Revision, approvalPath), /trusted JINKA_RELEASE_APPROVAL_SHA256/);
  await approve();
  await assert.rejects(manager.activate(next.digest, status.Revision, approvalPath), /in flight/);
  await writeFile(gate, 'continue');
  assert.equal(await command, 0);
  assert.equal(await readFile(result, 'utf8'), '4.0.0');
  await assert.rejects(manager.activate(next.digest, status.Revision - 1, approvalPath), /release revision/);
  environment.JINKA_RELEASE_APPROVAL_SHA256 = 'f'.repeat(64);
  await assert.rejects(manager.activate(next.digest, status.Revision, approvalPath), /approval SHA-256 mismatch/);
  for (const change of [{ InstallationID: 'f'.repeat(64) }, { ManifestSHA256: 'f'.repeat(64) },
    { Action: 'restore' }, { ExpectedRevision: status.Revision + 1 }]) {
    await approve(change);
    await assert.rejects(manager.activate(next.digest, status.Revision, approvalPath), /does not match/);
  }
  await approve({ ExpiresAt: '2000-01-01T00:00:00.000Z' });
  await assert.rejects(manager.activate(next.digest, status.Revision, approvalPath), /expired/);
  assert.equal((await manager.status()).Revision, status.Revision);
  assert.equal((await manager.status()).Active.Version, '4.0.0');
  await approve();
  const activated = await manager.activate(next.digest, status.Revision, approvalPath);
  assert.equal(activated.NewReleaseID, '4.0.1');
  assert.equal(activated.ApprovalSHA256, environment.JINKA_RELEASE_APPROVAL_SHA256);
  await assert.rejects(manager.activate(next.digest, status.Revision + 1, approvalPath), /already consumed/);
  assert.equal((await manager.status()).Active.Version, '4.0.1');
  assert.equal(await readFile(ledger, 'utf8'), '{"State":"UNKNOWN"}\n');
  assert.equal(await manager.launch('jinka', ['run-fixture', marker, gate, result]), 0);
  assert.equal(await readFile(result, 'utf8'), '4.0.1');
  await writeFile(join(productPath(status.Candidates[next.digest].CandidatePath), 'bin', 'jinka.js'), '// Changed after activation.\n');
  await assert.rejects(manager.launch('jinka', ['--build-info']), /integrity mismatch/);
  assert.equal((await manager.status()).Active.Version, '4.0.1');
});

test('the initial npm package is checked before invoking the packaged CLI', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jinka-npm-integrity-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const { product } = await releaseFixture(join(directory, 'original'), '4.0.0', 'a'.repeat(40));
  const manager = releaseManager({ root: product, managedHome: join(directory, 'managed') });
  assert.equal(await manager.launch('jinka', ['--build-info']), 0);
  await writeFile(join(product, 'bin', 'jinka.js'), '// Changed after installation.\n');
  await assert.rejects(manager.launch('jinka', ['--build-info']), /integrity mismatch/);
});

test('root package launcher refuses an altered selected platform file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jinka-platform-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const { product, assets } = await releaseFixture(directory, '4.0.0', 'a'.repeat(40));
  assert.equal(verifiedPlatform(product).platform, platformName());
  await writeFile(join(assets, requiredPlatformFiles[platformName()][0]), 'altered');
  assert.throws(() => verifiedPlatform(product), /integrity mismatch/);
});
