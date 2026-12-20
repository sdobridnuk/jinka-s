// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { clipMiddleParts, clipParts, fieldParts, plainText, separatorPart, statePart, textPart, textWidth } from './mission-tui-theme.js';

const repositoryName = (project) => {
  const remote = project?.GitRepository ?? project?.Repository ?? null;
  if (remote) return String(remote).replace(/\.git$/i, '').split(/[\\/:]/).filter(Boolean).at(-1);
  const root = project?.RootDirectory ?? null;
  return root ? String(root).split(/[\\/]/).filter(Boolean).at(-1) : null;
};

export const resolveProjectContext = ({ current = null, activeProject = null, projects = [], sidebarProject = null } = {}) => {
  const selectedID = current?.ProjectID ?? null;
  const sources = { selected: selectedID, controller: activeProject ?? null, sidebar: sidebarProject ?? null };
  const disagreeing = [sources.controller, sources.sidebar].filter((id) => id && selectedID && id !== selectedID);
  const projectID = selectedID ?? (sources.controller && sources.sidebar && sources.controller !== sources.sidebar ?
    null : sources.controller ?? sources.sidebar);
  const mismatch = disagreeing.length > 0 ||
    (!selectedID && sources.controller && sources.sidebar && sources.controller !== sources.sidebar);
  const meta = projects.find((project) => project.ProjectID === projectID) ?? (current?.ProjectID === projectID ? current : null);
  return { projectID, mismatch, sources, displayName: meta?.DisplayName ?? projectID ?? null,
    repository: repositoryName(meta), root: meta?.RootDirectory ?? null, baseBranch: meta?.DefaultBranch ?? null };
};

export const clipMiddle = (text, width) => {
  const value = String(text ?? '');
  if (value.length <= width) return value;
  if (width <= 1) return '…'.slice(0, width);
  const tail = Math.ceil((width - 1) * 0.6); const head = width - 1 - tail;
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
};

export const projectHeaderParts = (context, width = 100) => {
  const brand = textPart('JINKA', 'focus');
  let parts;
  if (context.mismatch) parts = [brand, separatorPart(), statePart('PROJECT CONTEXT MISMATCH', 'ERROR'), separatorPart(),
    ...fieldParts('selected', context.sources.selected ?? '-', ':'), textPart(' '),
    ...fieldParts('controller', context.sources.controller ?? '-', ':'), textPart(' '),
    ...fieldParts('sidebar', context.sources.sidebar ?? '-', ':')];
  else if (!context.projectID) parts = [brand, separatorPart(), ...fieldParts('PROJECT', 'none selected', ': ')];
  else {
    const prefix = [brand, separatorPart(), ...fieldParts('PROJECT', '', ': ')];
    const id = context.displayName === context.projectID ? [] : [
      separatorPart(' ['), textPart(context.projectID, 'muted'), separatorPart(']')];
    const room = width - textWidth(plainText([...prefix, ...id]));
    const name = [textPart(context.displayName ?? context.projectID, 'bright')];
    parts = [...prefix, ...(room > 0 ? clipParts(name, room) : name), ...id];
    for (const [label, value, role] of [
      ['REPOSITORY', context.repository, 'bright'], ['ROOT', context.root, 'path'], ['BASE', context.baseBranch, 'value']
    ]) {
      if (!value) continue;
      const next = [separatorPart(), ...fieldParts(label, textPart(value, role), ': ')];
      const remaining = width - textWidth(plainText(parts));
      if (textWidth(plainText(next)) <= remaining) parts.push(...next);
      else if (label === 'ROOT' && remaining > 16) {
        parts.push(separatorPart(), ...fieldParts(label, clipMiddleParts([textPart(value, role)], remaining - 9), ': '));
      }
    }
  }
  return clipMiddleParts(parts, width);
};

export const projectHeader = (context, width = 100) => plainText(projectHeaderParts(context, width));
