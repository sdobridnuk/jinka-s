// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const action = /^(?:please\s+|пожалуйста[ ,]+)?(?:(?:build|create|develop|implement|fix|refactor|write|add)|(?:создай(?:те)?|разработай(?:те)?|реализуй(?:те)?|исправь(?:те)?|напиши(?:те)?|добавь(?:те)?))(?:\s+|:\s*)/iu;
const discussion = /^(?:(?:a|an|the)\s+)?(?:plan|outline|description|proposal|example|sample|mockup|guide|instructions|summary|план|описание|пример|образец|макет|инструкцию|справку)(?=\s|[.,:;]|$)/iu;
const artifact = /(?:^|[\s,])(?:app(?:lication)?s?|website|web\s+app|service|api|program|script|code|feature|module|component|tests?|bug|files?|приложени\p{L}*|сайт\p{L}*|сервис\p{L}*|программ\p{L}*|скрипт\p{L}*|код\p{L}*|функци\p{L}*|модул\p{L}*|компонент\p{L}*|тест\p{L}*|ошибк\p{L}*|файл\p{L}*)(?=\s|[.,:;!?]|$)/iu;

const readOnly = /(?:\b(?:do not|don't|without) (?:edit(?:ing)?|chang(?:e|ing)|modify(?:ing)?|writ(?:e|ing)) (?:any |the )?(?:files|repository)\b|(?:не (?:редактируй(?:те)?|изменяй(?:те)?|меняй(?:те)?) файл|без изменени\p{L}* файл))/iu;

export const requestsMission = (prompt) => {
  const firstLine = prompt.trim().split(/\r?\n/u, 1)[0];
  const imperative = firstLine.match(action);
  if (!imperative || /[?？]$/u.test(firstLine) || readOnly.test(prompt)) return false;
  const target = firstLine.slice(imperative[0].length);
  return !discussion.test(target) && artifact.test(target);
};

export const permissionOnly = (text) =>
  /^(?:разрешаю (?:тебе )?(?:редактировать|изменять) файлы|(?:i (?:allow|authorize) you to|you (?:can|may)) (?:edit|modify) (?:the )?files)[.!]?$/iu.test(text.trim());

const active = new Set(['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION']);

export const missionPhase = (mission, planning = false) => {
  if (planning) return { Label: 'Planning', State: 'RUNNING' };
  if (!mission) return null;
  const { Status, Tasks = [] } = mission;
  if (Status === 'SUCCESS') return { Label: 'Completed', State: Status };
  if (['FAILED', 'STUCK', 'BLOCKED', 'RECOVERY_REQUIRED'].includes(Status)) return {
    Label: Status === 'FAILED' ? 'Failed' : Status === 'RECOVERY_REQUIRED' ? 'Recovery Required' : 'Blocked',
    State: Status,
    Reason: mission.FailureReason ?? Tasks.find((task) => task.FailureReason)?.FailureReason };
  if (Tasks.some((task) => task.Kind === 'integration' && active.has(task.Status))) {
    return { Label: 'Integration', State: 'RUNNING' };
  }
  if (Status === 'RUNNING' && Tasks.some((task) => active.has(task.Status))) {
    return { Label: 'Worker Execution', State: 'RUNNING' };
  }
  return { Label: Status, State: Status };
};
