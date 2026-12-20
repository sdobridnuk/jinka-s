// SPDX-License-Identifier: MIT
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkedRun, commitSHA, editionStem, fileDigest, npmCLI, packageNames, writeJSON } from './ci-common.mjs';
import { qualificationRegistry } from './qualification-registry.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pack = join(here, 'pack.mjs');
const node = process.execPath;

export async function freshInstalls({ directory, edition, version, source, out, sbom, syntheticTest }) {
  const command = editionStem(edition);
  const rootPackage = packageNames(edition, version).at(-1);
  const expectedIntegrity = await fileDigest(join(directory, rootPackage.file));
  if (!commitSHA.test(source)) throw Error('Expected the immutable source SHA');
  const platform = process.platform + '-' + process.arch;
  const root = await mkdtemp(join(tmpdir(), 'jinka-clean-installs-'));
  const registry = await qualificationRegistry(directory, edition, version);
  try {
    const installs = [];
    for (let count = 1; count <= 3; count += 1) {
      const state = join(root, String(count));
      const prefix = join(state, 'global npm');
      const config = join(state, 'npmrc');
      const global = join(state, 'global-npmrc');
      await mkdir(state);
      await writeFile(config, '@sdobridnuk:registry=' + registry.url + '\n');
      await writeFile(global, '');
      const env = {
        ...process.env, HOME: state, USERPROFILE: state, XDG_CONFIG_HOME: join(state, 'config'),
        XDG_STATE_HOME: join(state, 'state'), LOCALAPPDATA: join(state, 'local'), APPDATA: join(state, 'roaming'),
        npm_config_prefix: prefix, npm_config_cache: join(state, 'cache'),
        npm_config_userconfig: config, npm_config_globalconfig: global,
        npm_config_registry: 'https://registry.npmjs.org/', npm_config_update_notifier: 'false',
        npm_config_audit: 'false', npm_config_fund: 'false'
      };
      for (const name of Object.keys(env)) {
        if (/^(?:JINKA_|NODE_AUTH_TOKEN$|NPM_TOKEN$|GH_TOKEN$|GITHUB_TOKEN$|OPENAI_|CODEX_|ANTHROPIC_)/iu.test(name)) delete env[name];
      }
      const start = performance.now();
      await checkedRun(node, [npmCLI(), 'install', '-g', rootPackage.name + '@' + version], { cwd: state, env });
      const binary = join(prefix, process.platform === 'win32' ? command + '.cmd' : 'bin/' + command);
      const launcherOutput = process.platform === 'win32'
        ? await checkedRun('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '& $env:JINKA_QUALIFICATION_LAUNCHER --build-info; exit $LASTEXITCODE'], {
          cwd: state, env: { ...env, JINKA_QUALIFICATION_LAUNCHER: binary }
        })
        : await checkedRun(binary, ['--build-info'], { cwd: state, env });
      const build = JSON.parse(launcherOutput);
      if (build.SourceCommitSha !== source) throw Error('Installed launcher resolved a different source SHA');
      const result = await checkedRun(node, [pack, 'verify-install', '--edition', edition, '--version', version,
        '--source-sha', source, '--prefix', prefix], { cwd: state, env });
      installs.push({ Number: count, Status: 'PASS', TimeToHealthMs: Math.round(performance.now() - start),
        Build: build, Verification: JSON.parse(result) });
      const installed = join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules', rootPackage.name);
      if (count === 1 && sbom) {
        const bill = JSON.parse(await checkedRun(node, [npmCLI(), 'sbom', '--omit=dev', '--sbom-format=cyclonedx'],
          { cwd: installed, env }));
        delete bill.serialNumber;
        if (bill.metadata) delete bill.metadata.timestamp;
        await writeJSON(sbom, bill);
      }
      if (count === 1 && syntheticTest) {
        await checkedRun(node, ['--test', resolve(syntheticTest)], {
          cwd: state, env: { ...env, JINKA_TEST_PRODUCT_ROOT: installed }
        });
        installs[0].SyntheticMission = 'PASS';
      }
    }
    const result = { Schema: 1, Edition: edition, Version: version, SourceSHA: source,
      Platform: platform, RootSHA256: expectedIntegrity, Registry: 'isolated-registry', Installs: installs,
      ...(installs[0].SyntheticMission === 'PASS' ? { SyntheticMission: 'PASS' } : {}) };
    await writeJSON(out, result);
    return result;
  } finally {
    await registry.close();
    await rm(root, { force: true, recursive: true, maxRetries: 3 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    directory: { type: 'string' }, edition: { type: 'string' }, version: { type: 'string' },
    source: { type: 'string' }, out: { type: 'string' }, sbom: { type: 'string' },
    'synthetic-test': { type: 'string' }
  } });
  const result = await freshInstalls({ ...values, syntheticTest: values['synthetic-test'],
    directory: resolve(values.directory), out: resolve(values.out) });
  console.log(`${result.Platform}: ${result.Installs.length}/3 installed package and Controller checks passed`);
}
