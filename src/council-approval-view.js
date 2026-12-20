// SPDX-License-Identifier: MIT
import blessed from 'neo-blessed';
import { textPart } from './mission-tui-theme.js';
import { inputDigest } from './mission-cli-input.js';
import { TERMINAL_STATUSES } from './mission-duration.js';

export function pendingCouncil(events, missionID) {
  const event = events.findLast(row => row.MissionID === missionID && row.Provenance === 'controller' &&
    ['COUNCIL_OWNER_PENDING', 'COUNCIL_OWNER_DECIDED'].includes(row.EventType));
  return event?.EventType === 'COUNCIL_OWNER_PENDING' ? event.Payload?.CouncilID ?? null : null;
}

export function councilApproval(mission, council, councilID) {
  if (TERMINAL_STATUSES.has(mission?.Status) || !councilID) return null;
  if (council && (council.CouncilID !== councilID || council.MissionID !== mission.MissionID ||
      council.ProjectID !== mission.ProjectID || council.Rehearsal !== false)) council = null;
  if (council && council.Status !== 'OWNER_PENDING') return null;
  const original = mission.OriginalPrompt;
  const verified = typeof original === 'string' && original.trim() &&
    inputDigest(original) === mission.OriginalPromptSHA256;
  const plan = mission.PlanRecovery;
  const ready = Boolean(verified && council?.Synthesis?.trim() && council.Records?.length &&
    council.Records.every(row => row.Provenance === 'REAL' && !row.FailureReason) &&
    (!plan || council.ReviewPlanSHA256 === plan.PlanSHA256));
  const lines = {
    mission: [verified ? original : 'Original mission unavailable or digest mismatch.', '', 'REQUIREMENTS AND ACCEPTANCE',
      ...(mission.Tasks ?? []).flatMap(task => [task.TaskID + ' · ' + (task.Title ?? task.Kind),
        ...(task.Acceptance?.artifacts ?? []).map(file => 'Artifact: ' + file),
        ...(task.Acceptance?.tests ?? []).map(check => typeof check === 'string' ? check :
          [check.command, ...(check.args ?? [])].join(' ')), ''])],
    council: [ready ? council.Synthesis : 'Verified Council conclusion unavailable. Decision disabled.'],
    scope: ['Project ' + mission.ProjectID, 'Mission ' + mission.MissionID, 'Council ' + councilID, '',
      plan ? 'APPROVE continues the published plan and permits Workers to start. Candidate integration remains subject to evidence and integration gates.' :
        'APPROVE permits the reviewed mission to continue subject to its existing gates.',
      '', 'REJECT ends this continuation. It does not authorize additional work or integration.', '', 'Tab opens provenance.'],
    details: ['Mission ' + mission.MissionID, 'Plan version ' + (plan?.PlanVersion ?? mission.PlanVersion ?? 'unknown'),
      'Prompt SHA-256 ' + (mission.OriginalPromptSHA256 ?? 'unknown'), 'Plan SHA-256 ' + (plan?.PlanSHA256 ?? 'unknown'),
      'Council ' + councilID, 'Evidence: Council SYNTHESIS.md, EVIDENCE.json and ROUND_1–3.jsonl',
      'Journal: COUNCIL_OWNER_PENDING and COUNCIL_OWNER_DECIDED'],
    agents: (council?.Participants ?? []).map(member => {
      const record = council.Records?.find(row => row.ParticipantID === member.ID && row.Round === 1);
      return [member.Role + ' · ' + member.ID, 'Model ' + (record?.EffectiveModel ?? 'unknown'),
        'Requested reasoning ' + (record?.ReasoningEffort ?? 'unknown'),
        'Effective reasoning ' + (record?.EffectiveReasoning ?? 'unknown')].join('\n');
    })
  };
  if (ready) lines.council.push('', 'COUNCIL PARTICIPANTS', ...lines.agents);
  return { councilID, ready, lines, synthesisSHA256: ready ? inputDigest(council.Synthesis) : null, rationale: 'Explicit owner decision · ' + mission.MissionID +
    ' · Council ' + councilID + ' · synthesis SHA-256 ' + (ready ? inputDigest(council.Synthesis) : 'unavailable') };
}

export function approvalHotkeys(active, bindings = ['Mission', 'Council', 'Agents']) {
  const keys = [['F1', 'Help', 'active'], ...bindings.map((label, i) =>
    ['F' + (i + 2), label, label === 'Council' ? 'plan' : 'active']),
  ...(active ? [['A', 'Approve', 'success'], ['R', 'Reject', 'fail'], ['Enter', 'Confirm', 'wait']] : []),
  ['Esc', 'Leave', 'active']];
  return keys;
}

