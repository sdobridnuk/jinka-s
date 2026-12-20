// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const define = (Command, Description, Category, Usage, Arguments = [], Aliases = [], Availability = 'always') =>
  Object.freeze({ Command, Description, Category, Usage, Arguments, Aliases, Handler: Command, Availability });

export const commandRegistry = Object.freeze([
  define('/projects', 'List registered projects', 'Projects', '/projects'),
  define('/project list', 'List registered projects', 'Projects', '/project list'),
  define('/project select', 'Select a project', 'Projects', '/project select PROJECT_ID', ['projectID']),
  define('/project status', 'Show project status', 'Projects', '/project status'),
  define('/project history', 'Show project prompt history', 'Projects', '/project history [PROJECT_ID]', ['projectID']),
  define('/project context', 'Show project context', 'Projects', '/project context'),
  define('/project refresh', 'Prepare a context refresh draft', 'Projects', '/project refresh'),
  define('/project analyze', 'Prepare an audit draft', 'Projects', '/project analyze'),
  define('/atomic', 'Start a single-Worker mission without Supervisor planning', 'Missions', '/atomic TASK', ['task']),
  define('/prompts', 'List prompt templates', 'Missions', '/prompts'),
  define('/preflight', 'Show optional non-blocking wish suggestions', 'Missions',
    '/preflight WISH | /preflight accept|edit|reject SUGGESTION_ID [EDITED_WISH]'),
  define('/missions', 'List missions', 'Missions', '/missions'),
  define('/tree', 'Show a mission task tree', 'Missions', '/tree MISSION_ID [collapse|expand TASK_ID]', ['missionID', 'taskID']),
  define('/mission', 'Show a mission task tree', 'Missions', '/mission MISSION_ID', ['missionID']),
  define('/agents', 'Open AI Team (compatibility alias)', 'AI Team', '/agents'),
  define('/agent next', 'Select next active agent', 'Output', '/agent next', [], [], 'tui'),
  define('/agent prev', 'Select previous active agent', 'Output', '/agent prev', [], [], 'tui'),
  define('/agent all', 'Show combined agent output', 'Output', '/agent all', [], [], 'tui'),
  define('/agent supervisor', 'Show Supervisor output', 'Output', '/agent supervisor', [], [], 'tui'),
  define('/agent list', 'List executing agents', 'Output', '/agent list', [], [], 'tui'),
  define('/agent followup', 'Start queued follow-up for a completed worker', 'Output', '/agent followup AGENT_ID', ['agentID'], [], 'tui'),
  define('/agent', 'Select an agent by ID', 'Output', '/agent AGENT_ID', ['agentID'], [], 'tui'),
  define('/message', 'Compose a message to an agent', 'Output', '/message AGENT_ID', ['agentID'], [], 'tui'),
  define('/broadcast', 'Compose a confirmed multi-agent message', 'Output', '/broadcast AGENT_ID,AGENT_ID', ['agentID'], [], 'tui'),
  define('/models', 'Show the model reputation table', 'AI Team', '/models'),
  ...['ranking','reputation','history','reasoning','compare','rules'].map(view=>
    define('/models '+view,'Show model '+view,'AI Team','/models '+view+' [PROFILE_ID]')),
  define('/goals', 'Inspect and manage durable engineering goals', 'Goals', '/goals list|show|create|ready|history|evidence|quota|capabilities|pause|resume|stop|cancel'),
  define('/ai-team', 'Open AI Team', 'AI Team', '/ai-team'),
  define('/worktrees', 'List project worktrees', 'Missions', '/worktrees [PROJECT_ID]', ['projectID']),
  define('/logs', 'Show mission task logs', 'Missions', '/logs MISSION_ID', ['missionID']),
  define('/status', 'Show global controller status', 'Runtime', '/status'),
  define('/budget', 'Show durable global budget status', 'Runtime', '/budget'),
  define('/pause', 'Stop an active mission', 'Runtime', '/pause MISSION_ID', ['missionID']),
  define('/resume', 'Resume a mission', 'Runtime', '/resume MISSION_ID', ['missionID']),
  define('/retry', 'Retry a failed task', 'Runtime', '/retry MISSION_ID TASK_ID [PROFILE_ID]', ['missionID', 'taskID', 'profileID']),
  define('/merge', 'Merge an integration task', 'Runtime', '/merge MISSION_ID TASK_ID', ['missionID', 'taskID']),
  define('/history', 'List prompt history', 'History', '/history'),
  define('/history list', 'List prompt history', 'History', '/history list'),
  define('/history search', 'Search prompt history', 'History', '/history search QUERY', ['query']),
  define('/history show', 'Show a saved prompt', 'History', '/history show PROMPT_ID', ['promptID']),
  define('/history reuse', 'Reuse a saved prompt', 'History', '/history reuse PROMPT_ID', ['promptID']),
  define('/council', 'Show Council policy and participants', 'Council', '/council'),
  define('/council participants', 'List Council candidates', 'Council', '/council participants'),
  define('/council new', 'Prepare a Council question', 'Council', '/council new QUESTION', ['question']),
  define('/council result', 'Show Council result', 'Council', '/council result COUNCIL_ID', ['councilID']),
  define('/council decide', 'Record owner decision', 'Council', '/council decide COUNCIL_ID DECISION', ['councilID']),
  define('/mode', 'Toggle Chat/Mission mode (also F2)', 'Mode', '/mode'),
  define('/mode auto', 'Route clear development requests to Mission and questions to Chat', 'Mode', '/mode auto'),
  define('/mode chat', 'Switch to Chat mode', 'Mode', '/mode chat'),
  define('/mode mission', 'Switch to Mission mode', 'Mode', '/mode mission'),
  define('/help', 'Show command help', 'Runtime', '/help'),
  define('/paste', 'Paste Windows clipboard into prompt', 'Editor', '/paste', [], [], 'tui'),
  define('/copy', 'Copy selected output or prompt', 'Editor', '/copy [output|last|prompt]', ['copyTarget'], [], 'tui'),
  define('/quit', 'Exit Jinka', 'Runtime', '/quit', [], ['/exit']),
]);

