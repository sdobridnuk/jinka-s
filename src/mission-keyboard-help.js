// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { commandRegistry } from './mission-command-registry.js';
import { plainText, separatorPart, textPart, textWidth } from './mission-tui-theme.js';

export const helpCategories = Object.freeze([
  'General navigation', 'Projects', 'Missions', 'AI Team', 'Worker Pool', 'Chat', 'Council', 'Dialogs'
]);
const [general, projects, missions, team, pool, chat, council, dialogs] = helpCategories;
const helpScope = 'Keyboard help';
const normal = ({ modal }) => !modal;
const navigable = ({ modal }) => !['exit', 'recovery', 'resume', 'planning'].includes(modal);
const panel = (name) => (state) => normal(state) && state.panel === name;
const view = (name) => (state) => normal(state) && state.view === name;
const prompt = panel('editor');
const sidebar = panel('sidebar');
const aiPanel = (state) => view('AI Team')(state) && ['supervisor', 'worker'].includes(state.panel);
const ai = (state) => aiPanel(state) && state.connected;
const aiList = (state) => ai(state) && !state.detail;
const details = (state) => ai(state) && state.detail;
const missionPane = (state) => panel('main')(state) && view('Current Mission')(state);
const chatPane = (state) => panel('main')(state) && view('Chat')(state);
const dialog = (...names) => ({ modal }) => names.includes(modal);