export function approvalPanel(screen, { ink, colors, onDecision, redraw }) {
  const make = () => blessed.box({ parent: screen, hidden: true, border: 'line', tags: true, wrap: true,
    scrollable: true, alwaysScroll: true, padding: { left: 1, right: 1 },
    style: { fg: colors.text, bg: colors.panel, border: { fg: colors.line } } });
  const panels = [make(), make(), make(), make(), make()];
  let model, choice, submitting = false, sent = false, error, focus = 1, right = 'scope', connected = true, help = false;
  function reset() { choice = null; error = null; }
  function draw(next, online) {
    if (!next || next.councilID !== model?.councilID) {
      reset(); sent = false; focus = 1; right = 'scope'; help = false;
      for (const panel of panels) panel.setScroll(0);
    }
    if (!online || !next?.ready) reset();
    model = next;
    connected = online;
    if (!model) { for (const panel of panels) panel.hide(); return; }
    const width = screen.width, left = Math.floor(width * .33), center = Math.floor(width * .38);
    const height = Math.max(5, screen.height - 7);
    const keys = ['mission', 'council', right];
    const sections = ['ORIGINAL MISSION', 'COUNCIL CONCLUSION', { scope: 'DECISION', details: 'DETAILS', agents: 'COUNCIL AGENTS' }[right]];
    for (let n = 0; n < 3; n++) {
      const panel = panels[n], scroll = panel.getScroll();
      Object.assign(panel, { top: 3, left: [0, left, left + center][n], width: [left, center, width-left-center][n], height });
      panel.setLabel(' ' + ink(focus === n ? 'active' : 'plan', sections[n]) + ' ');
      const content = model.lines[keys[n]].flatMap(block => block.split(/\r?\n/u)).map(line =>
        ink(/^#{1,3} |^REQUIREMENTS AND ACCEPTANCE$|^COUNCIL PARTICIPANTS$/u.test(line) ? 'plan' : 'text', line)).join('\n');
      if (panel.getContent() !== content) panel.setContent(content);
      panel.setScroll(scroll); panel.show(); panel.setFront();
    }
    const banner = panels[3];
    Object.assign(banner, { top: 3 + height, left: 0, width, height: 3 });
    banner.setContent(ink(choice === 'ACCEPTED' ? 'success' : choice === 'REJECTED' ? 'fail' : 'wait',
      'OWNER DECISION REQUIRED · ' + (!connected ? 'Reconnecting · decision disabled' :
        sent ? 'Decision recorded · waiting for Controller' : submitting ? 'Sending decision…' : error ??
          (help ? 'F2 / F3 / F4 select a pane. Up / Down scroll. Tab opens scope or details.' :
            choice ? (choice === 'ACCEPTED' ? 'APPROVE' : 'REJECT') + ' selected · Enter confirms' :
              'No decision selected' + (!model.ready ? ' · evidence unavailable' : !onDecision ? ' · read-only view' : '')))));
    banner.show(); banner.setFront();
    const footer = panels[4];
    Object.assign(footer, { top: screen.height - 1, left: 0, width, height: 1, border: null });
    footer.setContent(approvalHotkeys(Boolean(onDecision && model.ready)).map(([key, label, tone]) =>
      ink(tone, key) + ' ' + ink('text', label)).join('   '));
    footer.show(); footer.setFront();
  }
  function key(key) {
    if (!model || key.ctrl || key.meta) return false;
    const { name } = key;
    if (name === 'up' || name === 'down') panels[focus].scroll(name === 'up' ? -1 : 1);
    if (name === 'f1') help = !help;
    if (name === 'f2') focus = 0;
    if (name === 'f3') focus = 1;
    if (name === 'f4' || name === 'tab') {
      focus = 2; right = name === 'f4' ? 'agents' : right === 'details' ? 'scope' : 'details';
      panels[2].setScroll(0);
    }
    if (onDecision && connected && model.ready && !sending() && (name === 'a' || name === 'r')) {
      choice = name === 'a' ? 'ACCEPTED' : 'REJECTED'; error = null;
    }
    if (onDecision && connected && model.ready && !sending() && choice && ['enter', 'return'].includes(name)) {
      const current = model, approved = choice;
      submitting = true; reset();
      Promise.resolve().then(() => onDecision(current, approved)).then(() => {
        if (model?.councilID === current.councilID) sent = true;
      }).catch(failure => {
        if (model?.councilID === current.councilID) error = failure.message;
      }).finally(() => { submitting = false; redraw(); });
    }
    redraw();
    return true;
  }
  function sending() { return submitting || sent; }
  return { draw, key, reset };
}

export const approvalSafeText = value => blessed.escape(textPart(value).text);
export async function confirmCouncilApproval(council, model, decision, source) {
  const current = await council.result(model.councilID);
  if (current.Status !== 'OWNER_PENDING' || current.CouncilID !== model.councilID ||
      typeof current.Synthesis !== 'string' || inputDigest(current.Synthesis) !== model.synthesisSHA256)
    throw new Error('Council conclusion changed. Review the current record.');
  return council.decide(model.councilID, decision, model.rationale + ' · ' + source);
}

