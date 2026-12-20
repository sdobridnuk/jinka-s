// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { missionReport, taskArtifacts, taskDiffLines, workerTimeline } from './mission-report.js';
import { missionActivity, activityText, eventDetailValue, groupedActivity, activityMatches } from './mission-activity.js';
import { clipParts, textPart, textWidth, plainText } from './mission-tui-theme.js';
import blessed from 'neo-blessed';
import { colors, semantic, conferenceOutput } from './screenplay-theme.js';
import { showcaseDirector } from './showcase-director.js';
import { scenarios } from './showcase-catalog.js';
import { executionIdentities, modelLabel } from './screenplay-identity.js';
import { rendered } from './mission-terminal.js';
import { approvalHotkeys, approvalPanel, approvalSafeText } from './council-approval-view.js';

const safe = value => blessed.escape(activityText(value));
const short = (value, width) => plainText(clipParts([textPart(activityText(value))], Math.max(1,width)));
const ink = (tone, value) => '{' + colors[tone] + '-fg}' + safe(value) + '{/' + colors[tone] + '-fg}';
const symbols = { success: '✓', active: '▶', plan: '◆', test: '◇', wait: '◷', fail: '×', idle: '·' };
const badge = status => ink(semantic(status), symbols[semantic(status)] + ' ' + status);
const human = value => String(value ?? '').replace(/[a-f0-9]{8}-[a-f0-9-]{27,}/giu, '…');
const duration = (from, to) => Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to)) ?
  ((Date.parse(to) - Date.parse(from)) / 1000).toFixed(1) + ' s' : 'unavailable';
