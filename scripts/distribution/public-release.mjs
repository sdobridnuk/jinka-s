// SPDX-License-Identifier: MIT
import { lstat, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkedRun, commitSHA, fileDigest, fileSHA, packageNames, platforms, readJSON, readPackMetadata, releaseVersion,
  systemTar } from './ci-common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const registry = 'https://registry.npmjs.org/';
const repository = 'git+https://github.com/sdobridnuk/jinka-s.git';
const fileName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,135}$/u;
const requireEvidence = (condition, explanation) => { if (!condition) throw Error(explanation); };
const put = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const receiptFile = name => name + '.json';
const manifestName = 'jinka-s-release.json';

function identity({ version, tag, publicCommit }, source) {
  requireEvidence(releaseVersion.test(version) && tag === 'v' + version && commitSHA.test(publicCommit),
    'Public release tag, version and checkout must agree');
  requireEvidence(source.schema === 1 && source.package === '@sdobridnuk/jinka-s' &&
    commitSHA.test(source.sourceCommit) && commitSHA.test(source.sourceTree), 'Missing public export identity');
  return { Version: version, GitTag: tag, PublicCommit: publicCommit, SourceSHA: source.sourceCommit, SourceTree: source.sourceTree };
}

async function fileIdentity(directory, name) {
  requireEvidence(fileName.test(name) && basename(name) === name, 'Unsafe release artifact basename');
  const file = join(directory, name);
  const metadata = await lstat(file);
  requireEvidence(metadata.isFile() && metadata.size > 0, 'Release artifact must be a nonempty regular file');
  return { Filename: name, SHA256: await fileDigest(file), Bytes: metadata.size };
}

function readbackMatches(record, release, platform) {
  return record?.Version === release.Version && record.SourceSHA === release.SourceSHA && record.Platform === platform;
}

async function packageEvidence(directory, packageSet, release) {
  const expected = packageNames('public', release.Version);
  requireEvidence(packageSet.PackageName === '@sdobridnuk/jinka-s' && packageSet.Version === release.Version &&
    packageSet.GitTag === release.GitTag && packageSet.SourceSHA === release.SourceSHA &&
    packageSet.SourceTree === release.SourceTree && fileSHA.test(packageSet.CoreSHA256), 'Public package set identity mismatch');
  return Promise.all(expected.map(async (entry, index) => {
    const row = index === platforms.length ? packageSet.Root : packageSet.Platforms.find(
      item => item.Platform === platforms[index]
    );
    const bytes = await fileIdentity(directory, entry.file);
    const meta = readPackMetadata(join(directory, entry.file));
    const integrity = 'sha512-' + await fileDigest(join(directory, entry.file), 'sha512', 'base64');
    requireEvidence(meta.name === entry.name && meta.version === release.Version && meta.license === 'MIT' &&
      meta.repository?.url === repository && row?.Filename === entry.file && row?.Name === entry.name &&
      row.SHA256 === bytes.SHA256 && row.Bytes === bytes.Bytes && row.Integrity === integrity,
    'A public npm tarball does not match the approved package set');
    return { ...bytes, Name: meta.name, Integrity: integrity };
  }));
}

