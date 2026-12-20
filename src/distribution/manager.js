// SPDX-License-Identifier: MIT

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { access, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { missionLock } from '../mission-lock.js';
import { renameRetrying, writeSynced } from '../mission-durable-io.js';
import { distributionInfo, distributionRoot, sha256, validateListedFiles, verifiedPlatform } from './installed.js';
import { installedHealth, makeDefaultConfig } from './health.js';
import { copyPayload, makeSnapshot, portableNode, verifyPayload, verifySnapshot } from './payload.js';

const execute = promisify(execFile);
const ownerDigest = /^[a-f0-9]{64}$/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const metadataFile = 'release-state.json';
const maxArchiveBytes = 512 * 1024 * 1024;
const blank = () => ({ Schema: 1, Revision: 0, Active: null, Candidates: {}, History: [], Configurations: [] });
const exists = file => access(file).then(() => true, error => {
  if (error.code !== 'ENOENT') throw error;
  return false;
});

export function releaseHome(packageName, env = process.env) {
  if (env.JINKA_RELEASE_HOME) return resolve(env.JINKA_RELEASE_HOME);
  const identity = packageName.split('/').at(-1);
  const home = process.platform === 'win32' && env.LOCALAPPDATA ?
    join(env.LOCALAPPDATA, 'JinkaDistribution') : join(homedir(), '.jinka-distribution');
  return join(home, identity);
}

function packageRoot(directory, packageName) {
  return join(directory, 'app', 'node_modules', ...packageName.split('/'));
}

async function writeAtomic(dir, value) {
  const next = join(dir, '.state-' + randomUUID());
  try {
    await writeSynced(next, JSON.stringify(value, null, 2) + '\n', 'wx');
    await renameRetrying(next, join(dir, metadataFile));
    if (process.platform !== 'win32') {
      const handle = await open(dir, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
  } finally { await rm(next, { force: true }); }
}

function compatibleManifest(payload, release) {
  if (payload.manifest.PackageName !== release.PackageName)
    throw new Error('Candidate package edition differs from installed launcher');
}

async function readActivationApproval(path, trustedDigest, installation, manifest, revision) {
  if (!path || !ownerDigest.test(trustedDigest ?? ''))
    throw new Error('Release activation requires an approval file and its trusted JINKA_RELEASE_APPROVAL_SHA256');
  const file = await lstat(path);
  if (!file.isFile() || file.size > 4096) throw new Error('Invalid release activation approval file');
  const bytes = await readFile(path);
  if (bytes.length > 4096 || sha256(bytes) !== trustedDigest)
    throw new Error('Release activation approval SHA-256 mismatch');
  const approval = JSON.parse(bytes.toString('utf8'));
  if (approval?.Schema !== 1 || approval.Action !== 'activate' || approval.InstallationID !== installation ||
      approval.ManifestSHA256 !== manifest || approval.ExpectedRevision !== revision ||
      !utcTimestamp.test(approval.ExpiresAt ?? '') || !Number.isFinite(Date.parse(approval.ExpiresAt)))
    throw new Error('Release activation approval does not match the installation, manifest and revision');
  const expires = Date.parse(approval.ExpiresAt);
  if (expires <= Date.now()) throw new Error('Release activation approval has expired');
  return expires;
}

async function health(payload, workDir) {
  const config = join(workDir, 'config.json');
  await makeDefaultConfig(payload.product, config);
  return installedHealth({ node: payload.node, product: payload.product, config });
}

export async function withDownloadedRelease({ url, artifactDigest, manifestDigest }, prepare, request = fetch) {
  if (!ownerDigest.test(artifactDigest ?? '') || !ownerDigest.test(manifestDigest ?? ''))
    throw new Error('Remote update requires the approved archive and portable manifest SHA-256 digests');
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash)
    throw new Error('Remote update requires an HTTPS archive URL without embedded credentials');
  const work = await mkdtemp(join(tmpdir(), 'jinka-release-download-'));
  try {
    const archive = join(work, 'candidate.tar.gz');
    const signal = AbortSignal.timeout(300000);
    const response = await request(endpoint, { signal });
    if (response.status !== 200 || !response.body || (response.url && new URL(response.url).protocol !== 'https:'))
      throw new Error('The approved candidate archive could not be downloaded');
    const hash = createHash('sha256');
    await pipeline(response.body, async function* (chunks) {
      let total = 0;
      for await (const chunk of chunks) {
        total += chunk.byteLength;
        if (total > maxArchiveBytes) throw new Error('Candidate archive exceeds the download limit');
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
    if (hash.digest('hex') !== artifactDigest) throw new Error('Candidate archive SHA-256 mismatch');
    const directory = join(work, 'runtime');
    await mkdir(directory, { mode: 0o700 });
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const options = { timeout: 60000, windowsHide: true };
    const { stdout } = await execute(tar, ['-tzf', archive], { ...options, maxBuffer: 8 * 1024 * 1024 });
    const members = stdout.trimEnd().split(/\r?\n/u);
    if (!members.includes('portable.json') || members.some(file => /[\\:\x00-\x1f]/u.test(file) ||
        file.split('/').some(part => !part || part === '.' || part === '..')))
      throw new Error('Candidate archive has an invalid portable file set');
    const { stdout: details } = await execute(tar, ['-tvzf', archive], { ...options, maxBuffer: 8 * 1024 * 1024 });
    const regular = details.trimEnd().split(/\r?\n/u);
    const unique = new Set(members.map(file => process.platform === 'win32' ? file.toLowerCase() : file));
    if (unique.size !== members.length || regular.length !== members.length || regular.some(line => !line.startsWith('-')))
      throw new Error('Candidate archive must contain distinct regular files');
    await execute(tar, ['-xzf', archive, '-C', directory], options);
    return await prepare(directory, manifestDigest);
  } finally { await rm(work, { recursive: true, force: true, maxRetries: 3 }); }
}

export function releaseManager({ root = distributionRoot, managedHome, environment = process.env, checkHealth = health } = {}) {
  const release = distributionInfo(root);
  if (!release) throw new Error('Jinka release management requires a packaged build');
  const home = resolve(managedHome ?? releaseHome(release.PackageName, environment));
  const hostID = sha256(hostname());
  const installationID = sha256(JSON.stringify([hostID, release.PackageName, home]));
  const shared = join(home, 'shared');
  const configFile = join(shared, 'config.json');
  const leases = join(home, 'in-flight');
  const versions = join(home, 'versions');
  const locked = async work => {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const unlock = await missionLock(home, '.release-lock').acquire();
    try { return await work(); } finally { await unlock(); }
  };
  const getState = async () => {
    const state = await readFile(join(home, metadataFile), 'utf8').then(JSON.parse, error => {
      if (error.code === 'ENOENT') return blank();
      throw error;
    });
    if (state.Schema !== 1 || !Number.isSafeInteger(state.Revision) || state.Revision < 0 ||
        !Array.isArray(state.History) || !Array.isArray(state.Configurations) || !state.Candidates ||
        (state.Active !== null && (!ownerDigest.test(state.Active) || !state.Candidates[state.Active])))
      throw new Error('Jinka release state is malformed');
    return state;
  };
  const current = async (state, verify = true) => {
    if (!state.Active) {
      if (verify) {
        validateListedFiles(root, release.Files);
        verifiedPlatform(root);
      }
      return { node: process.execPath, product: root, version: release.Version, digest: null };
    }
    const directory = join(versions, state.Active);
    const version = state.Candidates[state.Active].Version;
    if (!verify) return {
      node: portableNode(directory), product: packageRoot(directory, release.PackageName), version, digest: state.Active
    };
    const payload = await verifyPayload(directory, state.Active);
    compatibleManifest(payload, release);
    if (payload.manifest.Version !== version || payload.manifest.SourceSHA !== state.Candidates[state.Active].SourceSHA)
      throw new Error('Active release identity differs from recorded candidate');
    return { node: payload.node, product: payload.product, version, digest: state.Active };
  };
  const allStopped = async (state, active) => {
    const held = await readdir(leases).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (held.length) throw new Error('Release activation requires a safe point: managed commands are in flight');
    const { loadJinkaConfig } = await import(pathToFileURL(join(active.product, 'src', 'jinka-config.js')).href);
    for (const file of new Set([configFile, ...state.Configurations])) {
      if (!await exists(file)) {
        if (file !== configFile) throw new Error('Check the missing managed configuration before activation: ' + file);
        continue;
      }
      const settings = await loadJinkaConfig(file);
      const metadata = resolve(dirname(file), settings.controller.metadata);
      const pidFile = resolve(dirname(file), settings.runtime.pid);
      for (const lock of [metadata, metadata + '.owner', metadata + '.startup', pidFile])
        if (await exists(lock)) throw new Error('Release activation requires the registered Controller and legacy runner to be stopped: ' + lock);
    }
  };
  const write = state => writeAtomic(home, state);

  return {
    async status() {
      const state = await getState();
      const active = await current(state, false);
      return { Home: home, InstallationID: installationID, Revision: state.Revision,
        Active: { Version: active.version, ManifestSHA256: active.digest },
        Candidates: state.Candidates, History: state.History };
    },
    async update(from, digest) {
      if (!ownerDigest.test(digest ?? '')) throw new Error('Use an exact --digest for the candidate portable manifest');
      const payload = await verifyPayload(resolve(from), digest);
      compatibleManifest(payload, release);
      await mkdir(versions, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(versions, '.staging-'));
      const work = await mkdtemp(join(tmpdir(), 'jinka-candidate-health-'));
      try {
        await copyPayload(resolve(from), join(staging, 'runtime'));
        const copy = await verifyPayload(join(staging, 'runtime'), digest);
        const result = await checkHealth(copy, work);
        if (result.Result !== 'PASS' || result.Version !== copy.manifest.Version || result.SourceSHA !== copy.manifest.SourceSHA)
          throw new Error('Candidate health receipt does not match the candidate release');
        return await locked(async () => {
          const state = await getState();
          if (state.Candidates[digest]) return state.Candidates[digest];
          if (Object.entries(state.Candidates).some(([existing, record]) => existing !== digest && record.Version === copy.manifest.Version) ||
              release.Version === copy.manifest.Version && release.SourceSHA !== copy.manifest.SourceSHA)
            throw new Error('This immutable SemVer already identifies a different release');
          const destination = join(versions, digest);
          if (!await exists(destination)) await rename(join(staging, 'runtime'), destination);
          else await verifyPayload(destination, digest);
          const record = {
            HostID: hostID, Platform: copy.manifest.Platform, ReleaseID: copy.manifest.Version, Version: copy.manifest.Version,
            SourceSHA: copy.manifest.SourceSHA, ManifestSHA256: digest, CandidatePath: destination, Health: result.Result,
            ConfigCompatibility: 'ISOLATED_CONFIG_PASS', Evidence: result
          };
          state.Candidates[digest] = record;
          state.Revision++;
          await write(state);
          return record;
        });
      } finally {
        await rm(staging, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
      }
    },
    async activate(digest, revision, approvalPath) {
      if (!ownerDigest.test(digest ?? '') || !Number.isSafeInteger(revision))
        throw new Error('Specify the approved manifest digest and expected release revision');
      return locked(async () => {
        const state = await getState();
        const approvalSHA = environment.JINKA_RELEASE_APPROVAL_SHA256;
        if (state.History.some(receipt => receipt.ApprovalSHA256 && receipt.ApprovalSHA256 === approvalSHA))
          throw new Error('Release activation approval was already consumed');
        if (state.Revision !== revision || !state.Candidates[digest] || state.Candidates[digest].Health !== 'PASS')
          throw new Error('Activation requires a qualified candidate and the exact current release revision');
        const expires = await readActivationApproval(approvalPath, approvalSHA, installationID, digest, revision);
        const active = await current(state);
        await allStopped(state, active);
        const candidate = await verifyPayload(join(versions, digest), digest);
        const configurationFiles = new Set([configFile, ...state.Configurations]);
        for (const file of configurationFiles) {
          if (await exists(file)) await execute(candidate.node, [join(candidate.product, 'bin', 'jinka.js'),
            '--config', file, '--validate-config'], { timeout: 10000, windowsHide: true });
        }
        if (expires <= Date.now()) throw new Error('Release activation approval has expired');
        const receipt = {
          HostID: hostID, InstallationID: installationID, PreviousReleaseID: active.version, NewReleaseID: candidate.manifest.Version,
          ExpectedRevision: revision, ApprovedManifest: digest, ApprovalSHA256: approvalSHA, DrainState: 'STOPPED',
          Evidence: state.Candidates[digest].Evidence,
          Decision: 'ACTIVATED'
        };
        state.Active = digest;
        state.History.push(receipt);
        state.Revision++;
        await write(state);
        return receipt;
      });
    },
    async health() {
      const active = await current(await getState());
      const work = await mkdtemp(join(tmpdir(), 'jinka-installed-health-'));
      try { return await checkHealth(active, work); }
      finally { await rm(work, { recursive: true, force: true }); }
    },
    async backup(destination) {
      return locked(async () => {
        const state = await getState();
        await allStopped(state, await current(state));
        if (await exists(destination)) throw new Error('Backup destination must be a new directory');
        return { SnapshotSHA256: await makeSnapshot(shared, destination) };
      });
    },
    async restore(from, digest) {
      return locked(async () => {
        const state = await getState();
        if (await exists(shared)) throw new Error('Restore requires an unset shared data directory');
        const active = await current(state);
        await allStopped(state, active);
        await verifySnapshot(from, digest);
        const stage = await mkdtemp(join(home, '.restore-'));
        try {
          const tree = join(stage, 'shared');
          await copyPayload(from, tree);
          await verifySnapshot(tree, digest);
          await rm(join(tree, 'snapshot.json'));
          await execute(active.node, [join(active.product, 'bin', 'jinka.js'), '--config', join(tree, 'config.json'),
            '--validate-config'], { timeout: 10000, windowsHide: true });
          await rename(tree, shared);
          return { SnapshotSHA256: digest, State: 'RESTORED' };
        } finally { await rm(stage, { recursive: true, force: true }); }
      });
    },
    async launch(entry, args) {
      const noConfig = args.includes('--help') || args.includes('-h') || args.includes('--build-info') ||
        args.includes('--version') || args.includes('-V') || args[0] === 'showcase' && args[1] === 'list';
      const existing = args.findIndex(value => value === '--config' || value.startsWith('--config='));
      const supplied = existing < 0 ? null : args[existing].includes('=') ?
        args[existing].slice('--config='.length) : args[existing + 1];
      if (existing >= 0 && !supplied) throw new Error('Missing --config path');
      const file = supplied || environment.JINKA_CONFIG ? resolve(supplied || environment.JINKA_CONFIG) : configFile;
      const prepare = async () => {
        const state = await getState();
        const active = await current(state);
        if (noConfig) return { active, args, held: null };
        if (file === configFile && !await exists(file)) {
          await mkdir(join(shared, 'state'), { recursive: true, mode: 0o700 });
          await makeDefaultConfig(active.product, file);
        }
        if (!await exists(file)) throw new Error('Missing configured Jinka settings: ' + file);
        if (file !== configFile && !state.Configurations.includes(file)) {
          state.Configurations.push(file);
          await write(state);
        }
        await mkdir(leases, { recursive: true, mode: 0o700 });
        const held = join(leases, randomUUID() + '.json');
        await writeSynced(held, JSON.stringify({ PID: process.pid, Version: active.version, Config: file }), 'wx');
        return { active, args: existing < 0 ? [...args, '--config', file] : args, held };
      };
      const command = noConfig ? await prepare() : await locked(prepare);
      try {
        return await new Promise((done, reject) => {
          const child = spawn(command.active.node, [join(command.active.product, 'bin', entry + '.js'), ...command.args],
            { env: environment, stdio: 'inherit', windowsHide: true });
          const interrupt = () => child.kill('SIGINT');
          const terminate = () => child.kill('SIGTERM');
          const finish = () => {
            process.off('SIGINT', interrupt);
            process.off('SIGTERM', terminate);
          };
          process.on('SIGINT', interrupt);
          process.on('SIGTERM', terminate);
          child.once('error', error => { finish(); reject(error); });
          child.once('exit', (code, signal) => {
            finish();
            done(code ?? (signal === 'SIGINT' ? 130 : 1));
          });
        });
      } finally {
        if (command.held) await rm(command.held, { force: true });
      }
    }
  };
}
