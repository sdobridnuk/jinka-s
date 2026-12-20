// SPDX-License-Identifier: MIT
import { mkdtemp, mkdir, readlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { checkedRun, commitSHA, fileDigest, fileSHA, readJSON, releaseVersion, systemTar, writeJSON } from './ci-common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pack = join(here, 'pack.mjs');
const node = process.execPath;
const { values } = parseArgs({ options: {
  archive: { type: 'string' }, source: { type: 'string' }, version: { type: 'string' }, out: { type: 'string' }
} });
if (!commitSHA.test(values.source) || !releaseVersion.test(values.version)) throw Error('Invalid offline release identity');
const archive = resolve(values.archive);
const platform = process.platform + '-' + process.arch;
const receipt = await readJSON(archive + '.json');
const digest = await fileDigest(archive);
if (receipt.ArtifactSHA256 !== digest || receipt.SourceSHA !== values.source ||
    receipt.Version !== values.version || receipt.Platform !== platform) throw Error('Portable artifact receipt mismatch');

const stage = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'jinka-offline-recovery-'));
try {
  const contents = join(stage, 'portable');
  await mkdir(contents);
  const paths = (await checkedRun(systemTar, ['-tzf', archive])).split(/\r?\n/u);
  if (paths.some(path => path.startsWith('/') || path.includes('\\') || path.includes(':') ||
      path.split('/').includes('..'))) throw Error('Unsafe path in portable distribution');
  await checkedRun(systemTar, ['-xzf', archive, '-C', contents]);
  const raw = join(stage, 'restore.json');
  const args = [pack, 'verify-portable', '--directory', contents, '--out', raw];
  let isolation;
  if (platform === 'linux-x64') {
    const namespace = await readlink('/proc/self/ns/net');
    const verify = `const fs=require('node:fs'), cp=require('node:child_process');
      if(fs.readlinkSync('/proc/self/ns/net')===process.argv[1]) throw Error('Offline namespace was not applied');
      const child=cp.spawnSync(process.execPath,process.argv.slice(2),{stdio:'inherit'});
      process.exit(child.status ?? 1);`;
    const unshare = ['--net', '--setgid', String(process.getgid()), '--setuid', String(process.getuid()),
      '--', node, '-e', verify, namespace, ...args];
    if (process.getuid() === 0) await checkedRun('unshare', unshare);
    else await checkedRun('sudo', ['-n', 'unshare', ...unshare]);
    isolation = 'private-network-namespace';
  } else if (platform === 'win32-x64') {
    const rule = 'JinkaOffline-' + randomUUID();
    const script = `
      $ErrorActionPreference = 'Stop'
      $id = $env:JINKA_OFFLINE_RULE
      $exe = (Get-Item -LiteralPath $env:JINKA_OFFLINE_NODE).FullName
      if ((Get-Service MpsSvc).Status -ne 'Running') { throw 'Windows Firewall service is unavailable' }
      if (@(Get-NetFirewallProfile | Where-Object Enabled -ne True).Count) { throw 'Windows Firewall is disabled' }
      New-NetFirewallRule -Name $id -DisplayName $id -Direction Outbound -Program $exe -Action Block -Profile Any | Out-Null
      try {
        $filter = Get-NetFirewallRule -PolicyStore ActiveStore -Name $id | Get-NetFirewallApplicationFilter
        if ($filter.Program -ne $exe) { throw 'Portable Node was not scoped to the offline rule' }
        & $exe $env:JINKA_OFFLINE_PACK verify-portable --directory $env:JINKA_OFFLINE_DIR --out $env:JINKA_OFFLINE_PROOF
        exit $LASTEXITCODE
      } finally { Remove-NetFirewallRule -Name $id }
    `;
    await checkedRun('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      env: { ...process.env, JINKA_OFFLINE_RULE: rule, JINKA_OFFLINE_NODE: join(contents, 'node', 'node.exe'),
        JINKA_OFFLINE_PACK: pack, JINKA_OFFLINE_DIR: contents, JINKA_OFFLINE_PROOF: raw }
    });
    isolation = 'windows-firewall-program-deny';
  } else throw Error('Unsupported offline platform');
  const result = await readJSON(raw);
  if (result.OfflineRestore !== 'PASS' || !fileSHA.test(result.RestoredRegistrySHA256) ||
      !fileSHA.test(result.RestoredLedgerSHA256)) throw Error('Offline Registry and Ledger restore could not be verified');
  await writeJSON(resolve(values.out), { Schema: 1, Version: values.version, SourceSHA: values.source, Platform: platform,
    NetworkIsolation: isolation, PortableSHA256: digest, Health: 'PASS', Restore: result.OfflineRestore,
    RegistrySHA256: result.RestoredRegistrySHA256, LedgerSHA256: result.RestoredLedgerSHA256, Verification: result });
  console.log(`${platform}: offline health and recovery passed`);
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 3 });
}
