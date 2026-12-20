// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { taskDiffLines } from './mission-report.js';
import { conferenceView } from './screenplay-conference.js';
import blessed from 'neo-blessed';
import { clearWishPreflight, missionConsoleCommand } from './mission-console.js';
import { wishPreflightLines } from './mission-wish-preflight.js';
import { discoverProject, completeProjectOnboarding } from './mission-onboarding.js';
import { selectHeader, selectMissionCard, selectStatusBar, statusDetails } from './mission-view-selectors.js';
import { commandRegistry, commandSuggestions, acceptCommandSuggestion } from './mission-command-registry.js';
import { currentMissionTree } from './mission-workspace.js';
import { cycleOutputAgent, outputAgents, outputForAgent, selectOutputAgent } from './mission-output-view.js';
import { insertPaste, windowsClipboard } from './mission-clipboard.js';
import { executionAttempts } from './mission-agent-tree.js';
import { liveAgentTree } from './mission-live-tree.js';
import { clipParts, createWidgetStyle, fieldParts, renderParts, semanticColors,
  separatorPart, statePart, textPart } from './mission-tui-theme.js';
import { terminalCapabilities } from './platform/terminal.js';
import { createFocusManager } from './mission-tui-focus.js';
import { createTuiDiagnostics } from './mission-tui-diagnostics.js';
import { graphemes, editorVisualRows, visualPosition, atVisualColumn } from './mission-editor-layout.js';
import { buildLabel, buildMismatch } from './build-identity.js';
import { cleanSelectionText, createSelection, createTextSurface, extendRange, frameMouseReports, graphemeBoundary, surfaceViewport, unitRange } from './mission-text-selection.js';
import { createBracketedPasteParser } from './mission-bracketed-paste.js';
import { missionPhase, requestsMission, permissionOnly } from './mission-input.js';
import { quotaReadinessReasons } from './engineering-goal-console.js';
import { sanitize } from './mission-chat.js';
import { approvalPanel, approvalSafeText, confirmCouncilApproval, councilApproval, pendingCouncil } from './council-approval-view.js';
import { colors as approvalColors, conferenceOutput } from './screenplay-theme.js';
import { createChatScrollStore } from './mission-chat-scroll.js';
import { TERMINAL_STATUSES } from './mission-duration.js';
import { isSupervisorPlanningDisabled } from './mission-supervisor-guidance.js';
import { budgetMenuLines, launchDiagnosticLines, budgetActions } from './mission-launch-view.js';
import { budgetDialogLines, createBudgetDraft } from './mission-budget-tui.js';
import { helpCategories, helpKeyAction, keyboardContextCategory, keyboardHelpEntries, shortcutBarParts } from './mission-keyboard-help.js';
const liveTasks = (mission) => TERMINAL_STATUSES.has(mission?.Status) ? [] : mission?.Tasks ?? [];
export const NEWLINE_SEQUENCES = new Set(['\r', '\x1b\r', '\x1b\n', '\x1b[13;2u', '\x1b[13;3u',
  '\x1b[27;2;13~', '\x1b[27;3;13~']);
const SUBMIT_SEQUENCES = new Set(['\n','\x1b[13;5u','\x1b[27;5;13~']);

export const screens = ['Dashboard', 'Current Mission', 'AI Team', 'Council', 'Settings / Help', 'Chat'];
export const commands = commandRegistry.map((entry) => entry.Command);
export const projectMissions = (status, states, projectID) => [...new Set([
  ...(status?.ActiveMissions ?? []), ...(status?.QueuedMissions ?? []),
  ...(status?.FinishedMissions ?? []).map((item) => item.MissionID)
])].filter((id) => states.get(id)?.ProjectID === projectID);
export const readableLog = (raw) => raw.split(/\r?\n/).filter(Boolean).map((line) => {
  try {
    const event = JSON.parse(line);
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') return `Agent: ${event.item.text}`;
    if (event.type === 'error') return `Error: ${event.message ?? JSON.stringify(event)}`;
    if (event.type === 'turn.failed') return `Turn failed: ${event.error?.message ?? JSON.stringify(event.error)}`;
    if (event.type === 'item.completed' && event.item?.type === 'command_execution' && event.item.exit_code !== 0) {
      return `Command failed (${event.item.exit_code}): ${event.item.aggregated_output ?? ''}`;
    }
    return null;
  } catch { return line; }
}).filter(Boolean);
export const submissionMode = (mode, text, { auditDraft = false, auditText = null, modeSetByDraft = false } = {}) =>
  modeSetByDraft && auditDraft && !isAuditDraft(text, auditText) &&
  /^(?:что|кто|как|почему|what|who|why|how)(?:\s|$)|[?？]$/iu.test(text.trim()) ? 'CHAT' : mode;
export const isAuditDraft = (text, auditText) => Boolean(auditText) &&
  (text === auditText || text.includes('# Initial Project Audit') &&
    text.includes('Do not modify existing project source files'));
const colors = { PLANNED: 'gray', CLAIMED: 'gray', BLOCKED: 'red', RUNNING: 'yellow',
  REVIEW: 'yellow', INTEGRATION: 'yellow', SUCCESS: 'green', FAILED: 'red',
  STUCK: 'red', LOOP_DETECTED: 'red' };
const icons = { PLANNED: '○', CLAIMED: '◌', BLOCKED: '⊘', RUNNING: '◐',
  REVIEW: '◐', INTEGRATION: '◐', SUCCESS: '●', FAILED: '✕', STUCK: '!', LOOP_DETECTED: '∞' };