const statusNames = { INTRO: 'INTRO', PLANNING: 'PLANNING', WORKERS_RUNNING: 'RUNNING', TESTING: 'TESTING', INTEGRATION: 'INTEGRATION' };
const checks = event => event.ExitCode ?? event.Payload?.exitCode;
export async function conferenceView({ host, position = {}, onNavigate, app, config, options, binding, tour, decide, identityHistory = [], observe, signal, exitSignal, cancelRead, complete, input=process.stdin, output=process.stdout }) {
  const all = scenarios(), story = all.find(s => s.ScenarioID === binding.ScenarioID) ??
    all.find(s => binding.ProjectID.startsWith('lab-' + s.Alias.toLowerCase() + '-'));
  let identityMission = binding.MissionID;
  let identities = executionIdentities(identityMission);
  for (const event of identityHistory) identities.receive(event);
  const identityOf = agent => identities.describe(agent ?? {}, config?.profiles, binding.Source);
  const stream = host ? null : conferenceOutput(output, process.env);
  const screen = host ?? blessed.screen({ input, output: stream.output, terminal: stream.depth >= 8 ? 'xterm-256color' : 'xterm',
    smartCSR: false, fullUnicode: true, warnings: false, sendFocus: true });
  const surface = host ? blessed.box({parent:host, width:'100%', height:'100%', style:{bg:colors.base}}) : screen;
  if (host) surface.focus();
  else screen.title = 'Jinka Community Lab · ' + (story?.DisplayName ?? 'Mission');
  const box = (border = false) => blessed.box({parent: surface, tags: true, wrap: false, border: border ? 'line' : undefined,
    padding: {left: 1, right: 1}, style: {fg: colors.text, bg: border ? colors.panel : colors.base, border: {fg: colors.line}}});
  const header = box(), stageBar = box(), sidebar = box(true), tree = box(true), details = box(true), activity = box(true), footer = box();
  const director = showcaseDirector(options.pace), leave = Promise.withResolvers(), feed = [], tests = new Map();
  let connected = true, result, fault, timer, help = false, inspect = false, selected = 0, detailScroll = 0, latest, closed = false;
  const previous = new Map();
  let reportScroll = position.reportScroll ?? 0, query = position.query ?? '', filtering = false;
  let selectedSeq = position.selectedSeq ?? null, paused = selectedSeq != null, eventInspect = false;
  let timeline = false, timelineScroll = 0;
  let gitView = null, gitTask = null;
  let rows = [], cursorIndex = -1;
  let cachedTasks, cachedLength = -1, cachedQuery, cachedRows;
  function activityRows(tasks) {
    if (cachedTasks !== tasks || cachedLength !== feed.length || cachedQuery !== query) {
      cachedTasks = tasks; cachedLength = feed.length; cachedQuery = query;
      cachedRows = groupedActivity(feed).map(row => ({...row, detail:missionActivity(row.event,tasks,config?.runtime?.timeZone)}))
        .filter(row => activityMatches(row.event,row.detail,query));
    }
    return cachedRows;
  }
  let inspectCouncil = false, showingApproval = false;
  const approval = approvalPanel(surface, { ink: (tone, value) => '{' + colors[tone] + '-fg}' +
    approvalSafeText(value) + '{/' + colors[tone] + '-fg}', colors, onDecision: decide, redraw: draw });
  screen.on('blur', approval.reset);
  const hotkeys = () => approvalHotkeys(false).map(([key, label, tone]) =>
    ink(tone, key) + ' ' + ink('text', label)).join('   ');
  function paint(widget, title, lines) {
    const content = lines.join('\n'), key = title + '\n' + content;
    if (previous.get(widget) === key) return false;
    previous.set(widget, key);
    if (title) widget.setLabel(' ' + title + ' ');
    widget.setContent(content);
    return true;
  }
  function layout() {
    const w = screen.width, h = screen.height, middle = Math.max(9, Math.floor((h - 7) * (host ? .64 : .49)));
    const footerRows = host ? 2 : 1;
    const a = host ? 0 : Math.max(17, Math.floor(w * .18)), b = Math.floor((w - a) * (host ? .42 : .56)), top = 5 + middle;
    for (const [widget, left, y, width, height] of [[header, 0, 0, w, 3], [stageBar, 0, 3, w, 2], [sidebar, 0, 5, a, middle],
      [tree, a, 5, b, middle], [details, a + b, 5, w - a - b, middle], [activity, 0, top, w, Math.max(3, h - top - footerRows)], [footer, 0, h - footerRows, w, footerRows]]) {
      Object.assign(widget, {left, top: y, width, height});
    }
    if (host) sidebar.hide();
    previous.clear(); draw();
  }
  function draw() {
    if (closed) return;
    const gate = tour?.approval ?? latest?.approval;
    const scene = director.tick(Boolean(gate)), state = latest?.state, tasks = state?.Tasks ?? [], workers = tasks.filter(t => t.Kind !== 'integration');
    const integration = tasks.find(t => t.Kind === 'integration'), passed = [...tests.values()].filter(x => x === 0).length;
    const finished = workers.filter(t => t.Status === 'SUCCESS').length;
    const final = (host ? Boolean(result) : scene.final) || Boolean(fault);
    const status = fault ? 'ERROR' : host ? state?.Status ?? 'CONNECTING' : final ? state?.Status ?? 'UNKNOWN' : statusNames[scene.name] ?? scene.name;
    const mode = binding.Source.toUpperCase(), name = tour ? 'S01 V2 · Full product walkthrough' : story?.DisplayName ?? 'Mission';
    const publicProject = human(app.projects.current()?.DisplayName ?? binding.ProjectID).replace(/^(?:Jinka Community Lab|REPLAY)\s*·\s*/iu, '');
    const scope = mode === 'REPLAY' ? 'Recorded Controller events' : connected ? 'Controller connected' : 'Reconnecting';
    const pending = new Map();
    const queuePaint = (widget, title, lines) => pending.set(widget, [title, lines]);
    queuePaint(header, '', [ink('test', host ? 'JINKA · LIVE MISSION MONITOR' : 'JINKA COMMUNITY LAB') + '     ' + ink(mode === 'REPLAY' ? 'wait' : 'active', binding.Resumed ? mode + ' RESUMED' : mode) + '    ' + ink('idle', scope),
      ink('text', [story?.Alias, name].filter(Boolean).join('  ·  ')) + '     ' + ink('idle', host ? publicProject + ' · ' + binding.MissionID : 'Autonomous Software Engineering — Live Demonstrations')]);
    const stages = ['PLANNING', 'RUNNING', 'TESTING', 'INTEGRATION', final ? status : 'RESULT'];
    queuePaint(stageBar, '', [stages.map(s => s === status ? badge(s) : ink('idle', s)).join('    ›    ') + '     ' + ink('text', finished + '/' + workers.length + ' tasks complete')]);
    const aw = Math.max(10, sidebar.width - 5);
    queuePaint(sidebar, ink('test', 'PROJECT'), [ink('text', short(publicProject, aw)), '', ink('idle', 'SCENARIOS'),
      ...all.map(s => ink(s === story ? 'active' : 'idle', (s === story ? '▶ ' : '  ') + s.Alias + ' ' + short(s.DisplayName, aw - 7))),
      '', ink('idle', 'Pace') + '  ' + ink('text', options.pace)]);
    if (host) queuePaint(sidebar, ink('test', 'MISSION'), [ink('text', short(publicProject, aw)), badge(status),
      ink('idle', 'Journal cursor'), ink('text', latest?.cursor ?? 0), ink('idle', 'Read-only')]);
    const supervisor = state?.PlanSupervisor ?? state?.Supervisor?.at(-1) ?? (!state ? tour?.planSupervisor : null);
    const council=state?.Council ?? [];
    function agentRow(agent, role, name, status, taskName = '') {
      const inner = tree.width - 4;
      const available = inner - name.length - status.length - 8;
      const who = identityOf(agent);
      const provider = mode === 'LIVE' && name!=='Supervisor' && who.provider ? who.provider + '/' : '';
      const model = modelLabel(who, Math.max(4, (available < (who.effective ?? who.requested ?? '').length + 9 ? inner-4 : available) - provider.length));
      model.model = provider + model.model;
      const identity = '[' + ink('plan', model.model) + (mode === 'LIVE' && !who.requestedEffort && !who.effectiveEffort ? '' : ' · ' + ink('test', model.reasoning)) + ']';
      const prefix = ink(role, name);
      const row = prefix + ' ' + identity + ' ' + badge(status);
      const room = inner - name.length - model.model.length - model.reasoning.length - status.length - 12;
      if (available < model.model.length + model.reasoning.length + 3) return [prefix + ' ' + badge(status), '  ' + identity];
      if (!taskName) return [row];
      return room >= 3 ? [row + ' — ' + ink('text', short(taskName, room))] : [row, '    ' + ink('idle', '└') + ' ' + ink('text', short(taskName, inner - 7))];
    }
    const treeRows = [ink('active', '◆ Controller') + '  ' + badge(mode === 'REPLAY' ? 'REPLAY' : connected ? 'ACTIVE' : 'WAITING'),
      ...agentRow(supervisor, 'plan', 'Supervisor', supervisor?.Status ?? (latest?.planning ? 'PLAN OBSERVED' : 'WAITING'))];
    for (const t of workers) {
      const name = t.WorkerID == null ? 'Worker' : human(String(t.WorkerID)).replace(/^(?:worker-)?(\d+)$/iu, 'Worker-$1');
      const worker = /^(?:worker-)?(\d+)$/iu.exec(String(t.WorkerID));
      const label = host ? (worker ? 'W#' + worker[1] : name) + ' · ' + (t.AssignedRole ?? t.Kind ?? 'UNKNOWN').toUpperCase() : name;
      treeRows.push(...agentRow(t, 'active', label, t.Status, human(t.Title ?? t.TaskID)));
    }
    for (const member of council) treeRows.push(...agentRow(member,'plan','Council '+human(member.ParticipantID),member.Status));
    if (integration) treeRows.push('  ' + ink('test', '└─ Integration') + '  ' + badge(integration.Status),
      ink('idle', '      Needs  ' + (integration.Dependencies ?? []).map(human).join(', ')));
    queuePaint(tree, ink('active', 'AGENT TREE'), treeRows);
    const active = workers.find(t => t.ExecutionID === scene.executionID) || workers.find(t => t.Status === 'RUNNING') || workers[0];
    const agents = [...(supervisor ? [supervisor] : []), ...workers, ...council, ...(state?.PlanSupervisor ? state.Supervisor ?? [] : [])];
    const inspectAgents = inspectCouncil && council.length ? council : agents;
    const selectedTask = inspect ? inspectAgents[selected % Math.max(1, inspectAgents.length)] : active;
    gitTask = selectedTask?.TaskID ? selectedTask : active;
    const identity = identityOf(selectedTask);
    const proofs = workers.filter(t => t.EvidenceSHA256);
    const assets = workers.flatMap(t => t.Artifacts ?? []);
    const failed = tasks.find(t => t.FailureReason);
    const focus = active ? ink('active', human(active.WorkerID ?? 'Worker')) + '   ' + ink('text', human(active.Title ?? active.TaskID)) : ink('wait', 'Waiting for Worker assignment');
    const sceneFocus = scene.name === 'PLANNING' ? ink('plan', 'Supervisor') + '   ' + badge(supervisor?.Status ?? 'PLAN OBSERVED') :
      scene.name === 'INTEGRATION' ? ink('test', 'Dependencies') + '   ' + ink('text', (integration?.Dependencies ?? []).join(', ') || 'unavailable') :
      scene.name === 'TESTING' ? ink('test', 'Latest test') + '   ' + ink('text', human(feed.findLast(e => e.EventType === 'TEST_COMPLETED')?.TaskID ?? 'awaiting result')) : focus;
    const estimation=state?.Estimation;
    const estimate=estimation?.Revisions.at(-1) ?? estimation?.Initial;
    const recommendation=estimate?.Alternatives.find(item=>item.Name===estimate.Recommended);
    const uncertainty=estimate?.Uncertainty==='LOW_CONFIDENCE';
    const estimateRows=estimate ? [
      ink(estimate.AtRisk?'fail':uncertainty?'wait':final?'success':scene.name==='PLANNING'?'plan':scene.name==='TESTING'?'test':'active','MISSION ESTIMATION'),
      ink('text','Complexity '+(estimate.Complexity ?? 'UNKNOWN')+'  Story Points '+(estimate.StoryPoints ?? 'UNKNOWN')),
      ink(uncertainty?'wait':'text','Estimated duration '+(recommendation?.EstimatedMinutes?
        recommendation.EstimatedMinutes.P50+'–'+recommendation.EstimatedMinutes.P80+' min':'UNKNOWN · LOW CONFIDENCE')),
      ink('text','Workers planned '+estimation.Initial.Alternatives[0].WorkersPlanned+'  Concurrency '+(recommendation?.Concurrency ?? 'UNKNOWN')),
      ink('text','Launch budget '+(state.ResourceUsage?.WorkerLaunches ?? 0)+'/'+state.ResourceLimits.WorkerLaunchLimit+
        ' · Forecast '+estimate.WorkerLaunchForecast),
      ink('text','Mission time budget '+state.ResourceLimits.MissionMaxWallTimeMinutes+' min'),
      ink('text','Critical path '+short(estimate.CriticalPath.join(' → '),Math.max(8,details.width-24))),
      ink('text','Plan vs actual '+(estimate.Recommended ?? 'unconfirmed')+' / peak '+(state.ResourceUsage?.PeakConcurrency ?? 0))
    ] : [];
    const policy=state?.BudgetPolicy;
    const external=policy?.Mode==='EXTERNAL';
    const actualsRows=state?.ResourceLimits ? [
      ink('test','MISSION BUDGET — PLAN vs ACTUAL'),
      ...(!estimate ? [ink('text','Launches '+(state.ResourceUsage?.WorkerLaunches ?? 0)+'/'+state.ResourceLimits.WorkerLaunchLimit+
        ' · Wall time cap '+state.ResourceLimits.MissionMaxWallTimeMinutes+' min')] : []),
      ink('text','Tokens '+(state.BudgetActuals?.Tokens ?? 'UNKNOWN')+' · Calls '+(state.BudgetActuals?.Calls ?? 'UNKNOWN')),
      ink('text','Models '+short(state.BudgetActuals?.Models.join(', ') || 'UNKNOWN',Math.max(8,details.width-12)))
    ] : [];
    const summary = [badge(status), ...estimateRows, ...actualsRows, ...(external ? [
      ink('wait','Budget: EXTERNAL'),ink('text','Internal spending cap: NOT ENFORCED'),
      ink('text','Actual cost: '+(!policy.PricingIncomplete && policy.ConfirmedUSD!=null?'USD '+policy.ConfirmedUSD:'UNKNOWN'))
    ] : policy?.Version ? [ink('wait', state.BudgetPolicy.Mode),
      ...state.BudgetPolicy.Notice.match(/.{1,36}(?:\s|$)|.{1,36}/gu).map(s=>ink('text',s)),
      ...state.BudgetPolicy.Warnings.map(v=>ink('wait','Cost warning: USD '+v))] : []), ...(!final ? [sceneFocus] : []), (final && finished > 0 && finished < workers.length ? badge('PARTIAL') + '   ' : '') + ink('text', finished + ' / ' + workers.length + ' tasks complete'),
      ink('test', options.after ? 'Tests since cursor' : 'Tests') + '  ' + (tests.size ? passed + ' passed   ' + (tests.size - passed) + ' failed' : 'Awaiting recorded results'),
      ink('test', 'Integration') + '  ' + badge(integration?.Status ?? 'UNAVAILABLE'),
      ink('plan', 'Evidence') + '  ' + proofs.length + ' verified manifests',
      ink('idle', state?.FinishedAt ? 'Duration' : 'Observed duration') + '  ' + duration(state?.StartedAt, state?.FinishedAt ?? latest?.at ?? feed.at(-1)?.Timestamp),
      ...(final && mode === 'LIVE' ? [ink('test', 'Settled API spend (USD)') + '  ' + (state?.LedgerUSD?.SpentUSD ?? 'unknown')] : []),
      ...(assets.length ? ['', ink('test', 'Artifacts'), ...assets.slice(0, 4).map(a => ink('text', '  ' + short(human(a), Math.max(10, details.width - 7))))] : []),
      ...(failed ? [ink('fail', short(human(failed.TaskID + ' · ' + failed.FailureReason), Math.max(10, details.width - 5)))] : [])];
    function wrap(value,width) {
      const words = activityText(value ?? 'unavailable').split(' '), lines = [];
      let line = '';
      for (const word of words) {
        if (line && textWidth(line + ' ' + word) > width) { lines.push(line); line = ''; }
        if (textWidth(word) > width) {
          let part = '';
          for (const char of word) {
            if (textWidth(part + char) > width) { lines.push(part); part = ''; }
            part += char;
          }
          line = part;
        } else line = line ? line + ' ' + word : word;
      }
      if (line) lines.push(line);
      return lines;
    }
    const wrapID = value => wrap(value,Math.max(8,details.width - 5)).map(blessed.escape);
    function field(name, value, tone = 'idle') {
      const width = Math.max(8, details.width - 5);
      const text = activityText(value ?? (host ? 'UNKNOWN' : 'unknown'));
      if (textWidth(name + '  ' + text) <= width) return [ink(tone, name) + '  ' + safe(text)];
      const lines = wrap(name + '  ' + text, width);
      const first = lines.shift() ?? name;
      return [ink(tone,name) + ' ' + safe(first.slice(name.length)),...lines.map(blessed.escape)];
    }
    const seconds = value => Number.isFinite(value) ? (value/60).toFixed(1) + ' min' : null;
    const left=Date.parse(selectedTask?.WorkerDeadlineAt)-Date.now();
    rows = activityRows(tasks);
    cursorIndex = selectedSeq == null ? rows.length - 1 : rows.findIndex(row => row.event.Sequence === selectedSeq);
    if (cursorIndex < 0 && rows.length) cursorIndex = 0;
    const event = rows[cursorIndex]?.event;
    const detail = event && missionActivity(event, tasks, config?.runtime?.timeZone);
    const files = feed.filter(e => e.EventType === 'FILE_CHANGED' && e.TaskID === selectedTask?.TaskID &&
      e.ExecutionID === selectedTask?.ExecutionID).flatMap(e => e.Payload?.item?.changes ?? []);
    const extra = [...(detail ? [...field('Event #' + detail.sequence, detail.timestamp), ...field('Actor', detail.source),
      ...field('Action', detail.text), ...field('Provenance', detail.provenance)] : []), ...field('Agent', selectedTask?.Phase ? 'Supervisor · ' + selectedTask.Phase : selectedTask?.ParticipantID ?? selectedTask?.WorkerID ?? selectedTask?.TaskID, 'active'),
      ...(state?.PlanRecovery?.SourceMissionID ? field('Recovered plan',state.PlanRecovery.SourceMissionID) : []),
      ...field('Assigned role', selectedTask?.AssignedRole ?? selectedTask?.Role ?? selectedTask?.Phase),
      ...field('Role source',selectedTask?.RoleSource), ...field('Assigned task', selectedTask?.Title ?? selectedTask?.TaskID),
      ...field('Dependencies', selectedTask?.Dependencies?.join(', ') || 'None recorded'),
      ...field('Started', selectedTask?.StartedAt), ...field('Finished', selectedTask?.FinishedAt),
      ...(selectedTask?.Attempts ?? []).flatMap(a => field('Attempt ' + (a.Attempt ?? '?'),[a.Status,a.StartedAt,a.FinishedAt,a.TerminationReason,a.FailureReason].filter(Boolean).join(' · '))),
      ...taskArtifacts(selectedTask).flatMap(([key,value]) => field(key,value)),
      ...files.flatMap(f => field(f.kind ?? 'File change', f.path)),
      ...field('Commitment', selectedTask?.CommitmentID), ...field('Commitment status',selectedTask?.CommitmentStatus), ...field('Provider', identity.provider), ...field('Requested model', identity.requested, 'plan'),
      ...field('Effective model', identity.fixture ? 'n/a · LOCAL FIXTURE' : identity.effective, 'plan'),
      ...(identity.requestedVariant ? field('Requested variant', identity.requestedVariant, 'test') : []),
      ...(identity.runtimeVariant ? field('Runtime variant', identity.runtimeVariant, 'test') : []),
      ...field('Requested reasoning', identity.requestedEffort, 'test'),
      ...field('Effective reasoning', identity.fixture ? 'n/a · LOCAL FIXTURE' : identity.effectiveEffort, 'test'),
      ...field('Model evidence', identity.fixture ? 'local execution' : identity.modelSource),
      ...field('Provenance',selectedTask?.Source),...field('Source mission',selectedTask?.SourceMissionID),
      ...field('Invocation',selectedTask?.ExecutionID),...field('Attempt',selectedTask?.SourceAttempt),
      ...(selectedTask?.PlanVersion ? [...field('Plan version',selectedTask.PlanVersion),...field('Plan SHA256',selectedTask.PlanSHA256)] : []),
      ...(selectedTask?.Round ? field('Council round',selectedTask.Round) : []), ...field('Runtime', identity.runtime), ...field('Execution mode', mode),
      ...(selectedTask?.WorkerDeadlineAt ? [
        ...field('Estimated',seconds(selectedTask.WorkerEstimate?.EstimatedDurationSeconds)),
        ...field('Deadline',selectedTask.WorkerDeadlineAt),
        ...field('Elapsed',duration(selectedTask.StartedAt,selectedTask.FinishedAt??new Date().toISOString())),
        ...field('Remaining',selectedTask.Status==='RUNNING' && Number.isFinite(left)?seconds(Math.max(0,left)/1000):null)
      ] : []),
      ...field('Tokens (' + identity.tokenScope + ')', identity.tokens ? identity.tokens.input + ' in / ' + identity.tokens.output + ' out' : null),
      ...field('Billed cost', identity.cost),
      ...(mode === 'LIVE' && final ? ['LimitUSD','SpentUSD','ReservedUSD','UnknownUSD','RemainingUSD'].flatMap(key => field(key, state?.LedgerUSD?.[key])) : []), ink('plan', 'Mission'), ...wrapID(binding.MissionID), ink('idle', 'Journal cursor') + '  ' + (latest?.cursor ?? 0),
      ink('active', 'Task') + '  ' + safe(selectedTask?.TaskID ?? 'unavailable'), ink('active', 'Execution'), ...wrapID(selectedTask?.ExecutionID),
      ink('success', 'Evidence SHA-256'), ...(selectedTask?.EvidenceSHA256?.match(/.{1,24}/g) ?? ['unavailable']), ink('idle', 'Observed') + '  ' + safe(feed.at(-1)?.Timestamp ?? 'unavailable')];
    queuePaint(details, ink(inspect ? 'plan' : semantic(status), inspect ? 'DETAILS' : final ? 'RESULT' : 'MISSION PROGRESS'), inspect ? extra.slice(Math.min(detailScroll, Math.max(0, extra.length - details.height + 2))) :
      [ ...(fault ? [ink('fail', short(human(fault.message), details.width - 6))] : []), ...summary]);
    if (eventInspect && event) {
      const eventRows = [...field('Sequence', event.Sequence),...field('Time',detail.timestamp),...field('Actor',detail.source),
        ...field('Task',event.TaskID),...field('Execution',event.ExecutionID),...field('Provenance',event.Provenance),
        ...Object.entries(event).flatMap(([key,value]) => field(key,eventDetailValue(key,value)))];
      detailScroll = Math.min(detailScroll,Math.max(0,eventRows.length-details.height+2));
      queuePaint(details,ink('plan','EVENT DETAILS'),eventRows.slice(detailScroll));
    }
    if (host && state && !inspect && !eventInspect) {
      const progress = [
        ['Task execution', finished + '/' + workers.length + ' succeeded'],
        ['Commitments', workers.filter(t => t.CommitmentID).length + ' recorded'],
        ['Formal acceptance', workers.some(t=>t.AcceptedHead) ? workers.filter(t=>t.AcceptedHead).length + '/' + workers.length + ' accepted commits' : 'Unreported'],
        ['Tests', tests.size ? passed + ' command(s) passed / ' + (tests.size - passed) + ' failed' : 'No recorded checks'],
        ['Integration', integration?.Status ?? 'Unreported'],
        ['Product acceptance', state.ProductOutcome?.Status ?? 'Unreported'],
        ['Verified evidence',proofs.length + ' manifests'],
        ['Launch budget', (state.ResourceUsage?.WorkerLaunches ?? '?') + '/' + (state.ResourceLimits?.WorkerLaunchLimit ?? '?')],
        ['Elapsed',duration(state.StartedAt,state.FinishedAt ?? feed.at(-1)?.Timestamp)],
        ['Approved deadline',state.ResourceLimits?.DeadlineAt], ['Budget revisions',state.PresentationBudget?.Revisions ?? estimation?.Revisions?.length], ['Latest revision',state.PresentationBudget?.LatestRevision],
        ['Baseline plan',state.PresentationBudget?.PlanVersion ?? estimation?.Initial?.Recommended],['Current plan',estimate?.Recommended],
        ['Planned launches',state.PresentationBudget?.EstimatedLaunches ?? estimation?.Initial?.WorkerLaunchForecast],['Peak concurrency',state.ResourceUsage?.PeakConcurrency],['Estimated tokens',state.PresentationBudget?.EstimatedTokens],['Actual tokens',state.BudgetActuals?.Tokens ?? state.PresentationBudget?.ActualTokens],
        ['Ledger models',state.BudgetActuals?.Models?.join(', ')],['Cost USD',policy?.ConfirmedUSD ?? state.PresentationBudget?.ConfirmedCostUSD],['Budget evidence',state.PresentationBudget?.Source]
      ];
      if (!final && state.OriginalPrompt) queuePaint(tree,ink('active','AGENT TREE'),[...treeRows,'',ink('test','MISSION'),
        ...wrap(state.OriginalPrompt,tree.width-5).map(blessed.escape)]);
      const report = final ? [...missionReport(state, tests), ...progress.slice(7)] : progress;
      if (final) {
        const mission = report.shift()[1];
        const room = Math.max(12,tree.width - 5);
        const missionRows = String(mission).split(/\r?\n/u).flatMap(line => line ? wrap(line,room).map(blessed.escape) : ['']);
        queuePaint(tree,ink('active','AGENT TREE'),[...treeRows,'',ink('test','MISSION'),...missionRows,'',
          ink('test','MISSION PROGRESS'),...progress.slice(0,7).map(([key,value])=>safe(short(key + '  ' + value,room)))]);
        report.push(['MISSION',mission]);
      }
      const rows = report.flatMap(([key,value]) => field(key,value,key === 'ERROR' && state.Status === 'FAILED' ? 'fail' :
        key === 'WARNING' ? 'wait' : key === 'OK' ? 'success' : 'test'));
      reportScroll = Math.min(reportScroll, Math.max(0, rows.length - details.height + 2));
      queuePaint(details, ink('test', final ? 'MISSION REPORT' : 'MISSION PROGRESS'), rows.slice(reportScroll));
    }
    if (host && timeline) {
      const lanes = workerTimeline(tasks,latest?.at ?? feed.at(-1)?.Timestamp,Math.max(8,details.width-6));
      timelineScroll = Math.min(timelineScroll,Math.max(0,lanes.length-details.height+2));
      queuePaint(details,ink('active','WORKER TIMELINE'),lanes.length ? lanes.slice(timelineScroll)
        .map(([status,value])=>ink(status === 'META' ? 'idle' : semantic(status),short(value,details.width-4))) : ['No recorded tasks']);
    }
    if (host && gitView) {
      const width = Math.max(8,details.width-5);
      const lines = gitView.lines.flatMap(line => (line.match(new RegExp('.{1,'+width+'}','gu')) ?? ['']).map(blessed.escape));
      detailScroll = Math.min(detailScroll,Math.max(0,lines.length-details.height+2));
      queuePaint(details,ink('test','GIT · ' + gitView.taskID),lines.slice(detailScroll));
    }
    const limit = Math.max(1, activity.height - 2);
    const last = Math.max(Math.min(rows.length,limit),cursorIndex + 1);
    const lines = rows.slice(Math.max(0,last-limit),last).map(({event,detail:e,count}) => {
      const who = short(e.source, Math.max(18,Math.floor(screen.width * .27)));
      const prefix = (event.Sequence === selectedSeq ? '› ' : '  ') + e.timestamp;
      const width = activity.width - 4 - textWidth(prefix) - textWidth(who) - 6;
      return ink('idle',prefix) + '  ' + ink(e.severity,symbols[e.severity]) + ' ' + ink('plan',who) + '  ' +
        ink(e.severity,short((count > 1 ? '×' + count + ' ' : '') + [e.action,e.target].filter(Boolean).join(' · '),
          width - (e.result ? textWidth(e.result) + 3 : 0)) + (e.result ? ' · ' + e.result : ''));
    });
    queuePaint(activity, ink('test','ACTIVITY') + '  ' + ink('idle',query ? 'Filter ' + query : 'event journal'),
      lines.length ? lines : [ink('wait',query ? 'No matching journal events' : 'Waiting for a Controller event')]);
    queuePaint(footer, '', [ink(final ? semantic(status) : 'idle', final ? 'Observation complete.' :
      scene.paused ? 'Paused' : scene.waiting ? 'Waiting for next event' : 'Following actual events') +
      '     ' + hotkeys() + (help ? '   Up/Down scroll · Tab details · [ / ] agent' : '')]);
    if (host) {
      const keys = gitView ? [['↑/↓','Scroll'],['PgUp/Dn','Page'],...(gitView.next != null ? [['N','Next patch']] : []),
        ...(gitView.history.length ? [['P','Previous patch']] : []),['Esc','Back']] : timeline ? [['↑/↓','Scroll'],['PgUp/Dn','Page'],['Esc','Back']] : eventInspect ? [['↑/↓','Scroll'],['Esc','Back']] :
        inspect ? [['↑/↓','Scroll'],['[ / ]','Agent'],['Esc','Back']] :
        [['Enter','Event'],['Tab','Details'],['↑/↓','Activity'],['PgUp/Dn','Report'],['/','Filter'],['T','Timeline'],...(gitTask && app.worktreeDiff ? [['G','Git']] : []),['Space',paused ? 'Follow' : 'Pause'],['Esc','Back']];
      const globalKeys = [['F1','Help','test'],['F2','Chat/Mission','active'],['F3','AI Team','plan'],['F4','Budget','wait'],['F5','Close monitor','test']];
      queuePaint(footer,'',[globalKeys.map(([key,label,tone])=>ink(tone,key)+' '+safe(label)).join('   '),filtering ? ink('test','Filter › ') + safe(query) + '   Enter apply · Esc cancel' :
        keys.map(([key,label],i) => ink(['test','plan','active','wait'][i%4],key) + ' ' + safe(label)).join('   ')]);
    }
    if (tour && !fault) {
      const card = (lines, width) => lines.flatMap(line => {
        const words=String(line).trim().split(/\s+/u), wrapped=[];
        let row='';
        for (const word of words) {
          if(row && row.length+word.length+1>width) { wrapped.push(row); row=''; }
          if(word.length>width) { if(row) wrapped.push(row); row=''; for(let i=0;i<word.length;i+=width) wrapped.push(word.slice(i,i+width)); }
          else row=row?row+' '+word:word;
        }
        if(row) wrapped.push(row);
        return wrapped;
      });
      queuePaint(stageBar, '', [ink('test', tour.title) + '     ' + ink('wait', tour.scope)]);
      const titles = ['Entry','Models','Budget','Mission','Plan','Council','Workers','Integration','Requirements','Report'];
      queuePaint(sidebar, ink('test','WALKTHROUGH'), [ink('text',short(publicProject, aw)), '', ...titles.map((n,i) =>
        ink(i === tour.index ? 'active' : 'idle', (i === tour.index ? '▶ ' : '  ') + n))]);
      if (tour.index !== 6 || tour.lines.length) {
        const content=card(tour.lines, Math.max(10,tree.width-5));
        const provenance=supervisor?.SourceMissionID && supervisor.PlanVersion ? agentRow(supervisor,'plan','Supervisor','PLAN v'+supervisor.PlanVersion) : [];
        queuePaint(tree,ink('plan',tour.title),[...provenance,...content.map(line=>ink(tour.index===8 && line.includes('FAIL')?'fail':'text',line))]);
      }
      if (!inspect) queuePaint(details, ink('test','EVIDENCE / SCOPE'),
        card([...tour.notes, ...(state?.BudgetPolicy?.Version ? [state.BudgetPolicy.Notice, ...state.BudgetPolicy.Warnings.map(value => 'Cost warning: USD '+value)] : [])], Math.max(10,details.width-5)).map(line=>ink('text',line)));
      queuePaint(footer, '', [ink('test',tour.index===9?'Observation complete.':tour.paused?'Paused':'Autoplay') +
        '     ' + hotkeys() + (help ? '   Up/Down scroll · Tab details · Space pace' : '')]);
    }
    if (host && help) queuePaint(details,ink('test','MONITOR HELP'),[
      ...field('F5 / Esc','Return to the previous workspace.'),
      ...field('↑ / ↓','Select an event. Enter opens its recorded fields.'),
      ...field('Tab','Inspect agent, assignment and model provenance.'),
      ...field('[ / ]','Select previous or next agent in Details.'),
      ...field('Space','Pause or follow the activity selection.'),
      ...field('/','Search text or combine worker: role: type: severity: time: task:'),
      ...field('PgUp / PgDn','Scroll the progress panel or mission report.'),
      ...field('T','Compare actual attempt intervals and dependencies.'),
      ...field('G','Inspect the selected task’s Git worktree and recorded commit.')]);
    if (host && latest?.state && !final && feed.findLast(e => e.Provenance === 'controller' &&
      ['COUNCIL_OWNER_PENDING','COUNCIL_OWNER_DECIDED'].includes(e.EventType))?.EventType === 'COUNCIL_OWNER_PENDING')
      queuePaint(stageBar,'',[ink('wait','COUNCIL OWNER DECISION') + '   Esc to review the Council conclusion']);
    if (host && fault && !inspect && !eventInspect) queuePaint(details,ink('fail','MONITOR ERROR'),field('Reason',fault.message,'fail'));
    let dirty = false;
    for (const [widget, [title, lines]] of pending) {
      if (paint(widget, title, lines)) dirty = true;
    }
    approval.draw(gate, connected && !fault);
    if (dirty || gate || showingApproval) screen.render();
    showingApproval = Boolean(gate);
  }
  function receive(frame) {
    if (identityMission !== binding.MissionID) {
      identityMission = binding.MissionID;
      identities = executionIdentities(identityMission);
    }
    latest = frame;
    director.update(frame);
    if (frame.previousIdentityEvent) identities.receive(frame.previousIdentityEvent);
    for (const event of frame.events) {
      identities.receive(event);
      if (event.EventType === 'TEST_COMPLETED' && Number.isInteger(checks(event))) tests.set(event.Sequence, checks(event));
      feed.push(event);
    }
    if (!host && feed.length > 1000) feed.splice(0, feed.length - 1000);
    cachedLength = -1;
    draw();
  }
  const stop = () => leave.resolve();
  let focused = true;
  const blur = () => { focused = false; approval.reset(); };
  const focus = () => { focused = true; };
  screen.program.on('blur', blur);
  screen.program.on('focus', focus);
  async function readGit(view, offset = 0) {
    view.busy = true;
    try {
      const diff = await app.worktreeDiff(binding.MissionID,view.task.TaskID,offset ? {offset,commit:view.commit} : undefined);
      view.lines = taskDiffLines(diff,view.task);
      view.offset = offset; view.next = diff.NextPatchOffset; view.commit = diff.Commit;
    } catch (error) {view.lines = ['Diff unavailable',activityText(error.message)];view.next = null;}
    view.busy = false;
    if (gitView === view) {detailScroll = 0;draw();}
  }
  let previousQuery = '';
  const keys = (ch, key = {}) => {
    if (!focused || host && screen.focused !== surface) return;
    if (host && (key.name === 'f5' || key.ctrl && key.name === 'q' || ['f2','f3','f4'].includes(key.name))) {
      if (key.name !== 'f5') onNavigate?.(ch,key);
      stop(); return;
    }
    if (host && (key.name === 'f1' || help)) {
      if (key.name === 'escape' || key.name === 'f1') help = !help;
      draw(); return;
    }
    if (host && !filtering && !gitView && (timeline || key.name === 't' && !key.ctrl)) {
      if (!timeline) { timeline = true; timelineScroll = 0; }
      else if (key.name === 'escape' || key.name === 't') timeline = false;
      else if (['up','pageup'].includes(key.name)) timelineScroll = Math.max(0,timelineScroll-(key.name === 'up' ? 1 : details.height-2));
      else if (['down','pagedown'].includes(key.name)) timelineScroll += key.name === 'down' ? 1 : details.height-2;
      draw(); return;
    }
    if (gitView) {
      if (!gitView.busy && key.name === 'n' && gitView.next != null) {
        gitView.history.push(gitView.offset); readGit(gitView,gitView.next); return;
      }
      if (!gitView.busy && key.name === 'p' && gitView.history.length) {readGit(gitView,gitView.history.pop());return;}
      if (key.name === 'escape') { gitView = null; detailScroll = 0; }
      if (key.name === 'down') detailScroll++;
      if (key.name === 'up') detailScroll = Math.max(0,detailScroll-1);
      if (key.name === 'pagedown') detailScroll += details.height-2;
      if (key.name === 'pageup') detailScroll = Math.max(0,detailScroll-details.height+2);
      draw(); return;
    }
    if (host && !filtering && !eventInspect && key.name === 'g' && !key.ctrl && gitTask && app.worktreeDiff) {
      const view = {task:gitTask,taskID:gitTask.TaskID,history:[],lines:['Reading committed files…']};
      gitView = view; detailScroll = 0; draw(); readGit(view);
      return;
    }
    if (host && filtering) {
      if (key.name === 'escape') { query = previousQuery; filtering = false; }
      else if (key.name === 'enter' || key.name === 'return') filtering = false;
      else if (key.name === 'backspace') query = [...query].slice(0,-1).join('');
      else if (ch && !key.ctrl && !key.meta) query = (query + ch).slice(0,180);
      selectedSeq = null; draw(); return;
    }
    if (host && key.name === 'escape' && (eventInspect || inspect)) {
      eventInspect = false; inspect = false; detailScroll = 0; draw(); return;
    }
    if (key.name === 'escape' || key.ctrl && key.name === 'c') {stop();return;}
    if (approval.key(key)) return;
    if (['f2','f3','f4'].includes(key.name)) {
      inspect = key.name !== 'f2'; inspectCouncil = key.name === 'f3'; selected = 0; detailScroll = 0;
      draw(); return;
    }
    if (host && ch === '/') { previousQuery = query; filtering = true; draw(); return; }
    if (!inspect && !eventInspect && (key.name === 'up' || key.name === 'down')) {
      const index = Math.max(0, Math.min(rows.length-1, cursorIndex + (key.name === 'up' ? -1 : 1)));
      selectedSeq = rows[index]?.event.Sequence; paused = true; draw(); return;
    }
    if (host && key.name === 'space') {
      paused = !paused; selectedSeq = paused ? rows[cursorIndex]?.event.Sequence : null; draw(); return;
    }
    if (host && ['enter','return'].includes(key.name) && rows.length && !inspect) {
      eventInspect = true; selectedSeq = rows[cursorIndex]?.event.Sequence; paused = true; detailScroll = 0; draw(); return;
    }
    if (eventInspect) {
      if (key.name === 'down') detailScroll++;
      if (key.name === 'up') detailScroll = Math.max(0,detailScroll-1);
      draw(); return;
    }
    if (key.name === 'tab') {inspect = !inspect;detailScroll = 0;}
    if (key.name === 'f1')help = !help;
    if (inspect && key.name === 'up') detailScroll = Math.max(0, detailScroll - 1);
    if (inspect && key.name === 'down') detailScroll = detailScroll + 1;
    if (ch === ']') { inspect = true; selected++; detailScroll = 0; }
    if (ch === '[') { inspect = true; selected = Math.max(0, selected - 1); detailScroll = 0; }
    if (host && !inspect && key.name === 'pagedown') reportScroll += Math.max(1, details.height - 3);
    if (host && !inspect && key.name === 'pageup') reportScroll = Math.max(0, reportScroll - details.height + 3);
    if (tour && key.name === 'space') tour.paused = !tour.paused;
    director.key(key.name);draw();
  };
  if (host) await Promise.resolve();
  screen.on('keypress', keys);
  exitSignal.addEventListener('abort', stop, {once: true});
  screen.on('resize', layout);
  try {
    layout();if (!host) await rendered(screen, binding);
    if (!host) timer = setInterval(draw, 250);
    const work = observe(receive, value => {connected = value;draw();}).then(value => {result = value;complete();draw();}).catch(error => {
      if (closed) return;fault = signal.aborted ? signal.reason : error;complete();draw();
    });
    if (exitSignal.aborted) stop();
    await leave.promise;
    if (!result && !fault) cancelRead();
    await work;
    if (fault) throw fault;
    return result ?? {Detached: true};
  } finally {
    closed = true;clearInterval(timer);exitSignal.removeEventListener('abort', stop);screen.off('keypress', keys);
    screen.off('blur', approval.reset); screen.off('resize', layout);
    screen.program.off('blur', blur); screen.program.off('focus', focus);
    Object.assign(position,{selectedSeq,query,reportScroll});
    surface.destroy(); stream?.close();
  }
}
