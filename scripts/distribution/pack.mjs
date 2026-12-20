#!/usr/bin/env node
// SPDX-License-Identifier: MIT

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  distributionDigest, distributionNodeRange, platformName, requiredPlatformFiles, supportedPlatforms, validateListedFiles
} from '../../src/distribution/installed.js';
import { artifact, copy, fileManifest, manifestDigest, readJSON, registryURL, temporaryDirectory, writeJSON }
  from './package-tools.mjs';
import { buildPortable, verifyGlobal, verifyPortable } from './portable.mjs';

const source = fileURLToPath(new URL('../../', import.meta.url));
const editions = {
  private: { PackageName: '@sdobridnuk/jinka', Command: 'jinka' },
  public: { PackageName: '@sdobridnuk/jinka-s', Command: 'jinka-s' }
};
const required = ['bin', 'src', 'src/distribution/installed.js', 'src/distribution/manager.js',
  'templates', 'plugin', 'config/jinka.schema.json', 'config/jinka.portable.example.json', 'native/JinkaJobHost.cs'];
const optional = ['README.md', 'README.ru.md', 'LICENSE.txt', 'LICENSE', 'NOTICE', 'NOTICE.md', 'THIRD-PARTY-NOTICES.md', 'AUTHORS.md', 'LICENSES',
  'config/agent-commitment.schema.json', 'config/frozen-model-snapshot-2026-11-21.json',
  'config/model-reputation-rules.json', 'config/jinka.example.json', 'config/model-tiers.example.json',
  'config/engineering-ai-team.example.json', 'config/profiles.example.json',
  'config/ai-team-connections.schema.json', 'config/ai-team-connections.example.json', 'docs/ai-teams-connections.md',
  'runtime/showcase',
  'runtime/sponsor-demo/WORKER.mjs', 'docs/showcase', 'docs/missions/S01_LIVE_V2/MISSION_PROMPT.md',
  'docs/missions/S01_LIVE_V2/team.json', 'docs/benchmarks/REAL_SCREENING_001/METRICS.json',
  'docs/benchmarks/REAL_BENCHMARK_002/METRICS.json', 'docs/benchmarks/REAL_BENCHMARK_002/DEEPSEEK_1017_EVIDENCE.json'];

const options = Object.fromEntries([
  'edition', 'version', 'tag', 'source-sha', 'source-tree', 'source-root', 'out', 'platform-dir', 'jobhost',
  'registry', 'repository', 'package-dir', 'node-root', 'source-archive', 'prefix', 'directory'
].map(key => [key, { type: 'string' }]));

const { values, positionals } = parseArgs({ options, allowPositionals: true });
const [action] = positionals;
const selected = editions[values.edition];
const pathArgument = key => {
  if (!values[key]) throw new Error('Missing --' + key);
  return resolve(values[key]);
};

function releaseIdentity() {
  if (!selected || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/.test(values.version ?? '') ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,100}$/.test(values.tag ?? '') ||
      !/^[a-f0-9]{40,64}$/.test(values['source-sha'] ?? '') || !/^[a-f0-9]{40,64}$/.test(values['source-tree'] ?? ''))
    throw new Error('Provide --edition private|public, --version, --tag, --source-sha and --source-tree');
  return { Schema: 1, ...selected, Version: values.version, GitTag: values.tag, SourceSHA: values['source-sha'],
    SourceTree: values['source-tree'], NodeRange: distributionNodeRange };
}

function validateExport(input, identity) {
  const proof = readJSON(join(input, 'jinka-source.json'));
  if (proof.schema !== 1 || proof.package !== '@sdobridnuk/jinka-s' ||
      proof.sourceCommit !== identity.SourceSHA || proof.sourceTree !== identity.SourceTree ||
      !Array.isArray(proof.files)) throw new Error('Source export does not match the requested release identity');
  const files = Object.fromEntries(proof.files.map(row => [row.path, row.sha256]));
  if (Object.keys(files).length !== proof.files.length) throw new Error('Duplicate file in source export manifest');
  validateListedFiles(input, files);
}

function rootRegistry() {
  if (values.edition === 'private' && !values.registry) throw new Error('Private packaging requires an explicit --registry');
  return registryURL(values.registry ?? 'https://registry.npmjs.org/');
}

function repository(root, edition) {
  const entry = readJSON(join(root, 'package.json')).repository;
  const configured = values.repository ?? entry?.url;
  if (!configured) return undefined;
  const url = new URL(configured.replace(/^git\+/, ''));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Package repository must use an HTTPS source URL');
  if (edition === 'public' && url.href !== 'https://github.com/sdobridnuk/jinka-s.git')
    throw new Error('Public packaging requires source export repository metadata for Jinka S');
  return { type: 'git', url: 'git+' + url.href };
}