export const matchCommand = (input) => [...commandRegistry].sort((a, b) => b.Command.length - a.Command.length).find((entry) =>
  [entry.Command, ...entry.Aliases].some((name) => input === name || input.startsWith(`${name} `))) ?? null;

const fuzzyMatch = (query, value) => {
  let at = -1;
  for (const letter of query.toLowerCase()) { at = value.toLowerCase().indexOf(letter, at + 1); if (at < 0) return false; }
  return true;
};
const argsFor = (command, context) => {
  const values = { projectID: context.projects ?? [], missionID: context.missions ?? [],
    taskID: context.tasks ?? [], profileID: context.profiles ?? [], councilID: context.councils ?? [],
    promptID: context.prompts ?? [], agentID: context.agents ?? [] };
  const after = context.input.slice(command.Command.length).trimStart();
  const words = after.split(/\s+/).filter(Boolean);
  const treeAction = command.Command === '/tree' && ['collapse', 'expand'].includes(words[1]);
  const position = words.length - (after.endsWith(' ') ? 0 : 1) - (treeAction ? 1 : 0);
  const argument = command.Arguments[Math.max(0, position)];
  if (!argument || !values[argument]) return [];
  const prefix = after.endsWith(' ') ? '' : words.at(-1) ?? '';
  return values[argument].filter((value) => value.toLowerCase().startsWith(prefix.toLowerCase()))
    .map((value) => ({ Command: value, Description: `${argument} argument`, Category: 'Argument',
      Usage: value, Arguments: [], Aliases: [], Handler: command.Handler, Availability: command.Availability,
      Completion: `${command.Command} ${[...words.slice(0, after.endsWith(' ') ? words.length : -1), value].join(' ')}` }));
};

export const commandSuggestions = (input, context = {}) => {
  if (!input.startsWith('/') || input.includes('\n')) return [];
  const exact = [...commandRegistry].sort((a, b) => a.Command.length - b.Command.length)
    .filter((entry) => input === entry.Command || input.startsWith(`${entry.Command} `)).at(-1);
  if (exact && input.startsWith(`${exact.Command} `) && exact.Arguments.length) return [
    ...commandRegistry.filter((entry) => entry.Command.startsWith(input)),
    ...argsFor(exact, { ...context, input })];
  const prefix = commandRegistry.filter((entry) => entry.Command.startsWith(input));
  if (prefix.length) return prefix;
  return commandRegistry.filter((entry) => fuzzyMatch(input, entry.Command));
};

export const acceptCommandSuggestion = (value, cursor, suggestion) => {
  const completion = suggestion.Completion ?? suggestion.Command;
  const suffix = value.slice(cursor);
  const space = suggestion.Arguments.length && !suffix.startsWith(' ') ? ' ' : '';
  return { value: `${completion}${space}${suffix}`, cursor: completion.length + space.length };
};