const strip = (value) => String(value ?? '').replace(/[{}]/g, '');
export const shorten = (value, width = 32) => {
  const text = strip(value);
  return text.length <= width ? text : `${text.slice(0, Math.max(1, width - 9))}…${text.slice(-7)}`;
};
export const elapsed = (start, end = Date.now()) => {
  if (!start) return '—';
  const seconds = Math.max(0, Math.floor((end - Date.parse(start)) / 1000));
  if (!Number.isFinite(seconds)) return '—';
  return `${Math.floor(seconds / 3600).toString().padStart(2, '0')}:${Math.floor(seconds / 60 % 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
};
export const fuzzy = (query, entries) => {
  const q = query.toLowerCase();
  return entries.map((entry) => {
    const label = entry.label.toLowerCase();
    let at = -1; let score = 0;
    for (const letter of q) {
      const next = label.indexOf(letter, at + 1);
      if (next < 0) return null;
      score += next - at - 1;
      at = next;
    }
    return { ...entry, score };
  }).filter(Boolean).sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
};
export const treeRows = (mission, collapsed = new Set()) => {
  if (!mission) return [];
  const children = new Map();
  for (const task of mission.Tasks ?? []) {
    const parent = task.ParentTaskID ?? null;
    children.set(parent, [...(children.get(parent) ?? []), task]);
  }
  const rows = [];
  const visit = (parent, prefix = '') => (children.get(parent) ?? []).forEach((task, index, siblings) => {
    const last = index === siblings.length - 1;
    const hasChildren = children.has(task.TaskID);
    const marker = hasChildren ? collapsed.has(task.TaskID) ? '▸' : '▾' : ' ';
    rows.push({ task, label: `${prefix}${last ? '└' : '├'}─${marker} ${icons[task.Status] ?? '○'} ${shorten(String(task.Title || task.TaskID).split(/\r?\n/)[0], 54)}`,
      color: colors[task.Status] ?? 'white' });
    if (hasChildren && !collapsed.has(task.TaskID)) visit(task.TaskID, `${prefix}${last ? '  ' : '│ '}`);
  });
  visit(null);
  return rows;
};
export const createEditor = () => {
  let value = ''; let verticalColumn = null;
  const selection = createSelection();
  const history = []; let historyAt = 0; let draft = '';
  const position = (index, extend, preserveColumn = false) => {
    const point = graphemeBoundary(value, Math.max(0, Math.min(value.length, index)));
    if (extend) selection.set(selection.anchor, point); else selection.set(point);
    if (!preserveColumn) verticalColumn = null;
  };
  const boundaries = () => [...graphemes(value).map((item) => item.index), value.length];
  const previousBoundary = () => boundaries().findLast((point) => point < selection.focus) ?? 0;
  const nextBoundary = () => boundaries().find((point) => point > selection.focus) ?? value.length;
  const replaceRange = (start, end, text = '') => {
    value = value.slice(0, start) + text + value.slice(end);
    const target = start + text.length;
    const next = boundaries().find((point) => point >= target) ?? value.length;
    position(next, false); historyAt = history.length;
  };
  const edit = (text) => replaceRange(...(selection.range ?? [selection.focus, selection.focus]), cleanSelectionText(text));
  return {
    get value() { return value; }, get cursor() { return selection.focus; }, selection,
    set(text) { value = cleanSelectionText(text); position(value.length, false); historyAt = history.length; },
    position,
    select(start, end) {
      selection.set(graphemeBoundary(value, start), graphemeBoundary(value, end));
      verticalColumn = null;
    },
    insert: edit,
    backspace() { if (selection.range) edit(''); else if (selection.focus) replaceRange(previousBoundary(), selection.focus); },
    delete() { if (selection.range) edit(''); else if (selection.focus < value.length) replaceRange(selection.focus, nextBoundary()); },
    move(delta, extend = false) {
      if (!extend && selection.range) { position(selection.range[delta < 0 ? 0 : 1], false); return; }
      for (let step = 0; step < Math.abs(delta); step++) position(delta < 0 ? previousBoundary() : nextBoundary(), extend);
    },
    word(delta, extend = false) {
      const points = graphemes(value);
      let i = points.findIndex((item) => item.index === selection.focus);
      if (i < 0) i = points.length;
      const space = (index) => /^\s/u.test(points[index]?.segment ?? '');
      if (delta < 0) {
        while (i > 0 && space(i - 1)) i--;
        while (i > 0 && !space(i - 1)) i--;
      } else {
        while (i < points.length && !space(i)) i++;
        while (i < points.length && space(i)) i++;
      }
      position(points[i]?.index ?? value.length, extend);
    },
    home(extend = false) { position(selection.focus ? value.lastIndexOf('\n', selection.focus - 1) + 1 : 0, extend); },
    end(extend = false) { const next = value.indexOf('\n', selection.focus); position(next < 0 ? value.length : next, extend); },
    vertical(delta, columns = Infinity, extend = false) {
      const rows = editorVisualRows(value, columns, 4, true);
      const current = visualPosition(rows, selection.focus);
      verticalColumn ??= current.column;
      const target = Math.max(0, Math.min(rows.length - 1, current.row + delta));
      position(atVisualColumn(rows[target], verticalColumn), extend, true);
    },
    page(delta, rows, columns = Infinity, extend = false) { this.vertical(delta * Math.max(1, rows), columns, extend); },
    previous() {
      if (historyAt > 0) {
        if (historyAt === history.length) draft = value;
        historyAt--; value = history[historyAt]; position(value.length, false);
      }
    },
    next() {
      if (historyAt < history.length - 1) { historyAt++; value = history[historyAt]; }
      else { historyAt = history.length; value = draft; }
      position(value.length, false);
    },
    submit() {
      const sent = value; if (sent.trim()) history.push(sent);
      value = ''; draft = ''; position(0, false); historyAt = history.length;
      return sent;
    }
  };
};

export const promptLayout = (rows, columns, focused, lines = 1) => {
  const height = Math.max(10, rows); const width = Math.max(20, columns);
  const compact = width < 76 || height < 20;
  const side = compact ? Math.min(20, Math.max(10, width - 16)) : Math.min(30, Math.max(24, Math.floor(width * .25)));
  const maxPrompt = Math.max(6, Math.floor(height * .4));
  const desired = Math.max(6, Math.ceil(height * (focused ? .35 : .25)), lines + 3);
  const prompt = Math.max(3, Math.min(desired, maxPrompt, Math.max(4, height - 10)) - 1);
  const promptTop = height - prompt - 3;
  return { side, prompt, promptTop, main: Math.max(1, promptTop - 4), compact,
    editorRows: Math.max(1, prompt - 3) };
};

export const runProfessionalTui = async (app, input, output, options = {}) => {
  const env = options.env ?? process.env;
  const colorsEnabled = terminalCapabilities({ stream: output, env }).ansi && output.getColorDepth?.(env) !== 1;
  const widgetStyle = (role, focused) => createWidgetStyle(role, focused, colorsEnabled);
  const tone = (role) => colorsEnabled ? semanticColors[role] : 'default';
  const paint = (parts) => renderParts(parts, colorsEnabled);
  const highlight = (text) => colorsEnabled ? `{${tone('selection')}-bg}${text}{/${tone('selection')}-bg}` :
    `{inverse}${text}{/inverse}`;
  const field = (name, value, divider) => paint(fieldParts(name, value, divider));
  const idPart = (value) => textPart(value, 'identifier');
  const identity = (value) => value && value !== 'UNKNOWN' ? idPart(value) : statePart(value ?? 'UNKNOWN');
  const oldDataListeners = new Set(input.listeners('data'));
  const stream = colorsEnabled ? conferenceOutput(output,env) : null;
  const screen = blessed.screen({ input, output:stream?.output ?? output, smartCSR: true, fullUnicode: true,
    terminal: 'xterm-256color', autoPadding: true, dockBorders: true });
  screen.title = 'Jinka';
  const box = (opts) => blessed.box({ parent: screen, mouse: true, scrollable: false,
    border: 'line', padding: { left: 1, right: 1 }, ...opts,
    style: opts.style ?? widgetStyle('panel') });
  const contentTop = options.buildIdentity ? 4 : 3;
  const header = box({ top: 0, left: 0, width: '100%', height: contentTop, tags: true,
    style: widgetStyle('header') });
  const sidebar = blessed.list({ parent: screen, top: contentTop, left: 0, width: 28, height: 17,
    label: ' CURRENT MISSION ', mouse: true, keys: false, vi: false, tags: true, border: 'line',
    style: widgetStyle('sidebar'),
    items: [], scrollbar: { ch: '▌', style: { fg: tone('focus') } } });
  const aiTeamNav = box({ top: contentTop, left: 0, width: 28, height: 3,
    label: ' GLOBAL ', content: ' AI TEAM  › ', tags: true });
  const projectBox = blessed.list({ parent: screen, top: 20, left: 0, width: 28, height: 6,
    label: ' PROJECTS / MISSIONS ', mouse: true, keys: false, border: 'line',
    style: widgetStyle('sidebar') });
  const main = box({ top: contentTop, left: 28, width: '100%-28', height: 10, label: ' DASHBOARD ', tags: true,
    scrollable: true, alwaysScroll: true, keys: false, mouse: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } } });
  const aiSupervisorBox = box({ top: contentTop, left: 28, width: 50, height: 5, label: ' SUPERVISOR & COUNCIL ',
    hidden: true, tags: true, scrollable: true, alwaysScroll: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } } });
  const aiWorkerBox = box({ top: 8, left: 28, width: 50, height: 5, label: ' WORKER POOL ',
    hidden: true, tags: true, scrollable: true, alwaysScroll: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } } });
  const separator = blessed.box({ parent: screen, left: 0, width: '100%', height: 1,
    style: { fg: tone('separator'), bg: tone('background') }, content: '─' });
  const editorBox = box({ bottom: 3, left: 0, width: '100%', height: 6, label: ' MISSION / PROMPT ',
    tags: false, wrap: false, scrollable: true, alwaysScroll: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } } });
  const surfaceStyle = { highlight: blessed.colors.convert(semanticColors.selection), color: colorsEnabled };
  const readSurface = createTextSurface(main, { panelID: 'main', ...surfaceStyle });
  const promptSurface = createTextSurface(editorBox, { panelID: 'editor', ...surfaceStyle });
  const textColumns = (widget) => Math.max(1, widget.width - widget.iwidth - 1);
  const statusRow1 = blessed.box({ parent: screen, bottom: 1, left: 0, width: '100%', height: 1,
    style: widgetStyle('header'), tags: true });
  const statusRow2 = blessed.box({ parent: screen, bottom: 0, left: 0, width: '100%', height: 1,
    style: widgetStyle('header'), tags: true });
  const shortcutBar = blessed.box({ parent: screen, bottom: 2, left: 0, width: '100%', height: 1,
    style: widgetStyle('header'), wrap: false, tags: true });
  let ownerApproval = null;
  const approval = approvalPanel(screen, {
    colors: Object.fromEntries(Object.entries(approvalColors).map(([name,value]) => [name, colorsEnabled ? value : 'default'])),
    ink: (role, value) => colorsEnabled ? '{' + approvalColors[role] + '-fg}' + approvalSafeText(value) +
      '{/' + approvalColors[role] + '-fg}' : approvalSafeText(value),
    onDecision: app.council?.decide ? (model, decision) => confirmCouncilApproval(app.council, model, decision, 'TUI') : null,
    redraw: () => render()
  });
  screen.program.setMouse({ sendFocus: true }, true);
  screen.on('blur', approval.reset);
  const dialogBackdrop = blessed.box({ parent: screen, top: options.buildIdentity ? contentTop : 0, left: 0, width: '100%', bottom: 3,
    hidden: true, mouse: true, transparent: true, style: { bg: tone('background') } });
  const helpBox = box({ top: 1, left: 'center', width: '90%', height: 14, hidden: true,
    scrollable: true, alwaysScroll: true, tags: true, style: widgetStyle('modal', true),
    scrollbar: { ch: '│', style: { fg: tone('focus') } } });
  const budgetBox = box({ top: 1, left: 'center', width: '90%', height: 14, hidden: true,
    label: ' BUDGET & LIMITS ', scrollable: true, alwaysScroll: true, tags: true,
    style: widgetStyle('modal', true) });
  const palette = box({ top: 'center', left: 'center', width: '75%', height: '65%',
    label: ' COMMAND PALETTE ', hidden: true, style: widgetStyle('palette', true) });
  const paletteQuery = blessed.box({ parent: palette, top: 0, left: 1, width: '100%-4', height: 1,
    style: { fg: tone('focus'), bg: tone('modal') } });
  const paletteList = blessed.list({ parent: palette, top: 2, left: 1, width: '100%-4', height: '100%-4',
    mouse: true, keys: false, vi: false, scrollbar: { ch: '▌' },
    style: widgetStyle('palette', true) });
  const autocomplete = blessed.list({ parent: screen, top: 3, left: 1, width: '70%', height: 5,
    label: ' COMMANDS ', hidden: true, border: 'line', mouse: true, scrollable: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } },
    style: widgetStyle('autocomplete', true) });
  const agentPicker = blessed.list({ parent: screen, top: 'center', left: 'center', width: '70%', height: '60%',
    label: ' AGENTS ', hidden: true, border: 'line', mouse: true, scrollable: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } },
    style: widgetStyle('modal', true) });
  const broadcastDialog = box({ top: 'center', left: 'center', width: '70%', height: 7,
    label: ' CONFIRM BROADCAST ', hidden: true, style: widgetStyle('modal', true) });
  const exitDialog = blessed.list({ parent: screen, top: 'center', left: 'center', width: '78%', height: 10,
    label: ' EXIT JINKA ', hidden: true, border: 'line', mouse: true,
    items: [],
    style: widgetStyle('modal', true) });
  const exitDetails = blessed.box({parent: exitDialog, top: 4, left: 1, right: 1, height: 4,
    style: widgetStyle('modal', true)});
  const exitOptions = ['Закрыть окно — оставить Controller и миссии работать.',
    'Остановить Controller и закрыть Jinka.', 'Отмена — вернуться в Jinka.'];
  const recoveryList = blessed.list({ parent: screen, top: 'center', left: 'center', width: '80%', height: '55%',
    label: ' PREVIOUS SESSION RECOVERED ', hidden: true, border: 'line', mouse: true, scrollable: true,
    scrollbar: { ch: '▌', style: { fg: tone('focus') } },
    style: widgetStyle('modal', true) });
  const resumeDialog = box({ top: 'center', left: 'center', width: '72%', height: 7,
    label: ' CONFIRM RESUME ', hidden: true, style: widgetStyle('modal', true) });
  const planningDialog = box({ top: 'center', left: 'center', width: '90%', height: 10,
    label: ' SUPERVISOR PLANNING ', hidden: true, tags: true, scrollable: true, alwaysScroll: true,
    style: widgetStyle('modal', true) });
  const editor = createEditor();
  const clipboard = options.clipboard ?? windowsClipboard;
  let copyDraft = '';
  const bracketedPaste = createBracketedPasteParser(); let suppressPasteKeys = false;
  let screenIndex = 0; let status = null; let projects = []; let agents = []; let mission = null; let snapshotRevision = 0;
  let latestSnapshot = null;
  let missionID = null; let taskID = null; let councilID = null; let council = null; let worktrees = [];
  let templates = []; let selectedProfile = null; let notice = 'Ready'; let connected = false;
  let mode = 'CHAT'; let chat = []; let missionStates = new Map(); let auditText = null;
  let fullEditor = false;
  let wishPreflightResult = null;
  let modeSetByDraft = false;
  let automaticRouting = true;
  let planning = false;
  let monitor = null;
  const monitorPositions = new Map();
  let windowFocused = true;
  const windowFocus = () => { windowFocused = true; };
  const windowBlur = () => { windowFocused = false; };
  screen.program.on('focus', windowFocus);
  screen.program.on('blur', windowBlur);
  let pending = false; let closed = false; let paletteOpen = false;
  let budgetDialog = null;
  let launchAdmission = null;
  const admissionForProject = () => connected && launchAdmission?.project === projectID() ? launchAdmission?.value : null;
  let helpCategory = null; let helpScroll = 0; let planningDisabled = false;
  let contextGeneration = 0;
  const activeRefreshes = new Set(); const queuedRefreshes = new Set();
  const pendingTimeouts = new Map();
  let query = ''; let paletteEntries = []; let listRows = []; let selection = 0;
  const focusManager = createFocusManager({ sidebar, main, supervisor: aiSupervisorBox,
    worker: aiWorkerBox, editor: editorBox, autocomplete, palette: paletteList,
    exit: exitDialog, recovery: recoveryList, picker: agentPicker,
    broadcast: broadcastDialog, resume: resumeDialog, help: helpBox, planning: planningDialog, budget: budgetBox }, 'editor', colorsEnabled);
  const focus = () => focusManager.panel();
  let pointerLayoutFocus = null;
  const setFocus = (target, selecting = false) => {
    pointerLayoutFocus = selecting ? pointerLayoutFocus ?? (focus() === 'editor') : null;
    return focusManager.set(target);
  };
  const scrollOffsets = new Map();
  const chatScroll = createChatScrollStore();
  let modelReputationLines = null;
  let aiTeam = null; let aiFilter = 'All'; let aiFocus = 'supervisor'; let aiPreviousScreen = 0;
  let aiDetail = null; let aiDetailScroll = 0;
  const aiBookmarks = new Map();
  const aiVisible = { supervisor: [], worker: [] };
  const aiSelection = { supervisor: 0, worker: 0 };
  const aiSelectedIDs = { supervisor: null, worker: null };
  let autocompleteDismissed = false; let autocompleteEntries = []; let autocompleteSelection = 0;
  let promptIDs = []; let councilIDs = [];
  let sidebarRows = []; let sidebarSelection = 0; const leftCollapsed = new Set();
  let sidebarSelectedID = null; let sidebarItemsSignature = null;
  const sidebarID = (row) => row ? `${row.type}:${row.id}` : null;
  const selectSidebar = (index) => { sidebarSelection = Math.max(-1, Math.min(sidebarRows.length - 1, index));
    sidebarSelectedID = sidebarSelection < 0 ? 'global:ai-team' : sidebarID(sidebarRows[sidebarSelection]); };
  let originalPrompt = null; let workspaceTab = 'OVERVIEW'; let outputEvents = []; let outputSequence = 0;
  let inboxMessages = [];
  let selectedDiff = null;
  let selectedLog = null;
  let agentTreeSelection = 0;
  let outputMissionID = null; let selectedAgent = null; let agentSelectorOpen = false;
  let agentPickerSelection = 0;
  let inputMode = 'MISSION'; let agentRecipient = null; let broadcastRecipients = [];
  let broadcastPending = false; const broadcastSent = new Set(); const drafts = new Map();
  let exitOpen = false; let exitSelection = 0; let quitRequested = false; let exitBusy = false; let exitStatus = null; let exitError = '';
  let recoveryItems = []; let recoveryOpen = false; let recoverySelection = 0;
  let resumePending = null; let resumeConfirm = false;
  let subscriptionMissionID = null; let outputRenderTimer = null; let outputGeneration = 0;
  let keySequence = 0;
  const workspaceViews = new Map(); const selectedAgents = new Map(); const liveCollapsed = new Map();
  const availableOutputAgents = () => outputAgents(outputEvents, mission?.Tasks, mission?.SupervisorExecutions);
  const overlayOpen = () => Boolean(monitor) || budgetDialog !== null || helpCategory !== null || paletteOpen || agentSelectorOpen || recoveryOpen || exitOpen ||
    broadcastPending || resumeConfirm || planningDisabled;
  const diagnostics = createTuiDiagnostics(input, screen, { sidebar, main, supervisor: aiSupervisorBox,
    worker: aiWorkerBox, editor: editorBox, autocomplete, palette: paletteList, exit: exitDialog,
    recovery: recoveryList, picker: agentPicker, broadcast: broadcastDialog, resume: resumeDialog,
    help: helpBox, planning: planningDialog, budget: budgetBox },
  { focus: () => focusManager.active(), modal: () => overlayOpen(),
    autocomplete: () => autocompleteEntries.length > 0 });
  diagnostics.trackEditor(editor);
  const sidebarPositions = new Map();
  const workspaceTabs = ['OUTPUT', 'TASK TREE', 'RESULT', 'DIFF', 'LOGS', 'ARTIFACTS',
    'ACTIVITY', 'AGENT TREE', 'DETAILS', 'OVERVIEW', 'INTEGRATION'];
  let spinner = 0; let auditDraft = false;
  let onboarding = options.onboarding ? await discoverProject(options.onboarding) : null;
  const frames = ['◐', '◓', '◑', '◒'];
  const activeID = () => missionID && missionStates.get(missionID)?.ProjectID === projectID() ? missionID :
    projectMissions(status, missionStates, projectID())[0] ??
      [...missionStates.values()].filter((item) => item?.ProjectID === projectID())
        .sort((a, b) => Date.parse(b.UpdatedAt ?? b.CreatedAt) - Date.parse(a.UpdatedAt ?? a.CreatedAt))[0]?.MissionID ?? null;
  const projectID = () => app.projects.current()?.ProjectID ?? null;
  const routeForDraft = (text) => automaticRouting && inputMode === 'MISSION' && !auditDraft && !wishPreflightResult ?
    requestsMission(text) ? 'MISSION' : 'CHAT' : submissionMode(mode, text, { auditDraft, auditText, modeSetByDraft });
  const progress = () => {
    const tasks = mission?.Tasks ?? [];
    const done = tasks.filter((task) => task.Status === 'SUCCESS').length;
    const ratio = tasks.length ? done / tasks.length : 0;
    return `${'█'.repeat(Math.round(ratio * 12))}${'░'.repeat(12 - Math.round(ratio * 12))} ${done}/${tasks.length}`;
  };
  const content = () => {
    listRows = [];
    const current = projectID(); const id = activeID();
    if (screenIndex === 1) {
      const cardOptions = { originalPrompt, tab: workspaceTab, timeZone: options.config?.runtime?.timeZone, now: new Date().toISOString(), spinner, connected,
        collapsed: liveCollapsed.get(id) ?? new Set(), profiles: aiTeam?.profiles ?? aiTeam?.workers ?? [],
        events: outputForAgent(outputEvents, selectedAgent ?? 'ALL').slice(-500),
        messages: inboxMessages, diff: selectedDiff, selectedExecution: agentTreeSelection, formatParts: paint };
      const card = selectMissionCard(latestSnapshot ?? { ...cardOptions, mission,
        project: projects.find((item) => item.ProjectID === current) }, latestSnapshot ? id : undefined, cardOptions);
      const phase = missionPhase(mission, planning);
      const log = workspaceTab === 'LOGS' && selectedLog?.missionID === id && selectedLog.taskID === taskID ?
        ['', paint([textPart(selectedLog.text)])] : [];
      const preflight = wishPreflightResult ? wishPreflightLines(wishPreflightResult)
        .map((line) => paint([textPart(line)])) : [];
      return [...(phase ? [field('Mission phase', statePart(phase.Label, phase.State), ': '),
        ...(phase.Reason ? [field('Mission blocker', statePart(sanitize(phase.Reason), 'FAILED'), ': ')] : [])] : []),
      ...preflight, ...(preflight.length ? [''] : []), ...card.Lines, ...log];
    }
    if (screenIndex === 2) return [];
    if (screenIndex === 3) return ['COUNCIL', '', ...(app.councilParticipants ?? []).map((item) =>
      `${item.ID}  ${item.Role}  ${item.ProfileID}`), '',
    ...(council ? [field('Council', councilID, ': '), field('Question', council.Question, ': '), field('Status', statePart(council.Status), ': ')] :
      ['Use /council new QUESTION to prepare; /council result ID to inspect.'])];
    if (screenIndex === 4) return ['SETTINGS / HELP · STATUS (/status)', '',
      ...statusDetails(statusView(), headerView().Context, paint), '',
      ...commandRegistry.map((entry) => `${entry.Usage}  ${entry.Description}`)];
    if (screenIndex === 5) return [field('CHAT', current ?? 'select a project', '  '),
      'Read-only chat. Only Controller mission records verify Worker and integration actions.', '',
      ...chat.flatMap(chatLines)];
    if (onboarding) return [`Repository: ${onboarding.RootDirectory}`, `Branch: ${onboarding.DefaultBranch ?? 'none'}`,
      '', 'Press 1 to register and prepare an audit prompt.', 'Press 2 to register only.', 'Press 3 to cancel.',
      'No AI call starts until a prompt is submitted.'];
    if (screenIndex === 0) return [
      field('CONTROLLER', statePart(connected ? '● connected' : '● disconnected',
        connected ? 'CONNECTED' : 'DISCONNECTED'), '  '),
      field('MISSION', [textPart(`${id ?? 'none'}  `), statePart(mission?.Status ?? '')], '  '),
      field('WORKERS', [statePart(status?.RunningProcesses ?? '?'), textPart(' running ', 'label'), separatorPart('/ '),
        statePart(status?.PoolSize ?? status?.MaxWorkers ?? '?'), textPart(' pool ', 'label'), separatorPart('· '),
        statePart(status?.ReservedSlots ?? status?.ActiveWorkers ?? '?'), textPart(' slots reserved', 'label')], '  '),
      '', field('PROGRESS', progress(), '  '), '', paint([textPart('ACTIVE AGENTS', 'label')]),
      ...liveTasks(mission).filter((task) => ['RUNNING', 'CLAIMED', 'REVIEW', 'INTEGRATION'].includes(task.Status))
        .map((task) => paint([statePart(frames[spinner], task.Status), textPart(' '),
          task.WorkerID ? idPart(task.WorkerID) : statePart('waiting'), textPart('  '),
          identity(task.AssignedProfileID ?? 'unassigned'), textPart('  '),
          task.CurrentStep ? textPart(task.CurrentStep) : statePart(task.Status), textPart(`  ${elapsed(task.StartedAt)}`)])),
      ...(!liveTasks(mission).some((task) => task.Status === 'RUNNING') ? ['No active agent tasks.'] : []),
      '', `Queued missions: ${status?.QueuedMissions?.length ?? 0}  ·  Finished: ${status?.FinishedMissions?.length ?? 0}`,
      '', 'Select a mission or AI TEAM from the left.'
    ];
    return [];
  };
  const aiFilters = ['All', 'Ready', 'Blocked', 'Unrated', 'Supervisor candidates', 'Worker candidates', 'Council candidates'];
  const candidateRole = { 'Supervisor candidates': 'SUPERVISOR', 'Worker candidates': 'WORKER', 'Council candidates': 'COUNCIL' };
  const availability = (profile) => profile.ConfiguredAvailability !== undefined ? profile.Availability :
    profile.Enabled === false ? 'DISABLED' : profile.Eligible ? 'READY' : 'UNKNOWN';
  const rating = (profile) => profile.Rating ?? (profile.ConfirmedTier ? 'RATED' :
    profile.BenchmarkStatus === 'PROVISIONAL' || profile.ProposedTier ? 'PROVISIONAL' : 'UNRATED');
  const availabilityOrder = { READY: 0, BLOCKED: 1, UNKNOWN: 2, DISABLED: 3 };
  let aiRowCache;
  const aiRows = (section) => {
    if (section === 'supervisor') return aiTeam?.supervisors ?? [];
    if (aiRowCache?.team === aiTeam && aiRowCache?.filter === aiFilter) return aiRowCache.rows;
    const workers = aiTeam?.workers ?? [];
    const included = new Set(workers.map((profile) => profile.ProfileID));
    const candidates = aiTeam?.profiles ?? workers;
    const role = candidateRole[aiFilter];
    const catalog = [...workers, ...candidates.filter((profile) => !included.has(profile.ProfileID) &&
      (role || profile.ProfileID !== aiTeam?.primary?.ProfileID))];
    const rows = catalog.filter((profile) => role ? profile.RoleEligibility?.includes(role) :
      aiFilter === 'Unrated' ? rating(profile) === 'UNRATED' :
        aiFilter === 'All' || availability(profile) === aiFilter.toUpperCase());
    rows.sort((left, right) => availabilityOrder[availability(left)] - availabilityOrder[availability(right)] ||
      (left.Priority ?? Infinity) - (right.Priority ?? Infinity) || left.ProfileID.localeCompare(right.ProfileID));
    aiRowCache = { team: aiTeam, filter: aiFilter, rows };
    return rows;
  };
  const aiSelected = () => aiRows(aiFocus)[aiSelection[aiFocus]];
  const selectAi = (section, index) => { const rows = aiRows(section);
    aiSelection[section] = Math.max(0, Math.min(rows.length - 1, index));
    aiSelectedIDs[section] = rows[aiSelection[section]]?.ProfileID ?? null; };
  const aiBlocker = (code) => ({
    AUTH_NOT_CONFIRMED: 'Authentication unconfirmed', AUTH_EXPIRED: 'Authentication expired',
    AUTH_BLOCKED: 'Authentication blocked',
    AUTH_LOGIN_REQUIRED: 'CLI login required', AUTH_CHECK_UNAVAILABLE: 'CLI authentication check unavailable',
    SUBSCRIPTION_LOGIN_REQUIRED: 'ChatGPT subscription login required', CLI_MISSING: 'CLI missing',
    MODEL_UNSUPPORTED: 'Model absent from CLI catalog', MODEL_CATALOG_UNAVAILABLE: 'CLI catalog unavailable',
    CREDENTIAL_MISSING: 'Direct API credential missing', PROFILE_DISABLED: 'Profile disabled',
    PROFILE_UNAVAILABLE: 'Route availability unconfirmed', ROUTE_UNAVAILABLE: 'Route reported unavailable',
    API_ROUTE_UNSUPPORTED: 'Unsupported API route',
    RUNTIME_UNSUPPORTED: 'Runtime unsupported',
    CONNECTION_EXTERNAL_AUTHORITY_REQUIRED: 'External authorization required',
    CONNECTION_SCHEDULE_CLOSED: 'Outside the configured time window',
    CONNECTION_COMPATIBILITY_UNKNOWN: 'Compatibility evidence unavailable',
    CONNECTION_COMPATIBILITY_UNSUPPORTED: 'Unsupported CLI, version or protocol'
  })[code] ?? code;
  const aiDetailContent = (profile) => {
    if (profile.ConnectionCatalogOnly) {
      const { Connection: connection } = profile;
      const { Budget: budget, Performance: performance, Schedule: schedule } = connection;
      return [
        paint([idPart(profile.ProfileID), separatorPart(' / '), textPart(profile.Provider)]),
        field('CLI / model', `${connection.CLIKind} ${connection.CLIVersion} / ${profile.ModelID}`, '   '),
        field('Route / protocol', `${connection.Mode} / ${connection.Protocol}`, '   '),
        field('Profile / adapter revision', `r${connection.Revision} / r${connection.AdapterRevision}`, '   '),
        field('Configuration compatibility', statePart(connection.Compatibility), '   '),
        field('Availability', `${availability(profile)} / ${profile.Blockers.map(aiBlocker).join(', ')}`, '   '),
        field('Auth / endpoint reference', `${connection.AuthKind} / ${connection.EndpointRef ?? 'Official'}`, '   '),
        field('Credential reference', connection.CredentialRef ?? 'N/A', '   '),
        field('Grant policy reference', connection.GrantPolicyRef, '   '),
        field('Configured roles', connection.Roles.join(', '), '   '),
        field('Task groups / risk', `${connection.TaskGroups.join(', ')} / ${connection.RiskClass}`, '   '),
        field('Capabilities', connection.Capabilities.join(', '), '   '),
        field('Supervisor / Worker rating', `${connection.SupervisorRating ?? 'N/A'} / ${connection.WorkerRating ?? 'N/A'}`, '   '),
        field('Estimated budget', budget ? `${budget.Low}–${budget.High} ${budget.Currency} / ${budget.Unit} (${budget.SourceRef})` : 'N/A', '   '),
        ...(budget ? [field('Estimate recorded / external budget', `${budget.AsOf} / ${budget.ExternalBudgetRef}`, '   ')] : []),
        field('Latency / throughput', performance ?
          `${performance.MedianLatencyMs}/${performance.P95LatencyMs} ms (median/P95) / ${performance.Throughput} ${performance.ThroughputUnit}` : 'N/A', '   '),
        ...(performance ? [field('Reliability / timeouts / rate limits', [
          performance.Reliability, performance.TimeoutRate, performance.RateLimitRate
        ].map(value => `${(value * 100).toFixed(1)}%`).join(' / '), '   '),
        field('Performance recorded / samples', `${performance.AsOf} / ${performance.Count}`, '   ')] : []),
        field('Schedule', `${schedule.TimeZone} / ${connection.InSchedule ? 'Open' : 'Closed'}`, '   '),
        ...schedule.Windows.map(window => field('Window', `${window.Days.join(', ')} ${window.Start}–${window.End}`, '   ')),
        field('Effective period', `${schedule.EffectiveFrom} – ${schedule.EffectiveUntil}`, '   '),
        field('Max duration / timeout / concurrency', `${schedule.MaxDurationMs} ms / ${schedule.TimeoutMs ?? schedule.MaxDurationMs} ms / ${schedule.MaxConcurrency}`, '   ')
      ].join('\n');
    }
    const roles = profile.RoleEligibility?.join(', ') ?? 'UNKNOWN';
    const quota = profile.Runtime === 'CodexCLI' ? aiTeam?.CodexQuota : null;
    const catalogue = aiTeam?.GoalAdapter?.CodexCatalog;
    const advertised = catalogue?.Roles?.find(role => role.ProfileID === profile.ProfileID);
    const declaredSupport = value => value === true ? 'yes' : value === false ? 'no' : 'unknown';
    const history = quota?.History?.filter(row => row.QuotaWindow === 'WEEKLY' &&
      row.ResetAt === quota.Weekly?.ResetsAt).slice(-24) ?? [];
    const blocks = '\u2581\u2582\u2583\u2584\u2585\u2586\u2587\u2588';
    const forecast = quota?.Forecast?.Outlook;
    const moscow = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
    return [
      paint([idPart(profile.ProfileID), textPart('   '), statePart(availability(profile)), textPart('   '), statePart(rating(profile))]),
      field('Provider / model', [textPart(profile.Provider), separatorPart(' / '), identity(profile.ModelID)], '   '),
      field('Runtime / billing', [textPart(profile.Runtime), separatorPart(' / '), statePart(profile.BillingClass ?? 'unknown')], '   '),
      field('Endpoint / effort', [statePart(profile.EndpointProfile ?? '?'), separatorPart(' / '),
        statePart(profile.ReasoningEffort ?? profile.ReasoningMode ?? '?')], '   '),
      ...(advertised ? [
        field('Codex catalog observation', catalogue.ObservedAt ?? 'UNKNOWN', '   '),
        field('Requested model (catalog)', advertised.RequestedModelID, '   '),
        field('Listed / medium / images',
          [advertised.CatalogListed, advertised.CatalogMedium, advertised.CatalogImageInput].map(declaredSupport).join(' / '), '   '),
        field('Effective inference model', advertised.EffectiveInferenceModel ?? 'UNQUALIFIED', '   ')
      ] : []),
      field('Eligible roles', statePart(roles), '   '),
      ...(profile.RoleNote ? [paint([textPart(profile.RoleNote)])] : []),
      field('Assigned', [profile.Role, aiTeam?.councilCandidates?.includes(profile.ProfileID) ? 'COUNCIL' : null]
        .filter(Boolean).join(', ') || 'None', '   '),
      ...(profile.Role === 'PRIMARY SUPERVISOR' ?
        [field('Supervisor automation', statePart(aiTeam.supervisorEnabled ? 'On' : 'Off', aiTeam.supervisorEnabled ? 'ON' : 'DISABLED'), '   ')] : []),
      `${field('Quota', statePart(profile.QuotaStatus ?? 'UNKNOWN'), '   ')}   ${field('Last local check', statePart(profile.LastVerified ?? 'UNKNOWN'), '   ')}`,
      ...(quota ? [
        field('Codex Pro', quota.HoldReasonRu ?? quota.HoldReason ?? quota.Mode, '   '),
        ...quotaReadinessReasons(quota).map(message => field('HOLD', message, '   ')),
        field('Weekly used / remaining', quota.Weekly ? `${quota.Weekly.UsedPercent}% / ${quota.Weekly.RemainingPercent}%` : 'UNKNOWN', '   '),
        field('Short-term remaining', quota.ShortTerm ? `${quota.ShortTerm.RemainingPercent}%` : 'UNKNOWN', '   '),
        field('OWNER reserve / uncommitted headroom', `${quota.OwnerReservePercent}% / ${quota.Forecast?.UncommittedHeadroom ?? 'UNKNOWN'} pp`, '   '),
        field('Weekly reset (Moscow)', quota.Weekly?.ResetsAtMoscow ?? 'UNKNOWN', '   '),
        field('Last account measurement', quota.LastSuccessfulMeasurement ?? 'UNKNOWN', '   '),
        field('Weekly history (0-100%)', history.map(row =>
          blocks[Math.max(0, Math.min(7, Math.floor(row.RemainingPercent * 8 / 100)))]).join('') || 'UNKNOWN', '   '),
        ...(forecast ? [
          field('Conservative forecast', forecast.Horizons.map(row =>
            row.Hours + 'h ' + (row.ConservativeRemainingPercent == null ? '?' : row.ConservativeRemainingPercent + '%')).join(' / '), '   '),
          field('Forecast confidence', forecast.Confidence, '   '),
          field('Projected 25% reserve (Moscow)', forecast.ReserveETA ? moscow.format(new Date(forecast.ReserveETA)) : 'UNKNOWN', '   ')
        ] : [])
      ] : []),
      ...(profile.Role === 'PRIMARY SUPERVISOR' && aiTeam?.BackupRecovery?.length ? [
        field('Backup & Recovery', aiTeam.BackupRecovery.map(row =>
          row.Source + ': ' + row.RPO + (row.AgeMinutes == null ? '' : ' (' + row.AgeMinutes + ' min)') +
          ', latest restore ' + (row.LatestArtifactRestore ?? 'UNVERIFIED')).join(' / '), '   ')
      ] : []),
      field('Blockers', profile.Blockers?.length ?
        statePart(profile.Blockers.map(aiBlocker).join(' / '), availability(profile)) : 'None reported', '   '),
      field('Rating', profile.RatingReason ?? 'Evidence unavailable', '   '),
      ...(profile.ConfirmedTier ? [`${field('Tier', profile.ConfirmedTier, '   ')}   ${field('Recorded quality', profile.QualityScore, '   ')}`] : []),
      ...(profile.RatingEvidence ?? []).map((record) => paint([textPart(`${record.At}  `),
        statePart(record.IdentityConfidence), textPart(`  ${record.Source}  `), idPart(record.ProfileID),
        ...(record.TaskID ? [separatorPart('/'), textPart(record.TaskID)] : [])]))
    ].join('\n');
  };
  const aiPanelContent = (section, panel) => {
    const rows = aiRows(section);
    const oldID = aiSelectedIDs[section];
    const stableIndex = oldID ? rows.findIndex((item) => item.ProfileID === oldID) : -1;
    selectAi(section, stableIndex >= 0 ? stableIndex : aiSelection[section]);
    const profile = rows[aiSelection[section]];
    if (aiDetail === section && profile) return aiDetailContent(profile);
    const width = Math.max(1, panel.width - 5);
    const line = (parts) => paint(clipParts(parts, width));
    const showWorkerHint = section === 'worker' && panel.height >= 5;
    const showDiagnostics = panel.height >= 5 && profile;
    const slots = Math.max(1, panel.height - 2 - Number(showWorkerHint) - Number(Boolean(showDiagnostics)));
    const start = Math.min(Math.max(0, rows.length - slots), Math.max(0, aiSelection[section] - slots + 1));
    aiVisible[section] = rows.slice(start, start + slots).map((_, index) => index + start);
    const lines = showWorkerHint ? [line(fieldParts('Profile', [textPart(rows.length ? aiSelection[section] + 1 : 0), separatorPart('/'), textPart(rows.length)]))] : [];
    for (const index of aiVisible[section]) {
      const item = rows[index];
      const selected = index === aiSelection[section];
      const state = availability(item);
      const tier = item.ConfirmedTier ? ` ${item.ConfirmedTier}` : '';
      const row = line([textPart(selected ? '▸' : ' ', 'focus'), textPart(' '), statePart(state), textPart(' '),
        statePart(rating(item)), textPart(`${tier}  `), idPart(item.ProfileID), textPart(`  ${item.Provider}`),
        separatorPart('/'), textPart(`${item.Runtime} `), identity(item.ModelID)]);
      lines.push(selected && focus() === section ? highlight(row) : row);
    }
    if (showDiagnostics) {
      const issue = profile.Blockers?.[0] ? aiBlocker(profile.Blockers[0]) : profile.RoleNote;
      lines.push(line([...fieldParts('Roles', statePart(profile.RoleEligibility?.join('/') ?? '?')),
        ...(issue ? [separatorPart(' · '), statePart(issue, availability(profile))] : []),
        separatorPart(' · '), identity(profile.ModelID), separatorPart(' · '), statePart(profile.Runtime ?? '?')]));
    }
    if (!rows.length) lines.push('No profiles match this filter.');
    return lines.join('\n');
  };
  const headerView = () => selectHeader(latestSnapshot ?? { current: app.projects.current(), projects,
    width: Math.max(10, (output.columns || 80) - 4) }, latestSnapshot ? {
    current: app.projects.current() } : null, Math.max(10, (output.columns || 80) - 4));
  const statusView = () => selectStatusBar(latestSnapshot ?? { status, team: aiTeam, connected,
    width: output.columns || 80, spinner, mode: routeForDraft(editor.value.trim()), inputMode, admission: admissionForProject(),
    recipient: inputMode === 'AGENT' ? agentRecipient : inputMode === 'BROADCAST' ? broadcastRecipients : null,
    viewAgent: screenIndex === 1 && workspaceTab === 'OUTPUT' ? selectedAgent : null }, latestSnapshot ? {
    connected, spinner, mode: routeForDraft(editor.value.trim()), inputMode, admission: admissionForProject(),
    recipient: inputMode === 'AGENT' ? agentRecipient : inputMode === 'BROADCAST' ? broadcastRecipients : null,
    viewAgent: screenIndex === 1 && workspaceTab === 'OUTPUT' ? selectedAgent : null } : null,
  output.columns || 80, new Date().toISOString());
  const renderStatus = () => {
    const [runtime, working] = statusView().RowParts;
    statusRow1.setContent(paint(runtime));
    statusRow2.setContent(paint(working));
  };
  const chatLines = (entry) => {
    const state = ['QUEUED', 'RUNNING', 'FAILED', 'CANCELLED'].includes(entry.Status) ?
      [separatorPart(' · '), statePart(entry.Status)] : [];
    const head = entry.Role === 'user' ? [textPart('You', 'label'), separatorPart(':'), ...state] :
      entry.Role === 'system' ? [textPart('System', 'label'), separatorPart(':')] :
        entry.Role === 'error' || entry.Error ? [
          statePart('Error'), separatorPart(' ('), entry.Runtime ? textPart(entry.Runtime) : identity(entry.ProfileID),
          separatorPart(' · '), statePart('FAILED'), ...(entry.ErrorCategory ? [separatorPart(' · '), textPart(entry.ErrorCategory)] : []),
          separatorPart(') · '), textPart('/retry', 'success'), separatorPart(':')] :
          [textPart('Jinka', 'label'), separatorPart(' ('), identity(entry.ModelID ?? 'model'), separatorPart('):')];
    return [paint(head), ...String(entry.Content ?? entry.Error ?? '').split('\n').map((line) => paint([textPart(line)])), ''];
  };
  const chatKey = () => `chat:${projectID() ?? 'none'}`;
  const mainMaxScroll = () => Math.max(0, main.getScrollHeight() - (main.height - main.iheight));
  const setMainTop = (line) => { main.childOffset = 0; main.childBase = Math.max(0, Math.min(line, mainMaxScroll())); };
  const scrollKey = () => screenIndex === 1 ? `mission:${missionID}:${workspaceTab}:${selectedAgent ?? 'ALL'}` : screenIndex;
  const draftKey = () => projectID()+":"+ `${inputMode}:${missionID ?? 'none'}:${inputMode === 'AGENT' ? agentRecipient : broadcastRecipients.join(',')}`;
  const switchRecipient = (nextMode, recipient = null) => {
    drafts.set(draftKey(), { value: editor.value, cursor: editor.cursor });
    inputMode = nextMode;
    if (nextMode === 'AGENT') agentRecipient = recipient;
    if (nextMode === 'BROADCAST') broadcastRecipients = recipient;
    const draft = drafts.get(draftKey()) ?? { value: '', cursor: 0 };
    editor.set(draft.value); editor.position(draft.cursor);
    autocompleteDismissed = false; render();
  };
  const underlyingOverlay = () => budgetDialog ? 'budget' : planningDisabled ? 'planning' : resumeConfirm ? 'resume' : recoveryOpen ? 'recovery' : exitOpen ? 'exit' :
      broadcastPending ? 'broadcast' : agentSelectorOpen ? 'picker' : paletteOpen ? 'palette' :
        autocompleteEntries.length && focus() === 'editor' ? 'autocomplete' : null;
  const keyboardContext = () => {
    const profile = screenIndex === 2 && ['supervisor', 'worker'].includes(focus()) ? aiSelected() : null;
    const roles = profile?.RoleEligibility ?? [];
    const canEditProfile = Boolean(profile && !profile.ConnectionCatalogOnly && app.updateAiTeam);
    const workerMember = Boolean(profile && aiTeam?.workers?.some((item) => item.ProfileID === profile.ProfileID));
    const draft = editor.value.trim();
    const commandDraft = draft.startsWith('/') && !draft.includes('\n');
    return { panel: focus(), view: screens[screenIndex], modal: underlyingOverlay(), editorAvailable: Boolean(options.openEditor),
      budgetMenu: budgetDialog?.page === 'menu', budgetPage: budgetDialog?.page,
      canSaveLimits: Boolean(budgetDialog?.page === 'advanced' && budgetDialog.draft && !budgetDialog.busy && app.saveBudgetLimits),
      detail: aiDetail !== null && screenIndex === 2, onboarding: Boolean(onboarding), connected,
      hasProfile: Boolean(profile), canEditProfile, canSetPrimary: canEditProfile && roles.includes('SUPERVISOR'),
      canToggleCouncil: canEditProfile && (roles.includes('COUNCIL') || aiTeam?.councilCandidates?.includes(profile.ProfileID)),
      canToggleWorker: canEditProfile && (roles.includes('WORKER') || workerMember),
      canReorder: canEditProfile && (focus() === 'worker' ? workerMember : Boolean(profile.Priority)),
      canChooseChatProfile: roles.some((role) => ['WORKER', 'SUPERVISOR'].includes(role)),
      councilEnabled: aiTeam?.councilEnabled ?? options.config?.council?.enabled,
      workspaceTab,
      hasExecution: focus() === 'main' && workspaceTab === 'AGENT TREE' &&
        Boolean(executionAttempts(mission)[agentTreeSelection]?.AgentID),
      mode: routeForDraft(draft), inputMode, hasDraft: Boolean(draft) && !commandDraft && !pending, commandDraft: commandDraft && !pending,
      chatReady: Boolean(projectID() && connected && app.chatSend), projectReady: Boolean(projectID() && connected && app.submit),
      targetReady: inputMode === 'AGENT' ? Boolean(missionID && agentRecipient && app.agentMessage) :
        inputMode === 'BROADCAST' && Boolean(missionID && broadcastRecipients.length && app.agentMessage),
      hasSelection: Boolean(focus() === 'editor' ? editor.selection.range : focus() === 'main' && readSurface.current?.selection.range),
      clipboard: Boolean(clipboard), modifiedEnter: options.keyboardCapabilities?.modifiedEnter === true };
  };
  let visibleCaret = null; let visibleDraft = null; let visiblePromptHeight = null;
  const renderUnsafe = () => {
    if (closed) return;
    const width = output.columns || 80; const height = output.rows || 24;
    const innerWidth = textColumns(editorBox);
    const visualRows = (text) => editorVisualRows(text, innerWidth, 4, true).length;
    const layout = promptLayout(height, width, pointerLayoutFocus ?? (focus() === 'editor'), visualRows(editor.value));
    if (options.buildIdentity) layout.main = Math.max(1, layout.main - 1);
    if (screenIndex === 1 && mission && focus() !== 'editor' && !editor.value) {
      layout.main += layout.prompt - 3;
      layout.prompt = 3;
      layout.promptTop = height - 6;
    }
    const { side } = layout;
    aiTeamNav.width = side; aiTeamNav.style = widgetStyle('panel');
    const navText = paint([textPart(' AI TEAM  › ', 'label')]);
    aiTeamNav.setContent(focus() === 'sidebar' && sidebarSelection === -1 ? highlight(navText) : navText);
    sidebar.top = contentTop + 3; sidebar.width = side; sidebar.height = Math.max(2, layout.main - 3);
    projectBox.left = 0; projectBox.top = contentTop + sidebar.height;
    projectBox.hide();
    const previousScroll = sidebar.getScroll();
    sidebarRows = currentMissionTree({ projects, states: missionStates, status: status ?? {},
      projectID: projectID(), missionID: activeID(), worktrees, collapsed: leftCollapsed });
    if (sidebarSelectedID === 'global:ai-team') sidebarSelection = -1;
    else if (sidebarSelectedID) { const found = sidebarRows.findIndex((row) => sidebarID(row) === sidebarSelectedID);
      sidebarSelection = found < 0 ? Math.min(sidebarSelection, Math.max(0, sidebarRows.length - 1)) : found; }
    else sidebarSelection = Math.min(sidebarSelection, Math.max(0, sidebarRows.length - 1));
    sidebarSelectedID = sidebarSelection < 0 ? 'global:ai-team' : sidebarID(sidebarRows[sidebarSelection]);
    const sidebarItems = sidebarRows.map((entry) =>
      paint(clipParts(entry.Parts ?? [textPart(entry.label, entry.type === 'section' ? 'label' : 'value')], side - 3)));
    const nextSignature = JSON.stringify(sidebarItems);
    if (sidebarItemsSignature !== nextSignature) { sidebar.setItems(sidebarItems); sidebarItemsSignature = nextSignature;
      sidebar.setScroll(previousScroll); }
    if (sidebarSelection >= 0) sidebar.select(sidebarSelection);
    main.left = side; main.width = Math.max(10, width - side); main.height = layout.main;
    if (screenIndex === 2) {
      main.hide(); aiSupervisorBox.show(); aiWorkerBox.show();
      const upper = aiDetail === 'supervisor' ? Math.max(3, layout.main - 2) : aiDetail === 'worker' ? 3 :
        Math.max(3, Math.floor(layout.main * .32));
      for (const panel of [aiSupervisorBox, aiWorkerBox]) { panel.left = side; panel.width = main.width; }
      if (layout.main < 5) {
        const [visible, hidden] = aiFocus === 'worker' ? [aiWorkerBox, aiSupervisorBox] : [aiSupervisorBox, aiWorkerBox];
        hidden.hide();
        visible.top = contentTop; visible.height = layout.main;
      } else {
        aiSupervisorBox.top = contentTop; aiSupervisorBox.height = upper;
        aiWorkerBox.top = contentTop + upper; aiWorkerBox.height = layout.main - upper;
      }
      aiSupervisorBox.setLabel(aiDetail === 'supervisor' ? ' SUPERVISOR DETAILS ' :
        paint([textPart(' SUPERVISOR & COUNCIL  ', 'label'), separatorPart('·  '),
          statePart(aiTeam?.primary?.Availability ?? 'UNKNOWN'), textPart(' ')]));
      aiWorkerBox.setLabel(aiDetail === 'worker' ? ' PROFILE DETAILS ' :
        paint([textPart(' WORKER POOL  ', 'label'), separatorPart('·  '), statePart(aiFilter),
          separatorPart(' ('), textPart(aiRows('worker').length), separatorPart(') ')]));
      aiSupervisorBox.setContent(connected ? aiPanelContent('supervisor', aiSupervisorBox) :
        `${paint([textPart('Press '), textPart('R', 'success'), textPart(' to reconnect.')])}\n${paint([textPart(notice)])}`);
      if (modelReputationLines) aiWorkerBox.setLabel(' MODEL REPUTATION ');
      aiWorkerBox.setContent(connected ? modelReputationLines ? modelReputationLines.map(line=>paint([textPart(line)])).join('\n') : aiPanelContent('worker', aiWorkerBox) :
        paint([textPart('Profiles unavailable while the Controller is '), statePart('disconnected'), separatorPart('.')]));
      aiSupervisorBox.setScroll(aiDetail === 'supervisor' ? aiDetailScroll : 0);
      aiWorkerBox.setScroll(aiDetail === 'worker' ? aiDetailScroll : 0);
    } else { main.show(); aiSupervisorBox.hide(); aiWorkerBox.hide(); }
    separator.top = layout.promptTop - 1;
    editorBox.height = layout.prompt;
    editorBox.setLabel(inputMode === 'AGENT' ? ` MESSAGE TO: ${agentRecipient ?? 'SELECT AGENT'} ` :
      inputMode === 'BROADCAST' ? ` BROADCAST TO: ${broadcastRecipients.join(', ')} ` :
        automaticRouting && !editor.value && !auditDraft ? ' CHAT PROMPT · AUTO MISSION ' :
        routeForDraft(editor.value) === 'CHAT' ? ' CHAT PROMPT · READ-ONLY ' : ' MISSION PROMPT ');
    const context = { projects: projects.map((item) => item.ProjectID),
      missions: [...missionStates.keys()], tasks: mission?.Tasks?.map((item) => item.TaskID) ?? [],
      profiles: (aiTeam?.workers ?? agents).map((item) => item.ProfileID),
      councils: councilIDs, prompts: promptIDs,
      agents: availableOutputAgents().map((item) => item.ID) };
    autocompleteEntries = focus() === 'editor' && !paletteOpen && !autocompleteDismissed ?
      commandSuggestions(editor.value.slice(0, editor.cursor), context) : [];
    if (autocompleteEntries.length) {
      autocompleteSelection = Math.min(autocompleteSelection, autocompleteEntries.length - 1);
      const popupHeight = Math.min(autocompleteEntries.length + 2, Math.max(3, layout.promptTop - 3));
      autocomplete.top = layout.promptTop - popupHeight;
      autocomplete.left = Math.min(side, Math.max(0, width - 34));
      autocomplete.width = Math.max(30, width - autocomplete.left);
      autocomplete.height = popupHeight;
      autocomplete.setLabel(` COMMANDS  ${autocompleteEntries.length} matches `);
      autocomplete.setItems(autocompleteEntries.map((entry) =>
        `${entry.Command}  ${entry.Arguments.length ? `<${entry.Arguments.join(',')}> ` : ''}· ${entry.Description}  [${entry.Category}]`));
      autocomplete.select(autocompleteSelection); autocomplete.show(); autocomplete.setFront();
    } else autocomplete.hide();
    if (agentSelectorOpen) {
      const available = availableOutputAgents();
      agentPicker.setItems(available.map((entry) =>
        `${entry.ID}  ${entry.Role}  ${entry.Provider}/${entry.Model}  ${entry.Status}  ${entry.TaskID}`));
      agentPickerSelection = Math.min(agentPickerSelection, Math.max(0, available.length - 1));
      agentPicker.select(agentPickerSelection); agentPicker.show(); agentPicker.setFront();
    } else agentPicker.hide();
    if (broadcastPending) { broadcastDialog.setContent(`Send to: ${broadcastRecipients.join(', ')}`);
      broadcastDialog.show(); broadcastDialog.setFront(); } else broadcastDialog.hide();
    if (exitOpen) {
      const facts = exitStatus ?? status;
      const counts = 'Активные миссии: ' + (facts?.ActiveMissions?.length ?? '?') +
        ' · В очереди: ' + (facts?.QueuedMissions?.length ?? '?');
      const consequence = quitRequested || exitSelection === 1 ?
        'Controller приостанавливает очередь, останавливает свои процессы, ожидает завершения активных миссий и проверяет checkpoints.' :
        exitSelection === 0 ? 'Закрывается только это окно. Для подключения снова запустите jinka.' : 'Текущая сессия останется открытой.';
      exitDialog.setItems(quitRequested ? ['Отмена — вернуться в Jinka.', 'Подтвердить остановку Controller'] : exitOptions);
      exitDialog.select(exitSelection);
      exitDetails.setContent([counts, exitError || consequence, '↑/↓  Выбор    Enter  Подтвердить    Esc  Назад'].join('\n'));
      exitDetails.setFront(); exitDialog.show(); exitDialog.setFront();
    } else exitDialog.hide();
    if (recoveryOpen) { recoveryList.setItems(recoveryItems.map((item) =>
      `${item.ProjectID}  ${item.MissionID}  ${item.Status}  done:${item.CompletedTasks} interrupted:${item.InterruptedTasks} remaining:${item.RemainingTasks} worktrees:${item.Worktrees}`));
      recoveryList.select(recoverySelection); recoveryList.show(); recoveryList.setFront(); } else recoveryList.hide();
    if (resumeConfirm) { resumeDialog.setContent(`Resume ${resumePending?.MissionID} / ${resumePending?.TaskID}?`);
      resumeDialog.show(); resumeDialog.setFront(); } else resumeDialog.hide();
    const contextForKeys = keyboardContext();
    const activeOverlay = helpCategory !== null ? 'help' : contextForKeys.modal;
    if (planningDisabled || budgetDialog || helpCategory !== null) { dialogBackdrop.show(); dialogBackdrop.setFront(); }
    else dialogBackdrop.hide();
    if (planningDisabled) {
      planningDialog.setLabel(' LAUNCH DIAGNOSTICS ');
      planningDialog.width = Math.min(93, Math.max(12, width - 2));
      planningDialog.height = Math.min(16, Math.max(3, height - contentTop - 3));
      planningDialog.setContent(launchDiagnosticLines(planningDisabled).map(row=>paint(clipParts(row, planningDialog.width - 4))).join('\n'));
      planningDialog.show(); planningDialog.setFront();
    } else planningDialog.hide();
    if (budgetDialog) {
      budgetBox.width = Math.min(92, Math.max(16, width - 2));
      budgetBox.height = Math.min(24, Math.max(4, height - (options.buildIdentity ? contentTop + 3 : 5)));
      const { lines, selected } = budgetDialog.page === 'advanced' ? budgetDialogLines(budgetDialog, Date.now(), budgetBox.width - 3) : budgetMenuLines(budgetDialog);
      budgetBox.setContent(lines.map((line) => paint(clipParts(line, Math.max(1, budgetBox.width - 3)))).join('\n'));
      budgetBox.show(); budgetBox.setFront();
      const page = Math.max(1, budgetBox.height - 2);
      const top = selected < 0 ? 0 : Math.max(0, selected - page + 1);
      budgetBox.setScroll(Math.max(0, Math.min(lines.length - page, top + budgetDialog.scroll)));
    } else budgetBox.hide();
    if (helpCategory !== null) {
      helpBox.width = Math.min(88, Math.max(10, width - 2));
      helpBox.height = Math.min(25, Math.max(3, height - (options.buildIdentity ? contentTop + 3 : 4)));
      const category = helpCategories[helpCategory];
      helpBox.setLabel(` Keyboard help · ${category} (${helpCategory + 1}/${helpCategories.length}) `);
      const entries = keyboardHelpEntries(category, contextForKeys);
      helpBox.setContent(entries.map((entry) =>
        `${paint([textPart(entry.key, entry.enabled ? 'success' : 'label'), textPart(`  ${entry.description}`)])}` +
        (entry.enabled ? '' : `\n    ${paint([statePart('Unavailable'), separatorPart(' · '), textPart(entry.unavailable)])}`)).join('\n\n'));
      helpBox.show(); helpBox.setFront(); helpBox.setScroll(helpScroll);
    } else helpBox.hide();
    shortcutBar.setContent(paint(shortcutBarParts({ ...contextForKeys, modal: activeOverlay }, width)));
    focusManager.sync(activeOverlay);
    const remoteBuild = latestSnapshot ? latestSnapshot.Health?.BuildIdentity : options.controllerIdentity;
    const identity = options.buildIdentity;
    const warning = identity && (buildMismatch(identity, remoteBuild) || connected && !remoteBuild && identity.BuildNumber !== null);
    if (identity) for (const dialog of [budgetBox, helpBox, palette, recoveryList, agentPicker,
      exitDialog, planningDialog, resumeDialog, broadcastDialog]) {
      if (dialog.visible && dialog.atop < contentTop) dialog.top = contentTop;
    }
    const contextHeader = headerView().Parts;
    header.setContent(identity ? [
      paint(clipParts([textPart('JINKA', 'focus'), textPart(buildLabel(identity).slice('JINKA'.length))], width - 4)),
      paint(warning ? clipParts([statePart('VERSION_MISMATCH', 'ERROR'), separatorPart(),
        textPart(remoteBuild ? 'Controller ' + buildLabel(remoteBuild) : 'Controller build unreported')], width - 4) : contextHeader.slice(2))
    ].join('\n') : paint(contextHeader));
    if (options.presentationLabel) header.setContent(options.presentationLabel === 'REPLAY' ?
      'Jinka Community Lab   |   REPLAY   |   ' + (app.projects.current()?.DisplayName ?? '') :
      options.presentationLabel + '   |   ' + header.getContent());
    const noticeText = notice ? `── ${shorten(notice, Math.max(10, width - 8))} ` : '';
    separator.setContent((' Focus · '+(activeOverlay ?? focus()).toUpperCase()+' '+noticeText).slice(0,width).padEnd(width,'─'));
    const message = content().join('\n');
    if (screenIndex === 1 || screenIndex === 5) {
      main.parseTags = false; main.wrap = false;
      const surfaceID = screenIndex === 5 ? chatKey() : [projectID(), activeID(), taskID, scrollKey()].join(':');
      readSurface.prepare(surfaceID, message,
        { tagged: true, columns: textColumns(main) });
    } else {
      readSurface.clear();
      main.parseTags = true; main.wrap = true;
      main.setContent(message);
    }
    if (screenIndex === 5) setMainTop(chatScroll.apply(chatKey(), chat, mainMaxScroll()));
    else main.setScroll(scrollOffsets.get(scrollKey()) ?? 0);
    const unread = screenIndex === 5 ? chatScroll.get(chatKey()).UnreadMessageCount : 0;
    main.setLabel(` ${screens[screenIndex].toUpperCase()} ${unread ? `· ↓ NEW MESSAGES (${unread}) · End ` : ''}`);
    promptSurface.prepare('prompt:' + draftKey(), editor.value, {
      columns: innerWidth, range: editor.selection, caret: focus() === 'editor' && !activeOverlay ? editor.cursor : null,
      placeholder: 'Type a prompt or /command…'
    });
    const line = visualPosition(promptSurface.current.rows, editor.cursor).row;
    const viewportRows = Math.max(1, editorBox.height - editorBox.iheight);
    const previous = editorBox.childBase;
    if (editor.cursor !== visibleCaret || editor.value !== visibleDraft || viewportRows !== visiblePromptHeight) {
      if (line < previous) editorBox.scrollTo(line);
      else if (line >= previous + viewportRows) editorBox.scrollTo(line - viewportRows + 1);
    }
    visibleCaret = editor.cursor; visibleDraft = editor.value; visiblePromptHeight = viewportRows;
    renderStatus();
    approval.draw(ownerApproval, connected);
    screen.render();
    options.onUiState?.({ screen: screens[screenIndex], projectID: projectID(), missionID, outputMissionID,
      outputSequence, selectedAgent, logicalFocus: focusManager.active(),
      actualFocus: screen.focused === sidebar ? 'sidebar' : screen.focused === main ? 'main' :
        screen.focused === aiSupervisorBox ? 'supervisor' : screen.focused === aiWorkerBox ? 'worker' :
          screen.focused === editorBox ? 'editor' : screen.focused === autocomplete ? 'autocomplete' :
            screen.focused === paletteList ? 'palette' : screen.focused === helpBox ? 'help' : screen.focused === budgetBox ? 'budget' : 'overlay',
      sidebarSelection, aiSelection: { ...aiSelection }, agentTreeSelection,
      cursor: editor.cursor, mainScroll: main.getScroll(), mainTop: main.childBase, mainMaxScroll: mainMaxScroll(),
      missionPhase: missionPhase(mission, planning)?.Label ?? null,
      chatScroll: screenIndex === 5 ? chatScroll.get(chatKey()) : null,
      sidebarSelectedID, aiSelectedIDs: { ...aiSelectedIDs },
      borderColors: { sidebar: sidebar.style.border.fg, main: main.style.border.fg,
        supervisor: aiSupervisorBox.style.border.fg, worker: aiWorkerBox.style.border.fg,
        editor: editorBox.style.border.fg },
      focusedPanels: focusManager.ordinaryActive() });
  };
  const render = () => {
    if (closed || monitor || fullEditor) return;
    try { renderUnsafe(); } catch (error) { fail(error); }
  };
  const refresh = async () => {
    if (closed || monitor || fullEditor) return;
    const generation = contextGeneration;
    if (activeRefreshes.has(generation)) { queuedRefreshes.add(generation); return; }
    queuedRefreshes.delete(generation);
    activeRefreshes.add(generation);
    const requestedProjectID = projectID();
    const isCurrent = () => !closed && generation === contextGeneration && requestedProjectID === projectID();
    try {
      if (app.statusSnapshot) {
        const snapshot = await app.statusSnapshot({ sinceRevision: snapshotRevision, projectID: requestedProjectID, missionID,
          selectedAgent, outputAfter: missionID && missionID === outputMissionID ? outputSequence : 0, timeoutMs: 1000 });
        if (!isCurrent()) return;
        snapshotRevision = snapshot.Revision; latestSnapshot = snapshot;
        status = snapshot.Status; projects = snapshot.Projects; agents = snapshot.Agents; aiTeam = snapshot.AiTeam;
        connected = true;
        const historyRecords = snapshot.History ?? [];
        missionStates = new Map((snapshot.MissionStates ?? []).map((state) => [state.MissionID, state]));
        if (missionID && missionStates.get(missionID)?.ProjectID !== projectID()) { missionID = null; taskID = null; }
        if (!missionID) missionID = snapshot.SelectedMissionID ?? activeID();
        const id = snapshot.SelectedMissionID ?? activeID();
        mission = id ? missionStates.get(id) : null;
        if (mission && !taskID) taskID = mission.Tasks?.find((task) => task.Status === 'RUNNING')?.TaskID ??
          mission.Tasks?.[0]?.TaskID ?? null;
        if (id !== outputMissionID) {
          if (outputMissionID) { workspaceViews.set(outputMissionID, workspaceTab);
            selectedAgents.set(outputMissionID, selectedAgent); }
          outputMissionID = id; outputEvents = []; outputSequence = 0; inboxMessages = [];
          selectedAgent = selectedAgents.get(id) ?? null;
          originalPrompt = null;
          workspaceTab = workspaceViews.get(id) ?? (mission?.Status === 'RUNNING' ? app.observeMission ? 'ACTIVITY' : 'OUTPUT' : 'RESULT');
        }
        const replay = snapshot.OutputReplay;
        if (id && replay) {
          if (replay.gap) { outputEvents = []; outputSequence = 0; }
          const known = new Set(outputEvents.map((event) => event.Sequence));
          outputEvents.push(...replay.events.filter((event) => !known.has(event.Sequence)));
          outputEvents = outputEvents.slice(-5000); outputSequence = replay.lastSequence;
          if (!selectedAgent || selectedAgent !== 'ALL' && !availableOutputAgents().some((item) => item.ID === selectedAgent))
            selectedAgent = availableOutputAgents()[0]?.ID ?? 'ALL';
        }
        worktrees = snapshot.Worktrees ?? [];
        chat = snapshot.Chat ?? [];
        if (id && selectedAgent && snapshot.AgentInboxAgentID === selectedAgent) inboxMessages = snapshot.AgentInbox ?? [];
        else inboxMessages = [];
        originalPrompt = historyRecords.find((item) => item.PromptID === mission?.PromptID)?.OriginalPrompt ?? null;
        templates = snapshot.PromptTemplates ?? templates;
        promptIDs = historyRecords.map((item) => item.PromptID);
        councilIDs = snapshot.CouncilIDs ?? [];
        if (screenIndex === 1 && workspaceTab === 'DIFF' && id && taskID && app.worktreeDiff) {
          try { const detail = await app.worktreeDiff(id, taskID);
            if (!isCurrent()) return;
            selectedDiff = taskDiffLines(detail, missionStates.get(id)?.Tasks?.find(task => task.TaskID === taskID)); }
          catch (error) { if (isCurrent()) selectedDiff = [`Diff unavailable: ${error.message}`]; }
        }
        if (screenIndex === 3 && councilID) {
          const result = await app.council.result(councilID);
          if (!isCurrent()) return;
          council = result;
        }
      } else {
      latestSnapshot = null;
      const nextStatus = await app.status();
      if (!isCurrent()) return;
      const nextProjects = await app.projects.list();
      if (!isCurrent()) return;
      const nextAgents = await app.agents();
      if (!isCurrent()) return;
      status = nextStatus; projects = nextProjects; agents = nextAgents; connected = true;
      const historyRecords = requestedProjectID && app.history ? await app.history(requestedProjectID).list() : [];
      if (!isCurrent()) return;
      const ids = [...new Set([...(status?.ActiveMissions ?? []), ...(status?.QueuedMissions ?? []),
        ...(status?.FinishedMissions ?? []).map((item) => item.MissionID),
        ...historyRecords.map((item) => item.MissionID).filter(Boolean)])];
      const loadedStates = await Promise.all(ids.map(async (id) => {
        try { return [id, await app.missionStatus(id)]; } catch { return null; }
      }));
      if (!isCurrent()) return;
      missionStates = new Map(loadedStates.filter(Boolean));
      if (missionID && missionStates.get(missionID)?.ProjectID !== projectID()) { missionID = null; taskID = null; }
      if (!missionID) missionID = activeID();
      const id = activeID();
      mission = id ? missionStates.get(id) : null;
      if (mission && !taskID) taskID = mission.Tasks?.find((task) => task.Status === 'RUNNING')?.TaskID ?? mission.Tasks?.[0]?.TaskID ?? null;
      if (app.aiTeam && (!aiTeam || screenIndex === 2)) {
        const team = await app.aiTeam(); if (!isCurrent()) return; aiTeam = team;
      }
      if (requestedProjectID) {
        const trees = await app.worktrees(requestedProjectID); if (!isCurrent()) return; worktrees = trees;
      }
      if (screenIndex === 1 && workspaceTab === 'DIFF' && id && taskID && app.worktreeDiff) {
        try { const detail = await app.worktreeDiff(id, taskID);
          if (!isCurrent()) return;
          selectedDiff = taskDiffLines(detail, missionStates.get(id)?.Tasks?.find(task => task.TaskID === taskID)); }
        catch (error) { if (isCurrent()) selectedDiff = [`Diff unavailable: ${error.message}`]; }
      }
      if (screenIndex === 5 && requestedProjectID && app.chatHistory) {
        const history = await app.chatHistory(requestedProjectID); if (!isCurrent()) return; chat = history;
      }
      if (screenIndex === 3 && councilID) {
        const result = await app.council.result(councilID); if (!isCurrent()) return; council = result;
      }
      if (id !== outputMissionID) {
        if (outputMissionID) { workspaceViews.set(outputMissionID, workspaceTab);
          selectedAgents.set(outputMissionID, selectedAgent); }
        outputMissionID = id; outputEvents = []; outputSequence = 0; inboxMessages = [];
        selectedAgent = selectedAgents.get(id) ?? null;
        originalPrompt = null;
        workspaceTab = workspaceViews.get(id) ?? (mission?.Status === 'RUNNING' ? app.observeMission ? 'ACTIVITY' : 'OUTPUT' : 'RESULT');
      }
      if (mission?.PromptID && requestedProjectID && app.history) {
        const record = await app.history(requestedProjectID).show(mission.PromptID);
        if (!isCurrent()) return;
        originalPrompt = record?.OriginalPrompt ?? null;
      }
      if (id && app.outputReplay) {
        const replay = await app.outputReplay(id, { after: outputSequence });
        if (!isCurrent()) return;
        if (replay.gap) { outputSequence = 0; outputEvents = [];
          const full = await app.outputReplay(id, { after: 0 }); if (!isCurrent()) return;
          outputEvents = full.events; outputSequence = full.lastSequence; }
        else { const known = new Set(outputEvents.map((event) => event.Sequence));
          outputEvents.push(...replay.events.filter((event) => !known.has(event.Sequence)));
          outputEvents = outputEvents.slice(-5000);
          outputSequence = replay.lastSequence; }
        if (!selectedAgent || selectedAgent !== 'ALL' && !availableOutputAgents().some((item) => item.ID === selectedAgent))
          selectedAgent = availableOutputAgents()[0]?.ID ?? 'ALL';
      }
      if (id && /^(SUPERVISOR|WORKER-\d+)$/.test(selectedAgent ?? '') && app.agentInbox) {
        try { const messages = await app.agentInbox(id, selectedAgent); if (!isCurrent()) return; inboxMessages = messages; }
        catch { if (isCurrent()) inboxMessages = []; }
      } else inboxMessages = [];
      if (id && !app.statusSnapshot) subscribeOutput(id).catch(() => {});
      if (!templates.length && app.promptTemplates) {
        const values = await app.promptTemplates(); if (!isCurrent()) return; templates = values;
      }
      promptIDs = historyRecords.map((item) => item.PromptID);
      if (app.council?.list) {
        const councils = await app.council.list(); if (!isCurrent()) return;
        councilIDs = councils.map((item) => item.CouncilID);
      }
      }
      if (screenIndex === 1 && workspaceTab === 'LOGS' && mission?.MissionID && taskID && app.taskLog) {
        const logMissionID = mission.MissionID; const logTaskID = taskID;
        const text = await app.taskLog(logMissionID, logTaskID)
          .catch((error) => 'Log unavailable: ' + sanitize(error.message));
        if (isCurrent() && workspaceTab === 'LOGS' && mission?.MissionID === logMissionID && taskID === logTaskID)
          selectedLog = { missionID: logMissionID, taskID: logTaskID, text };
      }
      const pending = mission?.ProjectID === projectID() && pendingCouncil(outputEvents, mission.MissionID);
      if (!pending) ownerApproval = null;
      else {
        const result = await app.council?.result?.(pending)?.catch(() => null);
        if (!isCurrent()) return;
        ownerApproval = councilApproval(mission, result, pending);
      }
      if (isCurrent() && notice.startsWith('Controller disconnected')) notice = 'Controller reconnected';
    } catch (error) { if (isCurrent()) { connected = false; launchAdmission = null; notice = `Controller disconnected: ${error.message}`; } }
    finally {
      activeRefreshes.delete(generation);
      const queued = queuedRefreshes.delete(generation) && generation === contextGeneration;
      const changedProject = requestedProjectID !== projectID();
      if (!closed && (queued || changedProject)) setImmediate(() => { if (!closed) refresh().catch(() => {}); });
      if (isCurrent()) render();
    }
  };
  const subscribeOutput = async (id) => {
    if (closed || !app.outputWait || !id || subscriptionMissionID === id) return;
    subscriptionMissionID = id;
    const generation = ++outputGeneration;
    while (!closed && generation === outputGeneration && subscriptionMissionID === id && outputMissionID === id) {
      try {
        const replay = await app.outputWait(id, { after: outputSequence });
        if (generation !== outputGeneration || subscriptionMissionID !== id || outputMissionID !== id || closed) break;
        if (replay.gap) { outputSequence = 0; outputEvents = []; continue; }
        const known = new Set(outputEvents.map((event) => event.Sequence));
        outputEvents.push(...replay.events.filter((event) => !known.has(event.Sequence)));
        outputEvents = outputEvents.slice(-5000); outputSequence = replay.lastSequence;
        if (replay.events.length && !outputRenderTimer) outputRenderTimer = setTimeout(() => {
          outputRenderTimer = null; if (!closed && generation === outputGeneration) render(); }, 150);
      } catch { break; }
    }
    if (generation === outputGeneration && subscriptionMissionID === id) subscriptionMissionID = null;
  };
  const navigate = (index) => { scrollOffsets.set(scrollKey(), main.getScroll());
    if (screenIndex !== 2 && index === 2) aiPreviousScreen = screenIndex;
    screenIndex = (index + screens.length) % screens.length; selection = 0;
    if (screenIndex === 2 && focus() === 'main') setFocus(aiFocus);
    else if (screenIndex !== 2 && ['supervisor', 'worker'].includes(focus())) setFocus('main');
    refresh().catch(() => {}); render(); };
  const revealSelection = () => {
    const offset = screenIndex === 3 ? 3 : [1, 2].includes(screenIndex) ? 2 : 0;
    const row = selection + offset;
    const top = scrollOffsets.get(screenIndex) ?? 0;
    const visible = Math.max(1, main.height - 2);
    if (row < top) scrollOffsets.set(screenIndex, row);
    else if (row >= top + visible) scrollOffsets.set(screenIndex, row - visible + 1);
  };
  let editorProjects = [];
  const openFullEditor = async (requested = projectID() ?? options.editorProject) => {
    if (closed || fullEditor || !options.openEditor) return;
    try {
      if (!requested) {
        editorProjects = await options.editorProjects();
        if (editorProjects.length > 1) { openPalette('Mission Editor V2 /'); return; }
        requested = editorProjects[0];
      }
      if (!requested) throw new Error('Mission Editor V2: select a registered project');
      fullEditor = true;
      stopSelecting();
      screen.mouseDown = null;
      const locked = screen.lockKeys;
      screen.lockKeys = true;
      output.write('\x1b[?2004l');
      screen.leave();
      const dashboardInput = input.listeners('data');
      input.pause();
      for (const listener of dashboardInput) input.removeListener('data', listener);
      try { notice = (await options.openEditor(requested, input, output)).Status; }
      finally {
        screen.lockKeys = locked;
        if (!closed) {
          for (const listener of dashboardInput) input.on('data', listener);
          screen.enter();
          screen.program.enableMouse();
          screen.program.setMouse({ sendFocus: true }, true);
          input.resume();
          output.write('\x1b[?2004h');
        }
        fullEditor = false;
      }
    } catch (error) { notice = error.message; }
    render();
    await refresh();
  };
  const choose = async (item) => {
    if (item.type === 'full-editor') {
      closePalette();
      await openFullEditor(item.id);
      return;
    }
    if (!item) return;
    if (item.type === 'screen') { navigate(item.id); return; }
    if (item.type === 'project') {
      const generation = ++contextGeneration;
      outputGeneration += 1; subscriptionMissionID = null;
      await app.selectProject(item.id);
      if (closed || generation !== contextGeneration) return;
      missionID = null; taskID = null;
      mission = null; missionStates = new Map(); chat = []; outputEvents = []; outputSequence = 0;
      outputMissionID = null; inboxMessages = []; originalPrompt = null; selectedAgent = null;
      selectedDiff = null; selectedLog = null; latestSnapshot = null; snapshotRevision = 0; worktrees = [];
      notice = 'Project selected'; await refresh(); return; }
    if (item.type === 'mission') { scrollOffsets.set(scrollKey(), main.getScroll());
      contextGeneration += 1; outputGeneration += 1; subscriptionMissionID = null;
      sidebarPositions.set(missionID, sidebarSelection);
      missionID = item.id; selectSidebar(sidebarPositions.get(missionID) ?? sidebarSelection);
      taskID = null; outputEvents = []; outputSequence = 0; outputMissionID = null; inboxMessages = [];
      navigate(1); await refresh();
      if (app.observeMission && !overlayOpen() && missionID === item.id && !ownerApproval) openMonitor(item.id);
      return; }
    if (item.type === 'worktree') { contextGeneration += 1; taskID = item.id; workspaceTab = 'DIFF'; navigate(1); return; }
    if (item.type === 'execution') { contextGeneration += 1; outputGeneration += 1; subscriptionMissionID = null;
      selectedAgent = item.agentID?.toUpperCase() ?? null;
      missionID = item.missionID; workspaceTab = 'OUTPUT'; navigate(1);
      if (selectedAgent) switchRecipient('AGENT', selectedAgent); return; }
    if (item.type === 'agent') { selectedProfile = item.id; notice = `Next prompt profile: ${item.id}`; render(); return; }
    if (item.type === 'template') {
      const template = await app.promptTemplate(item.id); editor.set(template.Text); auditDraft = true; auditText = template.Text;
      mode = 'MISSION'; modeSetByDraft = true;
      closePalette(); render(); return;
    }
    if (item.type === 'command') { copyDraft = editor.value;
      editor.set(item.id + (item.id.endsWith(' ') ? '' : ' ')); closePalette(); render(); return; }
  };
  const paletteItems = () => [
    ...(options.openEditor ? [{ type: 'full-editor', id: projectID() ?? options.editorProject, label: 'F7  Mission Editor V2' },
      ...editorProjects.map(id => ({ type: 'full-editor', id, label: 'Mission Editor V2 / ' + id }))] : []),
    ...screens.map((label, id) => ({ type: 'screen', id, label: `Screen  ${label}` })),
    ...projects.map((p) => ({ type: 'project', id: p.ProjectID, label: `Project  ${p.DisplayName}  ${p.ProjectID}` })),
    ...projectMissions(status, missionStates, projectID()).map((id) => ({ type: 'mission', id, label: `Mission  ${id}` })),
    ...agents.map((a) => ({ type: 'agent', id: a.ProfileID, label: `Model / agent  ${a.ProfileID}  ${a.ModelID}` })),
    ...templates.map((t) => ({ type: 'template', id: t.TemplateID, label: `Template  ${t.Title}` })),
    ...commandRegistry.map((entry) => ({ type: 'command', id: entry.Command,
      label: `Command  ${entry.Command}  ${entry.Description}` }))
  ];
  const updatePalette = () => { paletteEntries = fuzzy(query, paletteItems()).slice(0, 100);
    paletteQuery.setContent(`Search: ${query}│`); paletteList.setItems(paletteEntries.map((entry) => shorten(entry.label, Math.max(20, (output.columns || 80) * .7 - 8))));
    paletteList.select(0); screen.render(); };
  const closePalette = () => { paletteOpen = false; palette.hide(); render(); };
  const openPalette = (filter = '') => { paletteOpen = true; query = filter; palette.show(); palette.setFront(); updatePalette(); };
  const acceptAutocomplete = (entry = autocompleteEntries[autocompleteSelection]) => {
    if (!entry) return;
    const accepted = acceptCommandSuggestion(editor.value, editor.cursor, entry);
    editor.set(accepted.value); editor.position(accepted.cursor);
    autocompleteDismissed = !entry.Arguments.length || Boolean(entry.Completion);
    autocompleteSelection = 0; render();
  };
  const promptSnapshot = () => ({
    text: editor.value, anchor: editor.selection.anchor, focus: editor.cursor, generation: contextGeneration, draft: draftKey()
  });
  const promptStillMatches = (previous) => !closed && previous.text === editor.value &&
    previous.anchor === editor.selection.anchor && previous.focus === editor.cursor &&
    previous.generation === contextGeneration && previous.draft === draftKey();
  const pasteClipboard = async () => {
    const previous = promptSnapshot();
    try { const value = await clipboard.read();
      if (!promptStillMatches(previous)) return;
      notice = insertPaste(editor, value) ? 'Pasted into prompt' : 'Clipboard is empty';
      autocompleteDismissed = true; render(); }
    catch (error) { notice = `Clipboard unavailable: ${error.message}`; render(); }
  };
  const copyClipboard = async (target = 'last') => {
    const selected = outputForAgent(outputEvents, selectedAgent ?? 'ALL');
    const value = target === 'current' ? editor.value : target === 'prompt' ? copyDraft ||
      (editor.value.startsWith('/copy') ? '' : editor.value) : target === 'output' ? selected.map((item) =>
      typeof item.Payload === 'string' ? item.Payload : JSON.stringify(item.Payload)).join('\n') :
      selected.filter((item) => item.EventType === 'FINAL_RESPONSE').at(-1)?.Payload ?? '';
    if (!value) { notice = `Nothing to copy: ${target}`; render(); return; }
    try { await clipboard.write(value); notice = `Copied ${target} to clipboard`; }
    catch (error) { notice = `Clipboard unavailable: ${error.message}`; }
    render();
  };
  const selectedText = () => focus() === 'editor' ? editor.selection.text(editor.value) :
    focus() === 'main' && readSurface.current ? readSurface.selection.text(readSurface.current.text) : '';
  const copySelection = async (cut = false) => {
    const value = selectedText();
    if (!value) return;
    const previous = cut ? promptSnapshot() : null;
    try {
      await clipboard.write(value);
      if (closed) return;
      if (cut && promptStillMatches(previous)) { editor.delete(); notice = 'Selection cut to clipboard'; }
      else notice = cut ? 'Copied. The prompt changed before cut completed.' : 'Selection copied to clipboard';
    } catch (error) { notice = `Clipboard unavailable: ${error.message}`; }
    render();
  };
  const prepareResumePreview = async (id, taskID = null) => {
    if (!app.resumePreview) { notice = 'Resume preview unavailable'; render(); return; }
    try { const preview = await app.resumePreview(id, taskID);
      copyDraft = editor.value; editor.set(preview.Prompt); resumePending = preview;
      mode = 'MISSION'; inputMode = 'MISSION'; setFocus('editor'); recoveryOpen = false;
      missionID = id; workspaceTab = 'OVERVIEW'; notice = 'Edit resume context, then Enter to confirm';
      navigate(1);
    } catch (error) { notice = error.message; render(); }
  };
  const chatInFlight = new Map();
  const waitFor = (ms) => new Promise((resolve) => {
    const handle = setTimeout(() => { pendingTimeouts.delete(handle); resolve(true); }, ms);
    pendingTimeouts.set(handle, resolve);
  });
  const reloadChat = async (project) => {
    const generation = contextGeneration;
    if (closed || project !== projectID() || !app.chatHistory) return;
    try { const history = await app.chatHistory(project);
      if (closed || generation !== contextGeneration || project !== projectID()) return;
      chat = history;
    } catch { if (generation === contextGeneration && !closed) notice = 'Controller unreachable · showing last Chat view'; }
    if (!closed && generation === contextGeneration && project === projectID()) render();
  };
  const sendChat = async ({ text = null, retryID = undefined } = {}) => {
    const project = projectID();
    const generation = contextGeneration;
    if (!project || !app.chatSend) { notice = 'Select a project before chatting'; render(); return; }
    if (text !== null) chat = [...chat, { MessageID: `local-${Date.now()}`, Role: 'user', Content: text,
      Status: 'QUEUED', Local: true }];
    chatScroll.follow(chatKey());
    chatInFlight.set(project, (chatInFlight.get(project) ?? 0) + 1);
    notice = `Chat: ${chatInFlight.get(project) > 1 ? 'QUEUED' : 'RUNNING'}`;
    if (screenIndex !== 5) navigate(5); else render();
    const meta = { Mode: mode, InputMode: inputMode, Screen: screens[screenIndex] };
    try {
      const operation = Promise.resolve().then(() => text !== null ?
        app.chatSend(text, { projectID: project, requestedProfile: selectedProfile, meta }) :
        app.chatRetry(retryID, { projectID: project, requestedProfile: selectedProfile, meta }));
      waitFor(60).then((fired) => { if (fired && generation === contextGeneration) reloadChat(project).catch(() => {}); });
      await operation; if (generation === contextGeneration && !closed) notice = 'Answer received';
    } catch (error) { if (generation === contextGeneration && !closed) notice = `Chat failed: ${shorten(error.message, 50)} · /retry`; }
    finally { chatInFlight.set(project, chatInFlight.get(project) - 1);
      if (!closed && generation === contextGeneration) await reloadChat(project); }
  };
  const toggleMode = () => { mode = routeForDraft('') === 'CHAT' ? 'MISSION' : 'CHAT';
    automaticRouting = false; modeSetByDraft = false;
    notice = `Mode: ${mode}`; navigate(mode === 'CHAT' ? 5 : 1); };
  const readLaunch = async () => {
    launchAdmission = null;
    const project = projectID();
    if (!project) throw new Error('Select a project before launching a mission.');
    if (!connected || !app.launchPreflight) throw new Error('Controller preflight unavailable. Reconnect or update the Controller.');
    const result = await app.launchPreflight(project);
    if (project === projectID()) launchAdmission = {project, value: result.Admission};
    return result;
  };
  async function readBudget(state) {
    const [snapshot, preflight] = await Promise.all([app.budgetLimits?.(state.missionID),readLaunch().catch(()=>null)]);
    if (closed || budgetDialog !== state) return;
    state.snapshot = snapshot;
    state.preflight = preflight;
    if (planningDisabled) {
      planningDisabled.result = preflight;
      planningDisabled.error = preflight ? null : 'Controller preflight unavailable.';
    }
    state.draft = snapshot?.Configured && app.saveBudgetLimits ?
      createBudgetDraft(snapshot.Defaults?.Limits,Boolean(snapshot.DeepSeek),snapshot.DefaultMissionBudgetUSD ?? null) : null;
    if (!snapshot) throw new Error('Budget settings unavailable from Controller.');
  }
  function openBudget() {
    const state = {page:'menu',index:0,busy:true,scroll:0,missionID:activeID()};
    budgetDialog = state;
    screen.mouseDown = null;
    readBudget(state).catch(error=>{state.error=error.message;}).finally(()=>{state.busy=false;if (!closed) render();});
    render();
  }
  async function saveBudget(state) {
    state.busy = true; state.error = null;
    try {
      const version = state.snapshot.Defaults?.Version ?? 0;
      const limits = state.page === 'advanced' ? state.draft.value() :
        {...state.snapshot.Defaults?.Limits,DefaultMissionBudgetUSD:state.page==='factory'?state.snapshot.FactoryMissionBudgetUSD:state.value};
      await app.saveBudgetLimits(limits,version);
      await readBudget(state);
      await refresh();
      state.page='menu';
      notice='Budget settings saved';
    } catch (error) { state.error=error.message; }
    finally { state.busy=false;if(!closed)render(); }
  }
  function budgetKey(character,key) {
    const s=budgetDialog, enter=['enter','return'].includes(key.name);
    if (s.busy) return;
    if (key.name==='escape') {
      if(s.page==='menu') budgetDialog=null;
      else {s.page='menu';s.error=null;}
    } else if (s.page==='menu') {
      if (key.name==='tab' && s.draft) s.page='advanced';
      else if (key.name==='up' || key.name==='down') s.index=(s.index+budgetActions.length+(key.name==='up'?-1:1))%budgetActions.length;
      else if (enter) {
        s.error=null;
        if (s.index===3) s.page='readiness';
        else if ((s.index===0 || s.index===4) && s.draft && (s.index!==4 || s.snapshot.FactoryMissionBudgetUSD!=null)) {
          s.page=s.index===0?'amount':'factory'; s.value=String(s.snapshot.DefaultMissionBudgetUSD ?? '');
        } else {
          s.page='info';
          s.info=s.index===1?'The Controller has no API for a temporary allowance with an expiry.':
            s.index===2?'Ledger configuration is installation-managed. This Controller exposes no ledger provisioning API.':
            'The Controller must expose configured, writable budget settings and factory values.';
        }
      }
    } else if (s.page==='amount' || s.page==='factory') {
      if (enter) {saveBudget(s);return;}
      if (s.page==='amount') {
        if(key.name==='delete') s.value='';
        else if(key.name==='backspace') s.value=s.value.slice(0,-1);
        else if(/^[0-9.]$/.test(character ?? '') && s.value.length<18) s.value+=character;
      }
    } else if (s.page==='advanced') {
      if(key.ctrl && key.name==='s') {saveBudget(s);return;}
      if(key.name==='pageup' || key.name==='pagedown') s.scroll+=key.name==='pageup'?-6:6;
      else if(s.draft.key(character,key)) s.scroll=0;
    } else if(s.page==='readiness' && ['up','down','pageup','pagedown'].includes(key.name)) {
      s.scroll=Math.max(0,s.scroll+({up:-1,down:1,pageup:-6,pagedown:6}[key.name]));
    }
    render();
  }
  function showLaunchBlock(result,error=null) {
    planningDisabled={result,error,index:0};screen.mouseDown=null;render();
  }
  async function diagnosticKey(key) {
    const s=planningDisabled;
    if (s.busy) return;
    if (key.name==='escape') {
      if (s.confirm) s.confirm=false; else planningDisabled=false;
    } else if (key.name==='up' || key.name==='down') {
      if(!s.confirm)s.index=(s.index+3+(key.name==='up'?-1:1))%3;
    } else if (['return','enter'].includes(key.name)) {
      if (s.confirm) {
        s.busy=true;
        try {
          await app.updateAiTeam({action:'stagePlanning',profileID:s.result.ProfileID,section:'supervisor'});
          s.result=await readLaunch();s.error=null;
        } catch(error) {s.error=error.message;}
        finally {s.busy=false;s.confirm=false;}
      } else if (s.index===2) planningDisabled=false;
      else if (s.index===1) {openBudget();return;}
      else if (!s.result) s.error='Controller preflight unavailable. Reconnect to configure the Supervisor.';
      else if (s.result.SupervisorEnabled || !s.result.ProfileReady) {
        planningDisabled=false;navigate(2);return;
      } else if (!app.updateAiTeam || s.result.RestartPending) s.error='Supervisor configuration unavailable or awaiting restart.';
      else if (status?.ActiveMissions?.length || status?.QueuedMissions?.length) s.error='Wait for active and queued missions before configuring planning.';
      else s.confirm=true;
    }
    if(!closed)render();
  }
  let checkingLaunch = false;
  const submit = async () => {
    if (checkingLaunch || pending) return;
    const draft = editor.value.trim();
    const route = routeForDraft(draft);
    if (inputMode === 'MISSION' && permissionOnly(draft)) {
      editor.submit();
      notice = 'Chat permission text cannot grant write access or start a mission';
      render(); return;
    }
    if (route === 'CHAT' && inputMode === 'MISSION' && !resumePending &&
      (draft && !draft.startsWith('/') || /^\/retry(?:\s+\S+)?$/.test(draft))) {
      if (draft.startsWith('/retry')) { editor.submit(); await sendChat({ retryID: draft.split(/\s+/)[1] ?? null }); return; }
      if (!projectID() || typeof app.chatSend !== 'function') {
        notice = !projectID() ? 'Chat blocked: select a project' : 'Chat blocked: Controller unavailable';
        render(); return;
      }
      mode = 'CHAT';
      await sendChat({ text: editor.submit() }); return;
    }
    if (pending) { notice = 'Previous request still running · draft kept'; render(); return; }
    if (resumePending && editor.value.trim()) { resumeConfirm = true; render(); return; }
    if (editor.value.startsWith('/resume')) {
      const parts = editor.value.trim().split(/\s+/);
      await prepareResumePreview(parts[1] ?? activeID(), parts[2] ?? null); return;
    }
    if (editor.value.startsWith('/message ')) {
      try { const target = selectOutputAgent(availableOutputAgents(), editor.value.slice(9).trim());
        if (target === 'ALL') throw new Error('Select one agent for a direct message');
        editor.set(''); switchRecipient('AGENT', target); notice = `Message to ${target}`; }
      catch (error) { notice = error.message; render(); }
      return;
    }
    if (editor.value.startsWith('/broadcast ')) {
      try { const targets = [...new Set(editor.value.slice(11).split(',').map((item) =>
        selectOutputAgent(availableOutputAgents(), item.trim())))];
        if (targets.length < 2 || targets.includes('ALL')) throw new Error('Broadcast requires at least two agents');
        editor.set(''); switchRecipient('BROADCAST', targets); notice = `Broadcast to ${targets.join(', ')}`; }
      catch (error) { notice = error.message; render(); }
      return;
    }
    if (editor.value.trim() === '/paste') { editor.set(''); await pasteClipboard(); return; }
    if (/^\/copy(?:\s+(?:output|last|prompt))?$/.test(editor.value.trim())) {
      const target = editor.value.trim().split(/\s+/)[1] ?? 'last'; editor.set(''); await copyClipboard(target); return;
    }
    if (inputMode === 'BROADCAST' && editor.value.trim() && !editor.value.startsWith('/')) {
      broadcastPending = true; render(); return;
    }
    if (inputMode === 'AGENT' && editor.value.trim() && !editor.value.startsWith('/')) {
      const text = editor.value;
      if (!missionID || !agentRecipient || !app.agentMessage) { notice = 'Select a mission and agent first'; render(); return; }
      try { const result = await app.agentMessage(missionID, agentRecipient, text);
        editor.submit(); notice = `Message ${result.DeliveryStatus === 'QUEUED' ? 'WAITING_FOR_AGENT' : result.DeliveryStatus}: ${agentRecipient}${
          mission?.Tasks?.some((task) => task.Status === 'SUCCESS' && task.Attempts?.some((attempt) =>
            attempt.AgentID?.toUpperCase() === agentRecipient)) ? ' · use /agent followup to continue' : ''}`;
        await refresh(); }
      catch (error) { notice = error.message; render(); }
      return;
    }
    const text = editor.value;
    if (!text.trim()) return;
    const launching = route === 'MISSION' && !text.startsWith('/') || /^\/(?:atomic\b|history\s+reuse\b)/u.test(text);
    if (launching) {
      const project = projectID(), generation = contextGeneration;
      drafts.set(draftKey(),{value:text,cursor:editor.cursor});
      checkingLaunch=true;
      try {
        const result=await readLaunch();
        if (closed || generation!==contextGeneration || project!==projectID() || text!==editor.value) return;
        if (!result?.Allowed || result.Admission!=='APPROVED' || !result.SupervisorEnabled || !result.ProfileReady) {
          showLaunchBlock(result);return;
        }
      } catch (error) { if (!closed && generation===contextGeneration) showLaunchBlock(null,error.message);return; }
      finally {checkingLaunch=false;}
    } else editor.submit();
    const atomicCommand = /^\/atomic(?:\s|$)/u.test(text);
    const isCommand = atomicCommand || text.startsWith('/') && !text.includes('\n');
    if (text.trim() === '/quit' || text.trim() === '/exit') {
      openExit();
      return;
    }
    if (text.trim() === '/mode') { toggleMode(); return; }
    if (text.trim() === '/mode auto') {
      automaticRouting = true; mode = 'CHAT'; modeSetByDraft = false; notice = 'Mode: automatic routing'; render(); return;
    }
    if (text.trim() === '/mode chat' || text.trim() === '/mode mission') {
      automaticRouting = false;
      mode = text.trim().endsWith('chat') ? 'CHAT' : 'MISSION'; modeSetByDraft = false; notice = `Mode: ${mode}`;
      navigate(mode === 'CHAT' ? 5 : 1); return;
    }
    if (text.startsWith('/node ')) { taskID = text.trim().split(/\s+/)[1]; workspaceTab = 'TASK TREE'; navigate(1); return; }
    if (text === '/agents') { modelReputationLines=null; aiFilter = 'All'; navigate(2); return; }
    if (text.trim() === '/status') { navigate(4); return; }
    if (text === '/agent list') { agentSelectorOpen = true; navigate(1); return; }
    if (text.startsWith('/agent followup')) {
      const agentID = text.slice('/agent followup'.length).trim() || selectedAgent;
      try { const result = await app.agentFollowUp(missionID, agentID);
        notice = `Follow-up scheduled: ${result.TaskID}`; workspaceTab = 'OUTPUT'; await refresh(); }
      catch (error) { notice = error.message; render(); }
      return;
    }
    if (text.startsWith('/agent ')) {
      const agents = availableOutputAgents();
      const action = text.slice(7).trim();
      try {
        selectedAgent = action === 'next' ? cycleOutputAgent(agents, selectedAgent, 1) :
          action === 'prev' ? cycleOutputAgent(agents, selectedAgent, -1) :
            selectOutputAgent(agents, action);
        workspaceTab = 'OUTPUT'; navigate(1);
      } catch (error) { notice = error.message; render(); }
      return;
    }
    const submissionContext = contextGeneration;
    const project = projectID();
    const missionRequest = !isCommand && route === 'MISSION';
    if (missionRequest && (!project || typeof app.submit !== 'function')) {
      editor.set(text);
      notice = !project ? 'Mission blocked: select a project' : 'Mission blocked: Controller unavailable';
      render(); return;
    }
    pending = true;
    planning = missionRequest;
    if (missionRequest) {
      wishPreflightResult = null;
      clearWishPreflight(app);
      mode = 'MISSION';
      notice = 'Mission: Planning';
      navigate(1);
    } else { notice = 'Submitting…'; render(); }
    try {
      const validAudit = auditDraft && isAuditDraft(text, auditText);
      const submitOptions = { atomic: false,
        councilMissionID: status?.ActiveMissions?.includes(missionID) ? missionID : null,
        templateID: validAudit ? 'EN_PROJECT_AUDIT' : null, requestedProfile: selectedProfile };
      const result = isCommand ? await missionConsoleCommand(app, text, submitOptions) :
        await app.submit(text, { ...submitOptions, projectID: project });
      if (closed || submissionContext !== contextGeneration) return;
      if (launching) {
        if (!result?.MissionID || (result.ProjectID && result.ProjectID !== project)) throw new Error('Controller acceptance unconfirmed. Draft preserved.');
        if (editor.value === text) {editor.submit();drafts.delete(draftKey());}
      }
      auditDraft = false;
      auditText = null;
      modeSetByDraft = false;
      if (result?.PromptDraft) { editor.set(result.PromptDraft); auditDraft = true; auditText = result.PromptDraft; mode = 'MISSION'; modeSetByDraft = true; }
      if (result?.Preflight) { wishPreflightResult = result.Preflight; navigate(1); }
      if (typeof result?.WishDraft === 'string') {
        editor.set(result.WishDraft); mode = 'MISSION'; modeSetByDraft = true; setFocus('editor');
      }
      if (result?.MissionID) {
        missionID = result.MissionID; taskID = null;
        if (missionRequest) {
          workspaceViews.set(missionID, 'RESULT');
          if (app.observeMission && !overlayOpen()) openMonitor(missionID);
        }
        navigate(1);
      }
      if (result?.CouncilID) { councilID = result.CouncilID; navigate(3); }
      if (text.startsWith('/tree ')) { missionID = text.trim().split(/\s+/)[1]; workspaceTab = 'TASK TREE'; navigate(1); }
      if (text.startsWith('/council result ')) { councilID = text.trim().split(/\s+/)[2]; navigate(3); }
      if (text === '/projects') navigate(1);
      if (text === '/missions' || text === '/worktrees') navigate(1);
      if (result?.ModelReputationLines) { modelReputationLines=result.ModelReputationLines; navigate(2); aiDetail='worker'; aiDetailScroll=0; }
      else if (text === '/models' || text === '/ai-team') { modelReputationLines=null; aiFilter = text === '/models' ? 'Unrated' : 'All'; navigate(2); }
      if (text === '/logs') { workspaceTab = 'LOGS'; navigate(1); }
      notice = result?.MissionID ? `Mission created: ${result.MissionID}` : result?.Preflight ?
        `Preflight: ${result.Preflight.Suggestions.length} proposal(s) · review/edit draft, then submit` : 'Command completed';
    } catch (error) {
      if (submissionContext !== contextGeneration || closed) return;
      if (missionRequest && !editor.value) editor.set(text);
      if (isSupervisorPlanningDisabled(error.message)) {
        planningDialog.setScroll(0);
        screen.mouseDown = null;
        planningDisabled = {index:0,result:null,error:error.message};
        notice = 'Supervisor planning is disabled';
      } else notice = `${missionRequest ? 'Mission blocked' : 'Command failed'}: ${sanitize(error.message)}`;
    } finally { pending = false; planning = false; await refresh(); render(); }
  };
  let timer; let animation; let resolveDone; let rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const fail = (error) => { if (!closed) { rejectDone(error); finish(); } };
  const finish = () => {
    if (closed) return;
    monitor?.abort();
    screen.program.off('focus', windowFocus);
    screen.program.off('blur', windowBlur);
    closed = true; contextGeneration += 1; outputGeneration += 1; subscriptionMissionID = null;
    queuedRefreshes.clear();
    clearInterval(timer); clearInterval(animation); clearTimeout(outputRenderTimer);
    for (const [handle, resolve] of pendingTimeouts) { clearTimeout(handle); resolve(false); }
    pendingTimeouts.clear();
    output.removeListener('resize', render);
    diagnostics.close();
    try { Promise.resolve(app.close?.()).catch(() => {}); } catch (error) { if (!closed) throw error; }
    output.write('\x1b[?2004l');
    stopSelecting();
    screen.program.removeListener('mouse', selectionMouse);
    screen.program.removeListener('blur', stopSelecting);
    screen.destroy(); stream?.close();
    for (const listener of input.listeners('data')) if (!oldDataListeners.has(listener)) input.removeListener('data', listener);
    resolveDone();
  };
  function openExit() {
    exitOpen = true; quitRequested = false; exitSelection = 0; exitStatus = null; exitError = ''; render();
  }
  async function activateExit() {
    if (exitBusy) return;
    if (!quitRequested && exitSelection === 0) { finish(); return; }
    if ((!quitRequested && exitSelection === 2) || (quitRequested && exitSelection === 0)) {
      exitOpen = false; quitRequested = false; render(); return;
    }
    exitBusy = true;
    try {
      if (!app.shutdown || !connected) throw new Error('Controller недоступен для остановки.');
      const current = await app.status();
      if (!Array.isArray(current?.ActiveMissions) || !Array.isArray(current?.QueuedMissions))
        throw new Error('Controller не подтвердил состояние миссий.');
      const work = state => JSON.stringify([state.ActiveMissions, state.QueuedMissions]);
      if (quitRequested && work(current) === work(exitStatus)) await gracefulShutdown();
      else {
        exitError = quitRequested ? 'Список миссий изменился. Проверьте состояние ещё раз.' : '';
        exitStatus = current; quitRequested = true; exitSelection = 0;
      }
    } catch (error) { exitError = error.message; }
    finally { exitBusy = false; if (!closed) render(); }
  }
  const gracefulShutdown = async () => {
    try { notice = 'Graceful shutdown…'; render(); await app.shutdown();
      for (let attempt = 0; attempt < 100 && !closed; attempt++) {
        if (!await waitFor(200)) return;
        try { await app.health(); } catch { finish(); return; }
      }
      if (closed) return;
      notice = 'Controller shutdown not confirmed'; exitOpen = false; render();
    } catch (error) { notice = `Shutdown failed: ${error.message}`; exitOpen = false; render(); }
  };
  const selectionClicks = new WeakSet();
  let gesture = null;
  let lastClick = null;
  let selectionTimer = null;
  const stopSelecting = () => {
    gesture = null;
    clearInterval(selectionTimer);
    selectionTimer = null;
  };
  const selectAt = (capture, anchor, end) => {
    if (capture.surface === promptSurface) editor.select(anchor, end);
    else capture.surface.selection.set(anchor, end);
  };
  const extendSelection = (mouse, scroll = false) => {
    if (!gesture) return;
    const { target, origin, unit, surface } = gesture;
    const viewport = surfaceViewport(target);
    if (!viewport || surface.current?.id !== gesture.id || overlayOpen()) { stopSelecting(); return; }
    if (scroll && (mouse.y < viewport.top || mouse.y >= viewport.bottom)) {
      const delta = mouse.y < viewport.top ? -1 : 1;
      if (target === main && screenIndex === 5) setMainTop(chatScroll.scrollBy(chatKey(), delta, mainMaxScroll(), chat));
      else {
        target.scroll(delta);
        if (target === main) scrollOffsets.set(scrollKey(), target.getScroll());
      }
    }
    const offset = surface.offset(surfaceViewport(target), mouse, true);
    selectAt(gesture, ...extendRange(origin, unitRange(surface.current.text, offset, unit)));
    render();
  };
  const selectionMouse = (mouse) => {
    if (mouse.shift || !windowFocused || fullEditor) return;
    if (monitor) return;
    const raw = mouse.type === 'sgr' ? mouse.raw[0] : 0;
    const motion = Boolean(mouse.type === 'sgr' && (raw & 32) && !(raw & 64));
    if (motion) mouse.action = 'mousemove';
    if (suppressPasteKeys) return;
    diagnostics.mouse?.(mouse, gesture?.target === editorBox ? 'editor' : gesture ? 'main' : null);
    if (gesture && motion && (raw & 3) === 3) {
      selectionClicks.add(mouse);
      screen.mouseDown = null;
      stopSelecting();
      return;
    }
    if (mouse.action === 'mousemove' && gesture) {
      if (!gesture.moved && (gesture.mouse.x !== mouse.x || gesture.mouse.y !== mouse.y)) {
        gesture.moved = true;
        gesture.origin = [gesture.point, gesture.point];
        gesture.unit = 'point';
      }
      gesture.mouse = mouse;
      extendSelection(mouse);
      return;
    }
    if (mouse.action === 'mouseup' && gesture && (mouse.button === 'left' || mouse.button === 'unknown')) {
      selectionClicks.add(mouse);
      screen.mouseDown = null;
      if (gesture.moved || gesture.mouse.x !== mouse.x || gesture.mouse.y !== mouse.y) {
        lastClick = null;
        extendSelection(mouse);
      }
      stopSelecting();
      return;
    }
    if (mouse.action !== 'mousedown' || mouse.button !== 'left' || overlayOpen()) return;
    stopSelecting();
    const popup = autocomplete.visible ? autocomplete.lpos : null;
    if (popup && mouse.x >= popup.xi && mouse.x < popup.xl && mouse.y >= popup.yi && mouse.y < popup.yl) return;
    const over = [[editorBox, promptSurface, 'editor'], [main, readSurface, 'main']]
      .find(([widget, surface]) => {
        const view = surfaceViewport(widget);
        return view && surface.offset(view, mouse) !== null;
      });
    if (!over) { lastClick = null; return; }
    const [target, surface, panel] = over;
    const id = surface.current.id;
    const point = surface.offset(surfaceViewport(target), mouse);
    const time = Date.now();
    const count = lastClick?.id === id && lastClick.x === mouse.x && lastClick.y === mouse.y &&
      time - lastClick.time < 450 ? lastClick.count % 3 + 1 : 1;
    lastClick = { id, x: mouse.x, y: mouse.y, count, time };
    const unit = ['point', 'word', 'line'][count - 1];
    const origin = unitRange(surface.current.text, point, unit);
    gesture = { target, surface, id, point, origin, unit, moved: false, mouse };
    selectAt(gesture, ...origin);
    setFocus(panel, true);
    render();
    selectionTimer = setInterval(() => {
      if (!gesture?.moved) return;
      const view = surfaceViewport(gesture.target);
      if (view && (gesture.mouse.y < view.top || gesture.mouse.y >= view.bottom)) extendSelection(gesture.mouse, true);
    }, 90);
    selectionTimer.unref();
  };
  frameMouseReports(screen.program);
  screen.program.prependListener('mouse', selectionMouse);
  screen.program.on('blur', stopSelecting);
  screen.on('element click', (_widget, mouse) => {
    if (monitor) return;
    if (overlayOpen() || selectionClicks.has(mouse))
      focusManager.sync(helpCategory === null ? underlyingOverlay() : 'help');
  });
  const clickAllowed = (mouse, modal = null) => !mouse?.shift && !selectionClicks.has(mouse) && helpCategory === null &&
    (modal ? underlyingOverlay() === modal : !overlayOpen());
  exitDialog.on('click', (mouse) => { if (!clickAllowed(mouse, 'exit')) return;
    const index = mouse.y - exitDialog.atop - 1;
    if (!exitBusy && index >= 0 && index < (quitRequested ? 2 : 3)) { exitSelection = index; render(); }
  });
  recoveryList.on('click', (mouse) => { if (!clickAllowed(mouse, 'recovery')) return;
    const index = mouse.y - recoveryList.atop - 1 + recoveryList.getScroll();
    if (recoveryItems[index]) prepareResumePreview(recoveryItems[index].MissionID).catch(() => {});
  });
  aiTeamNav.on('click', (mouse) => {
    if (clickAllowed(mouse)) { selectSidebar(-1); setFocus('sidebar'); navigate(2); }
  });
  const sidebarClick = (mouse) => { if (!clickAllowed(mouse)) return; setFocus('sidebar');
    selectSidebar(Math.min(sidebarRows.length - 1, Math.max(0, mouse.y - sidebar.atop - 1 + sidebar.getScroll())));
    const item = sidebarRows[sidebarSelection];
    if (['project', 'mission', 'execution', 'worktree'].includes(item?.type))
      choose(item).catch((error) => { notice = error.message; render(); });
    else render(); };
  sidebar.on('click', sidebarClick);
  sidebar.on('element click', (element, mouse) => { if (element !== sidebar) sidebarClick(mouse); });
  agentPicker.on('click', (mouse) => { if (!clickAllowed(mouse, 'picker')) return;
    const index = mouse.y - agentPicker.atop - 1 + agentPicker.getScroll();
    const picked = availableOutputAgents()[index];
    if (picked) { selectedAgent = picked.ID; workspaceTab = 'OUTPUT'; agentSelectorOpen = false;
      switchRecipient('AGENT', picked.ID); } });
  input.prependListener('data', (chunk) => {
    if (monitor || !windowFocused || fullEditor) return;
    const result = bracketedPaste.feed(chunk);
    if (!result.consumed) {
      const sequence=Buffer.from(chunk).toString('latin1');
      if ((NEWLINE_SEQUENCES.has(sequence) || SUBMIT_SEQUENCES.has(sequence)) &&
          (!overlayOpen() || underlyingOverlay()==='autocomplete') && focus()==='editor' && !ownerApproval) {
        suppressPasteKeys = true;
        if (SUBMIT_SEQUENCES.has(sequence)) submit().catch(error=>{notice=error.message;render();});
        else {editor.insert('\n');render();}
        process.nextTick(() => { suppressPasteKeys = false; });
      }
      return;
    }
    suppressPasteKeys = true;
    if (result.paste !== undefined) {
      if (!overlayOpen()) { setFocus('editor'); insertPaste(editor, result.paste); options.onPaste?.(result.paste);
        autocompleteDismissed = true; notice = 'Pasted into prompt'; }
      render(); process.nextTick(() => { suppressPasteKeys = false; });
    }
  });
  for (const wheel of ['wheelup', 'wheeldown']) main.on(wheel, () => {
    if (screenIndex === 5) chatScroll.sync(chatKey(), main.childBase, mainMaxScroll(), chat);
    else scrollOffsets.set(scrollKey(), main.getScroll());
    render(); });
  main.on('click', (mouse) => { if (!clickAllowed(mouse)) return; setFocus('main'); const row = mouse.y - main.atop - 1 + main.getScroll();
    const offset = screenIndex === 3 ? 3 : screenIndex === 1 || screenIndex === 2 ? 2 : 0;
    if (row >= offset && row - offset < listRows.length) { selection = row - offset;
      choose(listRows[selection]).catch((error) => { notice = error.message; render(); }); }
    else render(); });
  const aiClick = (section, panel) => panel.on('click', (mouse) => {
    if (!clickAllowed(mouse)) return;
    setFocus(section); aiFocus = section;
    if (!connected) { notice = 'Reconnecting to Controller…'; refresh().catch(() => {}); return; }
    if (aiDetail && aiDetail !== section) aiDetail = null;
    if (!aiDetail) {
      const line = mouse.y - panel.atop - 1 - Number(section === 'worker' && panel.height >= 5);
      const selected = aiVisible[section][line];
      if (selected !== undefined) selectAi(section, selected);
    }
    render();
  });
  aiClick('supervisor', aiSupervisorBox); aiClick('worker', aiWorkerBox);
  paletteList.on('click', (mouse) => { if (!clickAllowed(mouse, 'palette')) return;
    const index = mouse.y - paletteList.atop + paletteList.getScroll();
    if (paletteEntries[index]) choose(paletteEntries[index]).catch((error) => { notice = error.message; render(); }); });
  autocomplete.on('click', (mouse) => {
    if (!clickAllowed(mouse, 'autocomplete')) return;
    const index = mouse.y - autocomplete.atop - 1 + autocomplete.getScroll();
    if (autocompleteEntries[index]) { autocompleteSelection = index; acceptAutocomplete(autocompleteEntries[index]); }
  });
  editorBox.on('click', (mouse) => {
    if (clickAllowed(mouse)) { setFocus('editor'); render(); }
  });
  function openMonitor(id) {
    const project = projectID();
    if (closed || monitor || ownerApproval) return;
    if (!id || !project || !app.observeMission) {
      notice = id && project ? 'Monitor requires a Controller connection.' : 'No mission selected. Choose a mission in the project history.';
      render(); return;
    }
    const session = new AbortController();
    let nextKey = null;
    monitor = session;
    const binding = { MissionID: id, ProjectID: project, Source: 'controller' };
    const scope = JSON.stringify([project,id]);
    if (!monitorPositions.has(scope)) monitorPositions.set(scope,{});
    conferenceView({ host: screen, position: monitorPositions.get(scope), onNavigate:(ch,key)=>{nextKey=[ch,key];}, app, config: options.config, binding, options: { pace: 'normal' },
      signal: session.signal, exitSignal: session.signal, cancelRead: () => session.abort(), complete() {},
      observe: (frame, connection) => app.observeMission({ missionID: id, projectID: project, signal: session.signal, frame, connection })
    }).catch(error => { if (!session.signal.aborted) notice = error.message; }).finally(() => {
      monitor = null;
      if (!closed) {
        render();
        if (nextKey) screen.emit('keypress',...nextKey);
        refresh().catch(() => {});
      }
    });
  }
  screen.on('keypress', (character, key = {}) => {
    if (!windowFocused || monitor || fullEditor || key.name==='return' && key.sequence==='\r') return;
    if (key.name === 'f7' && options.openEditor && !overlayOpen() && !ownerApproval && !suppressPasteKeys) {
      void openFullEditor();
      return;
    }
    if (key.name === 'f5' && !overlayOpen() && !ownerApproval) {
      openMonitor(activeID());
      return;
    }
    const sequence = ++keySequence;
    const rawEventSequence = diagnostics.currentSequence?.();
    const diagnosticBefore = { sidebarSelection, aiSelection: { ...aiSelection },
      agentTreeSelection, cursor: editor.cursor, selection };
    if (process.env.JINKA_TUI_DEBUG === '1') setImmediate(() => diagnostics.event(rawEventSequence,
      character, key,
      diagnosticBefore, { sidebarSelection, aiSelection: { ...aiSelection },
        agentTreeSelection, cursor: editor.cursor, selection }));
    if (options.onKeyDiagnostic) setImmediate(() => options.onKeyDiagnostic({ sequence,
      name: key.name ?? null, character: character ? '[printable]' : null,
      ctrl: Boolean(key.ctrl), shift: Boolean(key.shift), meta: Boolean(key.meta),
      logicalFocus: focusManager.active(),
      actualFocus: screen.focused === sidebar ? 'sidebar' : screen.focused === main ? 'main' :
        screen.focused === editorBox ? 'editor' : screen.focused === aiSupervisorBox ? 'supervisor' :
          screen.focused === aiWorkerBox ? 'worker' : 'overlay',
      handlersProcessing: 1, cursor: editor.cursor, sidebarSelection,
      aiSelection: { ...aiSelection }, agentTreeSelection }));
    if (suppressPasteKeys) return;
    if (ownerApproval) {
      if (key.name === 'escape') { finish(); return; }
      if (approval.key(key)) return;
    }
    if (key.ctrl && key.name === 'q') { finish(); return; }
    const helpAction = helpKeyAction(key.name);
    if (helpAction === 'toggleHelp' || helpCategory !== null) {
      if (helpAction === 'toggleHelp' && helpCategory === null) {
        helpCategory = helpCategories.indexOf(keyboardContextCategory(keyboardContext()));
        helpScroll = 0;
        screen.mouseDown = null;
      } else if (helpAction === 'toggleHelp' || helpAction === 'closeHelp') {
        helpCategory = null;
      } else if (helpAction === 'previousCategory' || helpAction === 'nextCategory') {
        const direction = helpAction === 'previousCategory' ? -1 : 1;
        helpCategory = (helpCategory + direction + helpCategories.length) % helpCategories.length;
        helpScroll = 0;
      } else if (helpAction) {
        const page = Math.max(1, helpBox.height - 2);
        const offsets = { scrollUp: -1, scrollDown: 1, pageUp: -page, pageDown: page };
        helpScroll = helpAction === 'first' ? 0 : helpAction === 'last' ? helpBox.getScrollHeight() :
          Math.max(0, helpBox.getScroll() + offsets[helpAction]);
      } else return;
      render(); return;
    }
    if (key.name === 'f4' && (!overlayOpen() || budgetDialog || planningDisabled || underlyingOverlay() === 'autocomplete')) {
      if (budgetDialog?.busy) return;
      if (budgetDialog) {budgetDialog=null;render();} else openBudget();
      return;
    }
    if (budgetDialog) {budgetKey(character,key);return;}
    if (planningDisabled) {diagnosticKey(key).catch(error=>{notice=error.message;render();});return;}
    if (!overlayOpen() && key.ctrl && key.name === 'v') { setFocus('editor'); pasteClipboard().catch(() => {}); return; }
    if (!overlayOpen() && key.ctrl && key.name === 'c' && selectedText()) {
      copySelection().catch(() => {}); return;
    }
    if (!overlayOpen() && focus() === 'editor' && key.ctrl && key.name === 'x') {
      copySelection(true).catch(() => {}); return;
    }
    if (!overlayOpen() && focus() === 'editor' && key.ctrl && key.name === 'a') {
      editor.select(0, editor.value.length); render(); return;
    }
    if (!overlayOpen() && key.ctrl && key.name === 'y') { copyClipboard('current').catch(() => {}); return; }
    if (resumeConfirm) {
      if (key.name === 'escape') { resumeConfirm = false; render(); return; }
      if (key.name === 'enter' || key.name === 'return') {
        const pendingResume = resumePending; const text = editor.value; resumeConfirm = false;
        app.resume(pendingResume.MissionID, pendingResume.TaskID, text).then(() => {
          editor.submit(); resumePending = null; notice = `Resuming ${pendingResume.MissionID}`; render();
        }, (error) => { notice = error.message; render(); }); return;
      }
      return;
    }
    if (recoveryOpen) {
      if (key.name === 'escape') recoveryOpen = false;
      else if (key.name === 'up') recoverySelection = Math.max(0, recoverySelection - 1);
      else if (key.name === 'down' || key.name === 'space') recoverySelection = Math.min(recoveryItems.length - 1, recoverySelection + 1);
      else if (key.name === 'd') { missionID = recoveryItems[recoverySelection]?.MissionID;
        recoveryOpen = false; navigate(1); return; }
      else if (key.name === 'enter' || key.name === 'return') {
        prepareResumePreview(recoveryItems[recoverySelection]?.MissionID).catch(() => {}); return;
      }
      render(); return;
    }
    if (exitOpen) {
      if (exitBusy) return;
      const choices = quitRequested ? 2 : 3;
      if (key.name === 'escape') { exitOpen = false; quitRequested = false; render(); return; }
      if (key.name === 'up') exitSelection = (exitSelection + choices - 1) % choices;
      else if (key.name === 'down') exitSelection = (exitSelection + 1) % choices;
      else if (key.name === 'enter' || key.name === 'return') {
        void activateExit(); return;
      }
      render(); return;
    }
    if (key.ctrl && key.name === 'p') {
      if (paletteOpen) closePalette(); else openPalette(); return; }
    if (key.name === 'f3') { navigate(2); return; }
    if (screenIndex === 2 && !connected && key.name === 'r' && focus() !== 'editor') {
      notice = 'Reconnecting to Controller…'; refresh().catch(() => {}); return; }
    if (key.name === 'f2') { toggleMode(); return; }
    if (broadcastPending) {
      if (key.name === 'escape') { broadcastPending = false; render(); return; }
      if (key.name === 'enter' || key.name === 'return') {
        const text = editor.value;
        Promise.allSettled(broadcastRecipients.filter((id) => !broadcastSent.has(id)).map(async (id) => {
          await app.agentMessage(missionID, id, text); broadcastSent.add(id);
        })).then((results) => {
          const failed = results.filter((result) => result.status === 'rejected');
          if (!failed.length) { editor.submit(); broadcastSent.clear(); broadcastPending = false;
            notice = `Broadcast queued to ${broadcastRecipients.length} agents`; }
          else notice = `Broadcast partial: ${failed[0].reason.message}`;
          render();
        }); return;
      }
      return;
    }
    if (agentSelectorOpen) {
      const available = availableOutputAgents();
      if (key.name === 'escape') agentSelectorOpen = false;
      else if (key.name === 'up') agentPickerSelection = Math.max(0, agentPickerSelection - 1);
      else if (key.name === 'down') agentPickerSelection = Math.min(available.length - 1, agentPickerSelection + 1);
      else if (key.name === 'enter' || key.name === 'return') {
        selectedAgent = available[agentPickerSelection]?.ID ?? selectedAgent; workspaceTab = 'OUTPUT'; agentSelectorOpen = false;
        if (selectedAgent && selectedAgent !== 'ALL') switchRecipient('AGENT', selectedAgent);
      }
      render(); return;
    }
    if (paletteOpen) {
      if (key.name === 'escape') { closePalette(); return; }
      if (key.name === 'backspace') query = query.slice(0, -1);
      else if (key.name === 'up') { paletteList.up(1); screen.render(); return; }
      else if (key.name === 'down') { paletteList.down(1); screen.render(); return; }
      else if (key.name === 'enter' || key.name === 'return') { choose(paletteEntries[paletteList.selected]).catch((error) => { notice = error.message; render(); }); return; }
      else if (character && !key.ctrl && !key.meta) query += character;
      updatePalette(); return;
    }
    if (key.ctrl && key.name === 'c') { openExit(); return; }
    if (autocompleteEntries.length && focus() === 'editor' && !key.shift && !key.ctrl) {
      if (key.name === 'escape') { autocompleteDismissed = true; render(); return; }
      if (key.name === 'up' || key.name === 'down') {
        autocompleteSelection = (autocompleteSelection + (key.name === 'up' ? autocompleteEntries.length - 1 : 1)) % autocompleteEntries.length;
        render(); return;
      }
      if (key.name === 'right' && editor.cursor===editor.value.length) { acceptAutocomplete(); return; }
    }
    if (key.name === 'escape') { if (resumePending) { resumePending = null; editor.set(copyDraft);
      notice = 'Resume cancelled'; render(); return; }
      if (screenIndex === 2 && aiDetail) { aiDetail = null; modelReputationLines=null; render(); return; }
      if (focus()==='editor') {setFocus('main');render();return;}
      if (screenIndex === 2) { navigate(aiPreviousScreen); return; } render(); return; }
    if (onboarding && ['1', '2', '3'].includes(character)) {
      if (character === '3') { onboarding = null; render(); return; }
      const choice = character === '1' ? 'register-and-analyze' : 'register-only';
      const current = onboarding; onboarding = null;
      completeProjectOnboarding(app, current, options.config, choice).then((result) => {
        if (result.PromptDraft) { editor.set(result.PromptDraft); auditDraft = true; auditText = result.PromptDraft; mode = 'MISSION'; modeSetByDraft = true; }
        notice = `Registered: ${result.ProjectID}`; refresh().catch(() => {});
      }, (error) => { notice = error.message; render(); }); return;
    }
    if (screenIndex === 2 && ['supervisor', 'worker'].includes(focus())) {
      if (!connected) { if (key.name === 'r') { notice = 'Reconnecting to Controller…'; refresh().catch(() => {}); }
        else notice = 'Controller disconnected. Press R to reconnect.';
        render(); return; }
      if (key.name === 'tab') {
        aiDetail = null;
        if (key.shift) { if (aiFocus === 'worker') { aiFocus = 'supervisor'; setFocus('supervisor'); }
          else setFocus('sidebar'); }
        else if (aiFocus === 'supervisor') { aiFocus = 'worker'; setFocus('worker'); }
        else setFocus('editor');
        render(); return;
      }
      if (!aiDetail && (key.name === 'left' || key.name === 'right')) {
        const previous = aiSelectedIDs.worker;
        aiBookmarks.set(aiFilter, previous);
        aiFilter = aiFilters[(aiFilters.indexOf(aiFilter) + (key.name === 'left' ? aiFilters.length - 1 : 1)) % aiFilters.length];
        const rows = aiRows('worker');
        selectAi('worker', rows.findIndex((profile) => profile.ProfileID === (aiBookmarks.get(aiFilter) ?? previous)));
        aiFocus = 'worker'; setFocus('worker'); render(); return;
      }
      if (aiDetail && ['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(key.name)) {
        const panel = aiDetail === 'worker' ? aiWorkerBox : aiSupervisorBox;
        const changed = { up: -1, down: 1, pageup: -panel.height + 2, pagedown: panel.height - 2 };
        aiDetailScroll = key.name === 'home' ? 0 : key.name === 'end' ? panel.getScrollHeight() :
          panel.getScroll() + changed[key.name];
        render(); return;
      }
      if (['pageup', 'pagedown', 'home', 'end'].includes(key.name)) {
        const page = Math.max(1, aiVisible[aiFocus].length - 1);
        selectAi(aiFocus, key.name === 'home' ? 0 : key.name === 'end' ? aiRows(aiFocus).length - 1 :
          aiSelection[aiFocus] + (key.name === 'pageup' ? -page : page));
        render(); return;
      }
      if (key.name === 'up' || key.name === 'down') {
        if (key.ctrl && aiSelected() && !aiSelected().ConnectionCatalogOnly && app.updateAiTeam) {
          app.updateAiTeam({ action: key.name === 'up' ? 'moveUp' : 'moveDown', profileID: aiSelected().ProfileID,
            section: aiFocus }).then((value) => { aiTeam = value; render(); },
          (error) => { notice = error.message; render(); }); return;
        }
        selectAi(aiFocus, aiSelection[aiFocus] + (key.name === 'up' ? -1 : 1)); render(); return;
      }
      const actions = { space: 'toggleEnabled', p: 'setPrimary', c: 'toggleCouncil', w: 'toggleWorker' };
      const action = actions[key.name];
      if (action && aiSelected() && !aiSelected().ConnectionCatalogOnly && app.updateAiTeam) {
        app.updateAiTeam({ action, profileID: aiSelected().ProfileID, section: aiFocus }).then((value) => {
          aiTeam = value; render(); }, (error) => { notice = error.message; render(); }); return;
      }
      if (key.name === 's' && aiSelected()?.RoleEligibility?.some((role) => ['WORKER', 'SUPERVISOR'].includes(role))) {
        selectedProfile = aiSelected().ProfileID;
        notice = `Next chat profile: ${selectedProfile}`; render(); return;
      }
      if (key.name === 'enter' && aiSelected()) {
        aiDetail = aiDetail ? null : aiFocus;
        aiDetailScroll = 0; render(); return;
      }
      return;
    }
    if (key.name === 'tab') { const order = screenIndex === 2 ?
      ['editor', 'sidebar', 'supervisor', 'worker'] : ['editor', 'sidebar', 'main'];
      const next = order[(order.indexOf(focus()) + (key.shift ? order.length - 1 : 1)) % order.length];
      setFocus(next); if (next === 'supervisor' || next === 'worker') aiFocus = next;
      render(); return; }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      const page = (key.name === 'pageup' ? -1 : 1) * Math.max(3, main.height - 4);
      if (focus() === 'main' && screenIndex === 5) chatScroll.scrollBy(chatKey(), page, mainMaxScroll(), chat);
      else if (focus() === 'main') { main.scroll(page);
        scrollOffsets.set(scrollKey(), main.getScroll()); }
      else if (focus() === 'editor') editor.page(key.name === 'pageup' ? -1 : 1,
        Math.max(1, promptLayout(output.rows || 24, output.columns || 80, true).editorRows - 1),
        textColumns(editorBox), key.shift);
      render(); return; }
    if (focus() === 'sidebar') {
      if (key.name === 'up') selectSidebar(sidebarSelection - 1);
      else if (key.name === 'down') selectSidebar(sidebarSelection + 1);
      else if (key.name === 'right') { if (sidebarSelection === -1) { navigate(2); return; }
        leftCollapsed.delete(sidebarRows[sidebarSelection]?.id); }
      else if (key.name === 'left') leftCollapsed.add(sidebarRows[sidebarSelection]?.id);
      else if (key.name === 'enter' || key.name === 'return') {
        if (sidebarSelection === -1) { navigate(2); return; }
        const item = sidebarRows[sidebarSelection];
        if (item?.type === 'section') { if (leftCollapsed.has(item.id)) leftCollapsed.delete(item.id); else leftCollapsed.add(item.id); }
        else choose(item).catch((error) => { notice = error.message; render(); });
      }
      render();
      return;
    }
    if (focus() === 'main' && screenIndex === 5) {
      if (key.name === 'up' || key.name === 'down')
        chatScroll.scrollBy(chatKey(), key.name === 'up' ? -1 : 1, mainMaxScroll(), chat);
      else if (key.name === 'home') chatScroll.home(chatKey());
      else if (key.name === 'end' || key.name === 'enter' || key.name === 'return')
        chatScroll.end(chatKey(), mainMaxScroll(), chat);
      render(); return;
    }
    if (focus() === 'main') {
      if (screenIndex === 1) {
        if (workspaceTab === 'AGENT TREE') {
          const attempts = executionAttempts(mission);
          if (key.name === 'up' || key.name === 'down') {
            agentTreeSelection = Math.max(0, Math.min(attempts.length - 1,
              agentTreeSelection + (key.name === 'up' ? -1 : 1)));
            render(); return;
          }
          if (key.name === 'space') {
            const nodes = liveAgentTree({ mission }).Nodes;
            const picked = nodes.find((node) => node.ExecutionID === attempts[agentTreeSelection]?.ExecutionID);
            const branchID = picked?.Role === 'SUPERVISOR' ? `mission:${mission?.MissionID}` : picked?.ParentID;
            if (branchID && nodes.some((node) => node.ParentID === branchID)) {
              const collapsed = liveCollapsed.get(activeID()) ?? new Set();
              if (collapsed.has(branchID)) collapsed.delete(branchID); else collapsed.add(branchID);
              liveCollapsed.set(activeID(), collapsed);
            }
            render(); return;
          }
          if (key.name === 'enter' || key.name === 'return') {
            const agentID = attempts[agentTreeSelection]?.AgentID?.toUpperCase();
            if (agentID) { selectedAgent = agentID; workspaceTab = 'OUTPUT'; switchRecipient('AGENT', agentID); }
            else { notice = 'Select an executed agent first'; render(); }
            return;
          }
        }
        if (key.name === 'left' || key.name === 'right') {
          scrollOffsets.set(scrollKey(), main.getScroll());
          workspaceTab = workspaceTabs[(workspaceTabs.indexOf(workspaceTab) + (key.name === 'left' ? workspaceTabs.length - 1 : 1)) % workspaceTabs.length];
        } else if (key.name === 'home') scrollOffsets.set(scrollKey(), 0);
        else if (key.name === 'end') { main.setScrollPerc(100); scrollOffsets.set(scrollKey(), main.getScroll()); }
        else if (key.name === 'up' || key.name === 'down') {
          main.scroll(key.name === 'up' ? -1 : 1); scrollOffsets.set(scrollKey(), main.getScroll());
        }
        render(); return;
      }
      if (key.name === 'up') selection = Math.max(0, selection - 1);
      else if (key.name === 'down') selection = Math.min(listRows.length - 1, selection + 1);
      else if ((key.name === 'enter' || key.name === 'return') && listRows[selection]) {
        choose(listRows[selection]).catch((error) => { notice = error.message; render(); }); return; }
      revealSelection(); render(); return;
    }
    if (key.name==='linefeed' || key.ctrl && ['enter','return','j'].includes(key.name)) {
      submit().catch(error=>{notice=error.message;render();});return;
    } else if (key.name==='enter' || key.name==='return') editor.insert('\n');
    else if (key.name === 'up') { if (key.ctrl && !key.shift) editor.previous();
      else editor.vertical(-1, textColumns(editorBox), key.shift); }
    else if (key.name === 'down') { if (key.ctrl && !key.shift) editor.next();
      else editor.vertical(1, textColumns(editorBox), key.shift); }
    else if (key.name === 'backspace') editor.backspace();
    else if (key.name === 'delete') editor.delete();
    else if (key.name === 'left') { if (key.ctrl) editor.word(-1, key.shift); else editor.move(-1, key.shift); }
    else if (key.name === 'right') { if (key.ctrl) editor.word(1, key.shift); else editor.move(1, key.shift); }
    else if (key.name === 'home') editor.home(key.shift);
    else if (key.name === 'end') editor.end(key.shift);
    else if (key.ctrl && key.name === 'u') editor.set('');
    else if (character && !key.ctrl && !key.meta && character >= ' ') editor.insert(character);
    if (['backspace', 'delete'].includes(key.name) || character && !key.ctrl && !key.meta && character >= ' ') {
      autocompleteDismissed = false; autocompleteSelection = 0;
    }
    render();
  });
  try {
    output.on('resize', render);
    options.onWidgetReady?.({ header, statusRow1, statusRow2, aiTeamNav, sidebar, main, aiSupervisorBox, aiWorkerBox, editorBox,
      autocomplete, paletteList, exitDialog, shortcutBar, helpBox, planningDialog, budgetBox, separator, screen, close: finish, navigate, choose });
    screen.program.setMouse({ x10Mouse: false, vt200Mouse: false, allMotion: false,
      utfMouse: false, cellMotion: true, sgrMouse: true, sendFocus: true }, true);
    output.write('\x1b[?2004h');
    sidebar.select(0); render();
    await refresh();
    if (!closed && app.recovery) { try { recoveryItems = await app.recovery(); if (closed) { await done; return; }
      recoveryOpen = recoveryItems.length > 0; render(); } catch (error) {
      if (!closed) { notice = `Recovery unavailable: ${error.message}`; render(); } } }
    if (!closed) {
      timer = setInterval(() => {
        refresh().catch(() => {});
      }, 1000);
      animation = setInterval(() => { if (!closed && !monitor && !fullEditor && ((status?.ActiveMissions?.length ?? 0) || pending)) {
        spinner = (spinner + 1) % frames.length; renderStatus(); screen.render(); } }, 250);
    }
    await done;
  } finally {
    finish();
  }
};