const keyOrder = (key) => {
  const fn = /^F(1[0-2]|[1-9])$/.exec(key);
  if (fn) return [0, Number(fn[1])];
  if (/^(?:Tab|Shift\+Tab|[←→↑↓]|Pg|Home|End|Page)/u.test(key)) return [2, 0];
  if (/^(?:Ctrl|Alt|Shift)\+/.test(key)) return [3, 0];
  return [1, 0];
};
const compare = (a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || b.priority - a.priority;
const bind = (category, id, key, label, description, scope, priority, available, unavailable = scope) =>
  Object.freeze({ category, id, key, label, description, scope, priority, available, unavailable, order: keyOrder(key) });

const helpControls = Object.freeze({
  f1: 'toggleHelp', escape: 'closeHelp', left: 'previousCategory', right: 'nextCategory',
  up: 'scrollUp', down: 'scrollDown', pageup: 'pageUp', pagedown: 'pageDown', home: 'first', end: 'last'
});
export const helpKeyAction = (key) => helpControls[key] ?? null;

export const keyboardCommands = Object.freeze([
  bind(general, 'toggleHelp', 'F1', 'Help', 'Open or close keyboard help', 'Any panel or dialog', 100, () => true),
  bind(general, 'panel', 'Tab', 'Next panel', 'Move focus to the next panel', 'Main panels', 72,
    (s) => normal(s) && (!aiPanel(s) || s.connected)),
  bind(general, 'previousPanel', 'Shift+Tab', 'Previous panel', 'Move focus to the previous panel', 'Main panels', 23,
    (s) => normal(s) && (!aiPanel(s) || s.connected)),
  bind(general, 'monitor', 'F5', 'Monitor', 'Observe the selected mission', 'Main panels', 98, normal),
  bind(general, 'fullEditor', 'F7', 'Mission Editor', 'Open Mission Editor V2 for a registered project', 'Main panels', 100,
    s => normal(s) && s.editorAvailable),
  bind(general, 'budget', 'F4', 'Budget', 'Open or close Budget & Limits', 'Main panels or Budget dialog', 99,
    (s) => !s.modal || ['autocomplete', 'budget'].includes(s.modal)),
  bind(general, 'openTeam', 'F3', 'AI Team', 'Open the AI Team view', 'TUI navigation', 69, navigable),
  bind(general, 'palette', 'Ctrl+P', 'Palette', 'Open or close the Command Palette', 'TUI navigation', 18, navigable),
  bind(general, 'exitDialog', 'Ctrl+C', 'Exit options', 'Open the exit dialog when no text is selected', 'Main panels', 0, (s) => normal(s) && !s.hasSelection),
  bind(general, 'copyRange', 'Ctrl+C', 'Copy', 'Copy the selection from the focused text panel', 'Text panels', 0,
    (s) => !s.modal && s.hasSelection && s.clipboard),
  bind(general, 'closeTui', 'Ctrl+Q', 'Close TUI', 'Close this TUI session', 'TUI navigation', 0, () => true),
  bind(projects, 'projectMove', '↑/↓', 'Select', 'Move through the project and mission sidebar', 'Sidebar', 80, sidebar),
  bind(projects, 'projectSelect', 'Enter', 'Select', 'Open the highlighted item or toggle its section', 'Sidebar', 82, sidebar),
  bind(projects, 'projectTree', '←/→', 'Tree', 'Collapse or expand the highlighted sidebar item', 'Sidebar', 66, sidebar),
  bind(projects, 'registerDraft', '1', 'Register + audit draft', 'Register the project and prepare an audit draft', 'Onboarding',
    80, (s) => normal(s) && s.onboarding),
  bind(projects, 'registerOnly', '2', 'Register', 'Register the project', 'Onboarding', 79, (s) => normal(s) && s.onboarding),
  bind(projects, 'cancelRegistration', '3', 'Cancel', 'Dismiss the registration prompt', 'Onboarding', 78,
    (s) => normal(s) && s.onboarding),
  bind(missions, 'missionTabs', '←/→', 'Mission tabs', 'Switch mission views, including Task Tree and Output', 'Current Mission', 82, missionPane),
  bind(missions, 'missionScroll', '↑/↓', 'Scroll', 'Scroll the mission view', 'Current Mission', 77,
    (s) => missionPane(s) && s.workspaceTab !== 'AGENT TREE'),
  bind(missions, 'missionPage', 'PgUp/PgDn', 'Page', 'Scroll the mission view by a page', 'Current Mission', 24, missionPane),
  bind(missions, 'missionEdges', 'Home/End', 'Top/end', 'Jump to the top or end of the mission view', 'Current Mission', 0, missionPane),
  bind(missions, 'agentSelect', '↑/↓', 'Select agent', 'Select an execution in Agent Tree', 'Agent Tree', 80,
    (s) => missionPane(s) && s.workspaceTab === 'AGENT TREE'),
  bind(missions, 'agentCollapse', 'Space', 'Collapse/expand', 'Collapse or expand the selected Worker branch', 'Agent Tree', 80,
    (s) => missionPane(s) && s.workspaceTab === 'AGENT TREE' && s.hasExecution),
  bind(missions, 'agentOpen', 'Enter', 'Agent output', 'Open the selected execution output and select its recipient', 'Agent Tree', 81,
    (s) => missionPane(s) && s.workspaceTab === 'AGENT TREE' && s.hasExecution),
  bind(team, 'aiBack', 'Esc', 'Back', 'Return from AI Team to the previous view', 'AI Team', 76,
    (s) => view('AI Team')(s) && !s.detail),
  bind(team, 'reconnect', 'R', 'Reconnect', 'Reconnect to the Controller', 'Disconnected AI Team', 90,
    (s) => view('AI Team')(s) && s.panel !== 'editor' && !s.connected),
  bind(team, 'supervisor', 'P', 'Primary', 'Make the selected profile the primary Supervisor', 'AI Team profile', 35,
    (s) => ai(s) && s.canSetPrimary, 'Requires an eligible Supervisor and Controller access'),
  bind(team, 'councilMember', 'C', 'Council', 'Toggle Council membership for the selected profile', 'AI Team profile', 34,
    (s) => ai(s) && s.canToggleCouncil, 'Requires an eligible or already assigned Council profile'),
  bind(team, 'workerMember', 'W', 'Worker', 'Toggle Worker Pool membership for the selected profile', 'AI Team profile', 33,
    (s) => ai(s) && s.canToggleWorker, 'Requires an eligible or already assigned Worker profile'),
  bind(team, 'enable', 'Space', 'Enable/disable', 'Toggle the selected profile’s enabled setting', 'AI Team profile', 0,
    (s) => ai(s) && s.canEditProfile),
  bind(team, 'chatProfile', 'S', 'Chat profile', 'Use the selected eligible profile for the next chat prompt', 'AI Team profile', 32,
    (s) => ai(s) && s.canChooseChatProfile),
  bind(pool, 'aiSelect', '↑/↓', 'Select', 'Select a profile in the focused AI Team panel', 'AI Team lists', 86, aiList),
  bind(pool, 'aiFilter', '←/→', 'Filter', 'Change the Worker Pool filter', 'AI Team lists', 89, aiList),
  bind(pool, 'aiDetails', 'Enter', 'Details', 'Open the selected profile’s readiness and benchmark evidence', 'AI Team lists', 88,
    (s) => aiList(s) && s.hasProfile, 'Select a profile in a connected AI Team list'),
  bind(pool, 'aiPages', 'PgUp/PgDn', 'Page', 'Move through profiles by page', 'AI Team lists', 26, aiList),
  bind(pool, 'aiEdges', 'Home/End', 'First/last', 'Jump to the first or last profile', 'AI Team lists', 0, aiList),
  bind(pool, 'aiOrder', 'Ctrl+↑/↓', 'Reorder', 'Change the selected profile’s configured priority', 'Configured team list', 0,
    (s) => aiList(s) && s.canReorder, 'Requires a configured team entry and Controller access'),
  bind(pool, 'detailScroll', '↑/↓', 'Scroll', 'Scroll profile diagnostics and evidence', 'Profile details', 86, details),
  bind(pool, 'detailPages', 'PgUp/PgDn', 'Page', 'Scroll profile details by page', 'Profile details', 26, details),
  bind(pool, 'detailEdges', 'Home/End', 'Top/end', 'Jump to the top or end of profile details', 'Profile details', 0, details),
  bind(pool, 'detailBack', 'Esc', 'Back', 'Close profile details', 'Profile details', 89, (s) => normal(s) && s.detail),
  bind(pool, 'detailClose', 'Enter', 'Close details', 'Close profile details', 'Profile details', 25, details),
  bind(chat, 'send', 'Ctrl+Enter', 'Send', 'Send the current chat draft', 'Chat Prompt', 91,
    (s) => prompt(s) && s.mode === 'CHAT' && s.inputMode === 'MISSION' && s.hasDraft && s.chatReady,
    'Requires a chat draft and a selected project'),
  bind(missions, 'submit', 'Ctrl+Enter', 'Submit', 'Submit the current mission prompt', 'Mission Prompt', 91,
    (s) => prompt(s) && s.mode === 'MISSION' && s.inputMode === 'MISSION' && s.hasDraft && s.projectReady),
  bind(chat, 'command', 'Ctrl+Enter', 'Run command', 'Run the typed slash command', 'Prompt with a slash command', 95,
    (s) => prompt(s) && s.commandDraft),
  bind(chat, 'targetMessage', 'Ctrl+Enter', 'Send message', 'Send an agent message or open broadcast confirmation', 'Agent or broadcast prompt', 91,
    (s) => prompt(s) && s.hasDraft && s.targetReady),
  bind(chat, 'mode', 'F2', 'Chat/Mission', 'Switch between Chat and Mission modes', 'TUI navigation', 67, navigable),
  bind(chat, 'newline', 'Enter', 'New line', 'Insert a line break in the draft', 'Prompt editor', 56, prompt),
  bind(chat, 'modifiedEnter', 'Alt/Shift+Enter', 'New line', 'Insert a line break when the terminal reports modified Enter', 'Prompt editor', 0,
    (s) => prompt(s) && s.modifiedEnter, 'Terminal support for modified Enter is unconfirmed'),
  bind(chat, 'cursor', '←/→', 'Cursor', 'Move the cursor one character', 'Prompt editor', 0, prompt),
  bind(chat, 'extendSelection', 'Shift+arrows', 'Extend selection', 'Extend the prompt selection by character or visual row', 'Prompt editor', 0, prompt),
  bind(chat, 'selectAll', 'Ctrl+A', 'Select all', 'Select the entire prompt', 'Prompt editor', 0, prompt),
  bind(chat, 'cutRange', 'Ctrl+X', 'Cut', 'Copy the selected prompt text and remove it', 'Prompt editor', 0,
    (s) => prompt(s) && s.hasSelection && s.clipboard),
  bind(chat, 'word', 'Ctrl+←/→', 'Word', 'Move the cursor by word', 'Prompt editor', 0, prompt),
  bind(chat, 'editorLines', '↑/↓', 'Editor lines', 'Move between visual lines', 'Prompt editor', 0, prompt),
  bind(chat, 'editorPages', 'PgUp/PgDn', 'Editor page', 'Move through the draft by page', 'Prompt editor', 0, prompt),
  bind(chat, 'editorEdges', 'Home/End', 'Line start/end', 'Move to the start or end of a line', 'Prompt editor', 0, prompt),
  bind(chat, 'delete', 'Backspace/Delete', 'Delete', 'Delete a character around the cursor', 'Prompt editor', 0, prompt),
  bind(chat, 'history', 'Ctrl+↑/↓', 'History', 'Browse submitted prompts', 'Prompt editor', 0, prompt),
  bind(chat, 'paste', 'Ctrl+V', 'Paste', 'Paste clipboard text into the prompt', 'Main panels or suggestions', 0,
    (s) => (normal(s) || s.modal === 'autocomplete') && s.clipboard),
  bind(chat, 'copy', 'Ctrl+Y', 'Copy', 'Copy the current content', 'Main panels or suggestions', 0,
    (s) => (normal(s) || s.modal === 'autocomplete') && s.clipboard),
  bind(chat, 'clear', 'Ctrl+U', 'Clear draft', 'Clear the draft', 'Prompt editor', 0, prompt),
  bind(chat, 'chatScroll', '↑/↓', 'Scroll chat', 'Scroll chat messages', 'Chat history', 82, chatPane),
  bind(chat, 'chatPage', 'PgUp/PgDn', 'Page', 'Scroll chat by a page', 'Chat history', 52, chatPane),
  bind(chat, 'chatFirst', 'Home', 'First message', 'Scroll to the first message', 'Chat history', 0, chatPane),
  bind(chat, 'chatLatest', 'End / Enter', 'Latest', 'Return to the latest chat message and follow new messages', 'Chat history', 81, chatPane),
  bind(dialogs, 'dialogMove', '↑/↓', 'Select', 'Move the selection inside the dialog', 'List dialogs', 85,
    dialog('exit', 'picker', 'palette', 'recovery', 'autocomplete', 'planning')),
  bind(dialogs, 'recoveryNext', 'Space', 'Next recovery', 'Move to the next recovered mission', 'Recovery dialog', 0, dialog('recovery')),
  bind(dialogs, 'recoveryDetails', 'D', 'Mission details', 'Open the selected recovered mission', 'Recovery dialog', 50, dialog('recovery')),
  bind(dialogs, 'dialogConfirm', 'Enter', 'Confirm', 'Confirm the current choice', 'Confirmation or selection dialogs', 89,
    dialog('exit', 'picker', 'palette', 'recovery', 'resume', 'broadcast', 'planning')),
  bind(dialogs, 'dialogCancel', 'Esc', 'Close', 'Close the active dialog', 'Dialogs and suggestions', 88,
    dialog('exit', 'picker', 'palette', 'recovery', 'resume', 'broadcast', 'autocomplete', 'planning')),
  bind(dialogs, 'budgetTabs', '←/→', 'Scope', 'Switch budget scopes', 'Budget & Limits', 96,
    (s) => s.modal === 'budget' && s.canSaveLimits),
  bind(dialogs, 'budgetFields', '↑/↓', 'Field', 'Select a budget field', 'Budget & Limits', 95,
    (s) => s.modal === 'budget' && s.canSaveLimits),
  bind(dialogs, 'budgetMode', 'Enter', 'Change mode', 'Cycle the policy mode when the Policy field is selected',
    'Budget & Limits', 90, (s) => s.modal === 'budget' && s.canSaveLimits),
  bind(dialogs, 'budgetSave', 'Ctrl+S', 'Save defaults', 'Save a new policy version for future missions', 'Budget & Limits', 97,
    (s) => s.modal === 'budget' && s.canSaveLimits),
  bind(dialogs, 'budgetPage', 'PgUp/PgDn', 'Page', 'Scroll budget usage and restrictions', 'Budget & Limits', 60,
    (s) => s.modal === 'budget' && ['advanced','readiness'].includes(s.budgetPage)),
  bind(dialogs, 'budgetClose', 'Esc', 'Cancel', 'Close and discard unsaved budget changes', 'Budget & Limits', 98, dialog('budget')),
  bind(dialogs, 'budgetChoice', '↑/↓', 'Select', 'Select a budget action', 'Budget menu', 95,
    (s) => s.modal === 'budget' && s.budgetMenu),
  bind(dialogs, 'budgetOpen', 'Enter', 'Open', 'Open the selected budget action', 'Budget menu', 94,
    (s) => s.modal === 'budget' && s.budgetMenu),
  bind(dialogs, 'autocomplete', '→', 'Insert suggestion', 'Insert the highlighted suggestion', 'Command suggestions', 89, dialog('autocomplete')),
  bind(dialogs, 'paletteEdit', 'Backspace', 'Edit search', 'Delete a character in the palette query', 'Command Palette', 0, dialog('palette')),
  bind(dialogs, 'helpCategories', '←/→', 'Categories', 'Switch keyboard help categories', helpScope, 95, dialog('help')),
  bind(dialogs, 'helpScroll', '↑/↓', 'Scroll', 'Scroll the current help category', helpScope, 90, dialog('help')),
  bind(dialogs, 'helpPage', 'PgUp/PgDn', 'Page', 'Scroll keyboard help by a page', helpScope, 55, dialog('help')),
  bind(dialogs, 'helpEdges', 'Home/End', 'Top/end', 'Jump to the top or end of a help category', helpScope, 0, dialog('help')),
  bind(dialogs, 'closeHelp', 'Esc', 'Close help', 'Close help and restore focus', helpScope, 98, dialog('help')),
  ...commandRegistry.filter((entry) =>
    [council, projects, missions, team].includes(entry.Category)).map((entry) =>
    bind(entry.Category, entry.Command, entry.Usage, '', entry.Description, 'Slash command in the prompt', 0,
      (s) => (normal(s) || s.modal === 'autocomplete') && s.connected &&
        (entry.Command !== '/council new' || s.councilEnabled),
      entry.Command === '/council new' ? 'Requires an enabled Council and a Controller connection' : 'Requires a Controller connection'))
]);

export const keyboardContextCategory = (state) => state.modal ? dialogs :
  state.panel === 'sidebar' || state.onboarding ? projects : state.panel === 'worker' || state.detail ? pool :
    state.panel === 'supervisor' ? team : state.view === 'Council' && state.panel === 'main' ? council :
      state.panel === 'editor' || state.view === 'Chat' ? chat : state.view === 'Current Mission' ? missions : general;

export const keyboardHelpEntries = (category, state) => keyboardCommands
  .filter((entry) => entry.category === category)
  .sort(compare)
  .map((entry) => ({ ...entry, enabled: Boolean(entry.available(entry.scope === helpScope ? { ...state, modal: 'help' } : state)) }));

export const shortcutBarParts = (state, columns) => {
  const eligible = keyboardCommands.filter((entry) => entry.priority && entry.label && entry.available(state) &&
    (!state.modal || entry.category === dialogs || ['toggleHelp', 'budget'].includes(entry.id)))
    .sort((a, b) => a.priority - b.priority);
  const hints = [...new Map(eligible.map((entry) => [entry.key, entry])).values()].sort(compare);
  const functions = hints.filter((entry) => entry.order[0] === 0);
  const short = { mode: 'Chat', openTeam: 'Team' };
  const labelFor = (entry) => entry.id === 'toggleHelp' && state.modal === 'help' ? 'Close help' : entry.label;
  const length = (entry, label) => textWidth(entry.key) + (label ? 1 + textWidth(label) : 0);
  const fits = (label) => functions.reduce((width, entry) => width + length(entry, label(entry)) + 3, -3) <= columns;
  const compact = (entry) => short[entry.id] ?? labelFor(entry);
  const functionLabel = fits(labelFor) ? labelFor : fits(compact) ? compact : () => '';
  const visible = [];
  let width = 0;
  const remaining = hints.filter((entry) => entry.order[0] !== 0).sort((a, b) => b.priority - a.priority);
  for (const entry of [...functions, ...remaining]) {
    const label = entry.order[0] === 0 ? functionLabel(entry) : labelFor(entry);
    const size = length(entry, label) + (visible.length ? 3 : 0);
    if (width + size > columns) {
      if (entry.order[0] === 0) break;
      continue;
    }
    visible.push({ entry, label });
    width += size;
  }
  return visible.sort((a, b) => compare(a.entry, b.entry)).flatMap(({ entry, label }, index) =>
    [...(index ? [separatorPart()] : []), textPart(entry.key, ({F2:'testing',F3:'identifier',F4:'warning',F5:'running',Esc:'warning'})[entry.key] ?? 'success'), ...(label ? [textPart(' ' + label)] : [])]);
};

export const shortcutBarText = (state, columns) => plainText(shortcutBarParts(state, columns));