function assertNativeJobHost(stage) {
  const [binary, build] = requiredPlatformFiles['win32-x64'];
  const executable = join(stage, binary);
  const receipt = readJSON(join(stage, build));
  const bytes = readFileSync(executable);
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : bytes.length;
  if (bytes.toString('ascii', 0, 2) !== 'MZ' || pe + 6 > bytes.length ||
      bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 ||
      receipt.ProtocolVersion !== 1 || receipt.Architecture !== 'x64' ||
      receipt.ExecutableSHA256 !== distributionDigest(executable) ||
      receipt.SourceSHA256 !== distributionDigest(join(source, 'native/JinkaJobHost.cs')) ||
      execFileSync(executable, ['probe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim() !== 'JINKA_JOBHOST/1 x64')
    throw new Error('Windows platform package requires a qualified x64 JobHost and matching build receipt');
}

function platformPackage(identity, out, stage) {
  const platform = platformName();
  if (values.edition === 'public') validateExport(source, identity);
  for (const file of requiredPlatformFiles[platform]) {
    if (platform === 'win32-x64' && values.jobhost) {
      mkdirSync(dirname(join(stage, file)), { recursive: true });
      writeFileSync(join(stage, file), readFileSync(join(resolve(values.jobhost), basename(file))), { flag: 'wx' });
    } else copy(source, stage, file);
  }
  if (platform === 'win32-x64') assertNativeJobHost(stage);
  const name = identity.PackageName + '-' + platform;
  const files = requiredPlatformFiles[platform];
  for (const license of ['LICENSE', 'LICENSE.txt', 'LICENSES', 'AUTHORS.md', 'NOTICE', 'NOTICE.md', 'THIRD-PARTY-NOTICES.md'])
    if (existsSync(join(source, license))) copy(source, stage, license);
  writeJSON(join(stage, 'package.json'), {
    name, version: identity.Version, description: 'Jinka ' + platform + ' platform runtime',
    os: [process.platform], cpu: ['x64'], engines: { node: identity.NodeRange }, license: 'MIT',
    repository: repository(source, values.edition),
    files: [...files, 'platform.json', 'LICENSES', 'AUTHORS.md', 'NOTICE', 'NOTICE.md', 'THIRD-PARTY-NOTICES.md']
  });
  writeJSON(join(stage, 'platform.json'), {
    Schema: 1, Platform: platform, Name: name, Version: identity.Version, SourceSHA: identity.SourceSHA,
    Files: fileManifest(stage, files),
    ...(platform === 'win32-x64' ? { BuildReceipt: readJSON(join(stage, files[1])) } : {})
  });
  const receipt = { ...artifact(out, stage), Platform: platform, SourceSHA: identity.SourceSHA,
    ManifestSHA256: distributionDigest(join(stage, 'platform.json')) };
  writeJSON(join(out, 'platform-' + platform + '.json'), receipt);
  return receipt;
}

function rootLock(input, meta, platforms) {
  const lock = readJSON(join(input, 'package-lock.json'));
  const packages = Object.fromEntries(Object.entries(lock.packages).filter(([path, row]) => path && !row.dev));
  const dependencies = Object.fromEntries(Object.keys(meta.dependencies).map(name => {
    const packageEntry = packages['node_modules/' + name];
    if (!packageEntry?.version || !packageEntry.integrity) throw new Error('Missing locked dependency: ' + name);
    return [name, packageEntry.version];
  }));
  for (const item of platforms) {
    packages['node_modules/' + item.Name] = {
      version: item.Version, integrity: item.Integrity, license: 'MIT', optional: true,
      os: [item.Platform.split('-')[0]], cpu: ['x64'], engines: meta.engines
    };
  }
  lock.name = meta.name;
  lock.version = meta.version;
  lock.packages = { '': { name: meta.name, version: meta.version, license: meta.license,
    dependencies, optionalDependencies: meta.optionalDependencies, engines: meta.engines, bin: meta.bin }, ...packages };
  return { dependencies, lock };
}

function rootPackage(identity, out, stage) {
  const input = values.edition === 'public' ? pathArgument('source-root') : resolve(values['source-root'] ?? source);
  if (values.edition === 'public' || existsSync(join(input, 'jinka-source.json'))) validateExport(input, identity);
  const platformsDir = pathArgument('platform-dir');
  const platforms = supportedPlatforms.map(platform => {
    const item = readJSON(join(platformsDir, 'platform-' + platform + '.json'));
    if (item.Platform !== platform || item.Name !== identity.PackageName + '-' + platform ||
        item.Version !== identity.Version || item.SourceSHA !== identity.SourceSHA ||
        item.Filename !== item.Name.slice(1).replace('/', '-') + '-' + identity.Version + '.tgz' ||
        !/^sha512-[A-Za-z0-9+/=]+$/.test(item.Integrity ?? '') ||
        !/^[0-9a-f]{64}$/.test(item.ManifestSHA256 ?? '') ||
        item.SHA256 !== distributionDigest(join(platformsDir, item.Filename)))
      throw new Error('Platform artifact does not match root release: ' + platform);
    const integrity = 'sha512-' + createHash('sha512').update(readFileSync(join(platformsDir, item.Filename))).digest('base64');
    if (item.Integrity !== integrity) throw new Error('Platform npm integrity does not match its tarball: ' + platform);
    return item;
  });
  for (const path of required.filter(path => !required.some(parent => path.startsWith(parent + '/')))) copy(input, stage, path);
  for (const path of optional.filter(path => existsSync(join(input, path)))) copy(input, stage, path);
  for (const path of [...required, 'bin/jinka-distribution.js', 'bin/jinka.js', 'bin/jinka-controller.js',
    'bin/jinka-control.js', 'bin/jinka-tui.js'])
    if (!existsSync(join(stage, path))) throw new Error('Missing required product path: ' + path);
  if (!['LICENSE', 'LICENSE.txt'].some(file => existsSync(join(stage, file)))) throw new Error('Missing product license');
  const upstream = readJSON(join(input, 'package.json'));
  if (values.edition === 'public' && upstream.name !== identity.PackageName)
    throw new Error('Public package must be built from the reviewed Jinka S source export');
  const entries = Object.keys(upstream.bin).filter(name => /^jinka(?:-[a-z-]+)?$/.test(name));
  const bin = Object.fromEntries(entries.map(name => {
    const output = identity.Command + name.slice('jinka'.length);
    const file = 'bin/' + output + '-entry.js';
    writeFileSync(join(stage, file), '#!/usr/bin/env node\n// SPDX-License-Identifier: MIT\n' +
      "import { dispatch } from './jinka-distribution.js';\n" + 'await dispatch(' + JSON.stringify(name) + ');\n', { flag: 'wx', mode: 0o755 });
    return [output, file];
  }));
  const registry = rootRegistry();
  const meta = {
    name: identity.PackageName, version: identity.Version, description: upstream.description, bin, type: 'module',
    license: upstream.license, author: upstream.author, contributors: upstream.contributors,
    repository: repository(input, values.edition),
    engines: { node: identity.NodeRange }, os: ['linux', 'win32'], cpu: ['x64'],
    dependencies: upstream.dependencies, optionalDependencies: Object.fromEntries(platforms.map(item => [item.Name, item.Version])),
    files: ['bin', 'src', 'templates', 'plugin', 'native', 'config', 'runtime', 'docs', 'LICENSES',
      'AUTHORS.md', 'NOTICE', 'NOTICE.md', 'README.ru.md', 'THIRD-PARTY-NOTICES.md', 'npm-shrinkwrap.json', 'jinka-distribution.json'],
    publishConfig: { registry, access: values.edition === 'public' ? 'public' : 'restricted' }
  };
  const { dependencies, lock } = rootLock(input, meta, platforms);
  writeJSON(join(stage, 'package.json'), { ...meta, dependencies });
  writeJSON(join(stage, 'npm-shrinkwrap.json'), lock);
  const files = fileManifest(stage);
  const release = {
    ...identity, CoreSHA256: manifestDigest(files, path => /^(src|templates|plugin)\//.test(path)),
    Platforms: Object.fromEntries(platforms.map(item => [item.Platform, item])), Files: files
  };
  writeJSON(join(stage, 'jinka-distribution.json'), release);
  const root = artifact(out, stage);
  const receipt = { ...identity, CoreSHA256: release.CoreSHA256, Root: root, Platforms: platforms };
  writeJSON(join(out, 'package-set.json'), receipt);
  return receipt;
}

async function main() {
  if (positionals.length !== 1) throw new Error('Use platform, root, portable, verify-install or verify-portable');
  if (action === 'verify-portable') return verifyPortable(pathArgument('directory'), values.out);
  if (action === 'verify-install') {
    if (!selected || !values.version || !values['source-sha']) throw new Error('Provide --edition, --version and --source-sha');
    return verifyGlobal(pathArgument('prefix'), selected.PackageName, values.version, values['source-sha'], values.out);
  }
  if (!['platform', 'root', 'portable'].includes(action)) throw new Error('Unknown packaging command: ' + action);
  const identity = releaseIdentity();
  const out = pathArgument('out');
  mkdirSync(out, { recursive: true });
  const stage = temporaryDirectory(out, 'package');
  try {
    if (action === 'platform') return platformPackage(identity, out, stage);
    if (action === 'root') return rootPackage(identity, out, stage);
    return await buildPortable({ identity, out, stage, packageDir: pathArgument('package-dir'), nodeRoot: pathArgument('node-root'),
      sourceArchive: pathArgument('source-archive'), registry: rootRegistry() });
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

try { console.log(JSON.stringify(await main(), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
