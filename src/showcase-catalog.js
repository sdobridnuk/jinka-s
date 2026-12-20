// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
export const catalogRoot = fileURLToPath(new URL('../docs/showcase/', import.meta.url));
export const validateScenario = (m, folder) => {
  if (m.Version !== 1 || m.ScenarioID !== folder || !/^[A-Z][A-Z_]+$/u.test(folder) ||
    !/^S\d\d$/u.test(m.Alias) || !Number.isSafeInteger(m.WorkerRequirements) || m.WorkerRequirements < 1 ||
    m.ProjectFixture !== folder || m.FallbackRecording !== 'recordings/' + folder ||
    !['DisplayName','Audience','Description','MissionPrompt','Provenance'].every(k => typeof m[k] === 'string' && m[k].trim()) ||
    !['local','live','replay'].every(v => m.ExecutionMode?.includes(v) && m.AuthorizationRequirements?.[v]) ||
    !['ScenePlan','ExpectedEvents','AcceptanceCriteria','RuntimeRequirements'].every(k => Array.isArray(m[k]) && m[k].length)) {
    throw new Error('Invalid scenario manifest: ' + folder);
  }
  return m;
};
export const scenarios = () => readdirSync(catalogRoot, { withFileTypes: true }).filter(d => d.isDirectory() && /^[A-Z][A-Z_]+$/u.test(d.name)).map(d =>
  validateScenario(JSON.parse(readFileSync(join(catalogRoot,d.name,'FIXTURE_MANIFEST.json'),'utf8')),d.name)).sort((a,b)=>a.Alias.localeCompare(b.Alias));
export const scenarioByID = id => {
  const m = scenarios().find(s => s.ScenarioID === id?.toUpperCase() || s.Alias === id?.toUpperCase());
  if (!m) throw new Error('Unknown scenario ' + id);
  return m;
};