async function platformEvidence(directory, packageSet, release, packages, platform) {
  const archive = 'jinka-s-' + release.Version + '-' + platform + '.portable.tar.gz';
  const installed = await readJSON(join(directory, 'install-' + platform + '.json'));
  const offline = await readJSON(join(directory, 'offline-' + platform + '.json'));
  const portable = await readJSON(join(directory, receiptFile(archive)));
  const node = await readJSON(join(directory, 'node-' + platform + '.json'));
  const sbom = await readJSON(join(directory, 'sbom-' + platform + '.cdx.json'));
  const bytes = await fileIdentity(directory, archive);
  const networkIsolation = platform === 'linux-x64' ? 'private-network-namespace' : 'windows-firewall-program-deny';
  requireEvidence(readbackMatches(installed, release, platform) && installed.Edition === 'public' &&
    installed.Registry === 'isolated-registry' && installed.RootSHA256 === packages.at(-1).SHA256 &&
    installed.Installs?.length === 3 && installed.Installs.every((row, index) => row.Number === index + 1 &&
      row.Status === 'PASS' && row.Build?.SourceCommitSha === release.SourceSHA && row.TimeToHealthMs > 0) &&
    installed.SyntheticMission === 'PASS', 'Public installed-package or synthetic mission acceptance is missing');
  requireEvidence(readbackMatches(portable, release, platform) && bytes.SHA256 === portable.ArtifactSHA256 &&
    portable.CoreSHA256 === packageSet.CoreSHA256 && portable.RootIntegrity === packages.at(-1).Integrity &&
    readbackMatches(offline, release, platform) && offline.PortableSHA256 === bytes.SHA256 &&
    offline.Restore === 'PASS' && offline.Health === 'PASS' && offline.NetworkIsolation === networkIsolation &&
    fileSHA.test(offline.RegistrySHA256) && fileSHA.test(offline.LedgerSHA256), 'Public portable archive or offline receipt mismatch');
  requireEvidence(node.Platform === platform && node.Version === '24.19.0' && fileSHA.test(node.SHA256),
    'Missing pinned Node runtime provenance');
  requireEvidence(sbom.bomFormat === 'CycloneDX' && Array.isArray(sbom.components) && sbom.components.length > 0,
    'Missing CycloneDX dependency SBOM');
  return { Platform: platform, Installs: 3, SyntheticMission: 'PASS', OfflineRestore: 'PASS', Archive: archive,
    NodeSHA256: node.SHA256, InstallTimeToHealthMs: installed.Installs.map(row => row.TimeToHealthMs),
    RegistrySHA256: offline.RegistrySHA256, LedgerSHA256: offline.LedgerSHA256 };
}

async function binaryReview(directory, packageSet, release, evidence) {
  const windows = packageSet.Platforms.find(row => row.Platform === 'win32-x64');
  requireEvidence(windows && fileSHA.test(windows.ManifestSHA256), 'Missing native JobHost build manifest');
  const metadata = JSON.parse(await checkedRun(systemTar, ['-xOf', join(directory, windows.Filename), 'package/platform.json']));
  const jobhost = metadata.BuildReceipt?.ExecutableSHA256;
  requireEvidence(fileSHA.test(jobhost) && metadata.Version === release.Version &&
    metadata.SourceSHA === release.SourceSHA && metadata.BuildReceipt.Architecture === 'x64',
  'Missing audited native JobHost build receipt');
  const winArchive = evidence.find(row => row.Platform === 'win32-x64').Archive;
  const review = {
    [windows.Filename + '!/package/runtime/bin/JinkaJobHost.exe']: {
      sha256: jobhost, license: 'MIT', review: 'Native JobHost build receipt and MIT source notice',
    },
    [winArchive + '!/app/node_modules/@sdobridnuk/jinka-s-win32-x64/runtime/bin/JinkaJobHost.exe']: {
      sha256: jobhost, license: 'MIT', review: 'Identical qualified platform component and MIT source notice',
    },
  };
  for (const row of evidence) {
    const node = row.Platform === 'win32-x64' ? 'node.exe' : 'node';
    review[row.Archive + '!/node/' + node] = {
      sha256: row.NodeSHA256, license: 'MIT', review: 'Pinned nodejs.org distribution and accompanying Node LICENSE',
    };
  }
  return review;
}

async function directoryFiles(directory, omit = []) {
  const entries = (await readdir(directory)).filter(name => !omit.includes(name)).sort();
  return Promise.all(entries.map(name => fileIdentity(directory, name)));
}

async function audit(directory, binaryPath) {
  return JSON.parse(await checkedRun(process.execPath, [join(here, 'audit-public.mjs'), '--kind', 'artifacts',
    '--root', directory, '--binary-review', binaryPath]));
}

async function seal(directory, release, sourcePath) {
  const packageSet = await readJSON(join(directory, 'package-set.json'));
  const packages = await packageEvidence(directory, packageSet, release);
  const evidence = await Promise.all(platforms.map(platform => platformEvidence(directory, packageSet, release, packages, platform)));
  const review = await binaryReview(directory, packageSet, release, evidence);
  const binaryPath = join(directory, 'binary-rights.json');
  await put(binaryPath, review);
  const scan = await audit(directory, binaryPath);
  requireEvidence(scan.result === 'PASS', 'Public archive and binary audit failed');
  const manifest = { Schema: 1, ...release, SourceManifestSHA256: await fileDigest(sourcePath),
    CoreSHA256: packageSet.CoreSHA256, Packages: packages, Evidence: evidence, ArchiveAudit: scan,
    Files: await directoryFiles(directory) };
  await put(join(directory, manifestName), manifest);
  return manifest;
}

async function verify(directory, release, sourcePath, expectedSource, expectedRelease) {
  const path = join(directory, manifestName);
  requireEvidence(fileSHA.test(expectedSource) && fileSHA.test(expectedRelease) &&
    await fileDigest(sourcePath) === expectedSource && await fileDigest(path) === expectedRelease,
  'Both exact public manifests require explicit approval');
  const manifest = await readJSON(path);
  requireEvidence(manifest.Schema === 1 && manifest.SourceManifestSHA256 === expectedSource &&
    Object.entries(release).every(([key, value]) => manifest[key] === value) &&
    manifest.ArchiveAudit?.result === 'PASS' && JSON.stringify(manifest.Files) ===
      JSON.stringify(await directoryFiles(directory, [manifestName])),
  'Public release files differ from the approved manifest');
  const packageSet = await readJSON(join(directory, 'package-set.json'));
  const packages = await packageEvidence(directory, packageSet, release);
  const evidence = await Promise.all(platforms.map(platform => platformEvidence(directory, packageSet, release, packages, platform)));
  requireEvidence(JSON.stringify(packages) === JSON.stringify(manifest.Packages) &&
    JSON.stringify(evidence) === JSON.stringify(manifest.Evidence), 'Approved release evidence mismatch');
  await audit(directory, join(directory, 'binary-rights.json'));
  return manifest;
}

async function npmIntegrity(name, version) {
  // An npm response is trusted only for an exact name and version.
  const response = await fetch(registry + encodeURIComponent(name) + '/' + encodeURIComponent(version),
    { signal: AbortSignal.timeout(20000), redirect: 'error' });
  if (response.status === 404) return null;
  requireEvidence(response.ok, 'Unable to verify immutable public npm version');
  const metadata = await response.json();
  requireEvidence(metadata.name === name && metadata.version === version && /^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(
    metadata.dist?.integrity ?? ''
  ), 'Unexpected public npm version metadata');
  return metadata.dist.integrity;
}

async function publish(directory, manifest) {
  requireEvidence(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'sdobridnuk/jinka-s' &&
    process.env.GITHUB_REF === 'refs/tags/' + manifest.GitTag, 'Public publishing must run in its approved tag workflow');
  const previous = await Promise.all(manifest.Packages.map(row => npmIntegrity(row.Name, manifest.Version)));
  requireEvidence(previous.every((integrity, index) => integrity === null || integrity === manifest.Packages[index].Integrity),
    'An immutable npm version already contains different bytes');
  const prerelease = manifest.Version.includes('-');
  const stagedTag = 'jinka-s-verified-' + manifest.Version.replace(/[^a-zA-Z0-9-]/gu, '-');
  for (const [index, row] of manifest.Packages.entries()) {
    if (previous[index] === null) {
      // Platform packages may be resolved by their exact version. Only a
      // verified root package may become the unqualified installation target.
      const tag = index === manifest.Packages.length - 1 && !prerelease ? 'latest' : stagedTag;
      console.log(await checkedRun('npm', ['publish', join(directory, row.Filename), '--provenance',
        '--access', 'public', '--tag', tag, '--registry', registry]));
    }
    requireEvidence(await npmIntegrity(row.Name, manifest.Version) === row.Integrity,
      'npm registry readback does not match the approved artifact');
  }
}

const options = Object.fromEntries([
  'directory', 'source-manifest', 'version', 'tag', 'public-commit', 'approved-source', 'approved-release',
].map(name => [name, { type: 'string' }]));
const { values, positionals } = parseArgs({ options, allowPositionals: true });
const action = positionals[0];
requireEvidence(positionals.length === 1 && ['seal', 'verify', 'publish'].includes(action),
  'Use seal, verify or publish');
const directory = resolve(values.directory);
const sourcePath = resolve(values['source-manifest']);
const release = identity({ ...values, publicCommit: values['public-commit'] }, await readJSON(sourcePath));
const manifest = action === 'seal' ? await seal(directory, release, sourcePath) :
  await verify(directory, release, sourcePath, values['approved-source'], values['approved-release']);
if (action === 'publish') await publish(directory, manifest);
console.log(JSON.stringify({ Version: manifest.Version, SourceManifestSHA256: manifest.SourceManifestSHA256,
  ReleaseManifestSHA256: await fileDigest(join(directory, manifestName)) }));
