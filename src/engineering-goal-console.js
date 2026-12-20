// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { buildIdentity } from './build-identity.js';
import { readFile } from 'node:fs/promises';
import { quotaHoldReasonRu } from './codex-pro-quota.js';
import { liveReadiness } from './goal-live-readiness.js';

const labels = {"DRAFT":"\u0427\u0435\u0440\u043d\u043e\u0432\u0438\u043a","READY":"\u0413\u043e\u0442\u043e\u0432\u0430","PLANNING":"\u041f\u043b\u0430\u043d\u0438\u0440\u043e\u0432\u0430\u043d\u0438\u0435","RUNNING":"\u0418\u0441\u043f\u043e\u043b\u043d\u0435\u043d\u0438\u0435","VERIFYING":"\u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430","REVIEWING":"\u0420\u0435\u0432\u044c\u044e","WAITING_DEPENDENCY":"\u041e\u0436\u0438\u0434\u0430\u0435\u0442 \u0437\u0430\u0432\u0438\u0441\u0438\u043c\u043e\u0441\u0442\u044c","WAITING_QUOTA":"\u041e\u0436\u0438\u0434\u0430\u0435\u0442 \u043a\u0432\u043e\u0442\u0443","WAITING_PROVIDER":"\u041e\u0436\u0438\u0434\u0430\u0435\u0442 \u043f\u0440\u043e\u0432\u0430\u0439\u0434\u0435\u0440\u0430","WAITING_OWNER":"\u041e\u0436\u0438\u0434\u0430\u0435\u0442 \u0432\u043b\u0430\u0434\u0435\u043b\u044c\u0446\u0430","PAUSED":"\u041f\u0440\u0438\u043e\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d\u0430","BLOCKED":"\u0417\u0430\u0431\u043b\u043e\u043a\u0438\u0440\u043e\u0432\u0430\u043d\u0430","COMPLETED":"\u0417\u0430\u0432\u0435\u0440\u0448\u0435\u043d\u0430","FAILED":"\u041e\u0448\u0438\u0431\u043a\u0430","CANCELLED":"\u041e\u0442\u043c\u0435\u043d\u0435\u043d\u0430"};
const text = {"goals":"\u0418\u043d\u0436\u0435\u043d\u0435\u0440\u043d\u044b\u0435 \u0446\u0435\u043b\u0438","empty":"\u041d\u0435\u0442 \u0437\u0430\u0440\u0435\u0433\u0438\u0441\u0442\u0440\u0438\u0440\u043e\u0432\u0430\u043d\u043d\u044b\u0445 \u0446\u0435\u043b\u0435\u0439.","parent":"\u0420\u043e\u0434\u0438\u0442\u0435\u043b\u044c","stage":"\u0421\u043b\u0435\u0434\u0443\u044e\u0449\u0438\u0439 \u0448\u0430\u0433","progress":"\u041f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0451\u043d\u043d\u044b\u0435 \u043a\u0440\u0438\u0442\u0435\u0440\u0438\u0438","supervisor":"\u0420\u0443\u043a\u043e\u0432\u043e\u0434\u0438\u0442\u0435\u043b\u044c","worker":"\u0418\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u0435\u043b\u044c","checkpoint":"\u041a\u043e\u043d\u0442\u0440\u043e\u043b\u044c\u043d\u0430\u044f \u0442\u043e\u0447\u043a\u0430","reason":"\u041f\u0440\u0438\u0447\u0438\u043d\u0430","mission":"\u041c\u0438\u0441\u0441\u0438\u0438","unknown":"\u2014","history":"\u0418\u0441\u0442\u043e\u0440\u0438\u044f \u0446\u0435\u043b\u0438","evidence":"\u0414\u043e\u043a\u0430\u0437\u0430\u0442\u0435\u043b\u044c\u0441\u0442\u0432\u0430","quota":"\u041a\u0432\u043e\u0442\u0430 Codex","weekly":"\u041e\u0441\u0442\u0430\u0442\u043e\u043a \u043d\u0435\u0434\u0435\u043b\u0438","reserve":"\u0420\u0435\u0437\u0435\u0440\u0432 \u0432\u043b\u0430\u0434\u0435\u043b\u044c\u0446\u0430","reset":"\u0421\u0431\u0440\u043e\u0441 \u043f\u043e \u041c\u043e\u0441\u043a\u0432\u0435","forecast":"\u041f\u0440\u043e\u0433\u043d\u043e\u0437 \u0434\u043e \u0440\u0435\u0437\u0435\u0440\u0432\u0430","date":"\u0421\u0440\u043e\u043a \u043f\u043e \u041c\u043e\u0441\u043a\u0432\u0435","pr":"GitHub","revision":"\u0420\u0435\u0432\u0438\u0437\u0438\u044f","none":"\u041d\u0435\u0434\u043e\u0441\u0442\u0443\u043f\u043d\u043e"};
const line = (label, value) => label + '  ' + (value ?? text.unknown);
const moscow = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
const date = value => value && Number.isFinite(Date.parse(value)) ? moscow.format(new Date(value)) : null;
const elapsed = start => start && Number.isFinite(Date.parse(start)) ?
  Math.max(0, Math.floor((Date.now() - Date.parse(start)) / 60000)) + ' мин' : null;
const state = goal => labels[goal.CurrentStatus] ?? goal.CurrentStatus;
const goalReasons = {
  GOAL_FINAL_ACCEPTANCE_CHECKPOINT_UNVERIFIED: 'Для завершения нужна проверенная контрольная точка итогового ревью.',
  GOAL_PUBLICATION_UNVERIFIED: 'Подтверждение публикации для принятой ревизии недоступно.'
};
const reason = value => goalReasons[value] ?? quotaHoldReasonRu(value);
const quotaReasons = Object.freeze({
  OWNER_LIVE_APPROVAL_REQUIRED: 'Для запуска модели нужен отдельный допуск владельца и зарегистрированный маршрут.',
  BUDGET_WORKER_RUN_CAP: 'Budget Ledger не разрешает новые запуски Worker. Осталось запусков по общему лимиту — 0.',
  BUDGET_SUBSCRIPTION_ROUTE_HOLD: 'Budget Ledger не подтвердил доступность подписочного маршрута.',
  BUDGET_UNKNOWN_EXPOSURE: 'В Budget Ledger есть исполнения с неподтверждённым расходом.',
  SUBSCRIPTION_ADMISSION_AGE_EXCEEDED: 'Возраст измерения превышает 15 секунд. Новый запуск запрещён.',
  FORECAST_OWNER_RESERVE_HOLD: 'Прогноз к сбросу квоты не сохраняет резерв владельца 25%.',
  SUBSCRIPTION_TELEMETRY_UNAVAILABLE: 'Свежие данные подписки недоступны.',
  WEEKLY_WINDOW_UNAVAILABLE: 'Недельное окно не подтверждено.',
  SHORT_TERM_WINDOW_UNAVAILABLE: 'Краткосрочное окно не подтверждено.',
  PURCHASED_CREDITS_REQUIRE_HOLD: 'Нет подтверждения, что купленные кредиты недоступны для расхода.',
  AUTOMATIC_CREDIT_RELOAD_UNCONFIRMED: 'Отключение автоматической покупки кредитов не подтверждено.',
  AUTOMATIC_PAID_RESET_UNCONFIRMED: 'Отключение автоматического платного сброса не подтверждено.',
  MISSION_QUOTA_COST_UNQUALIFIED: 'Расход инженерной миссии не подтверждён.',
  CODEX_LIVE_EXECUTION_UNQUALIFIED: 'Реальный маршрут Codex в CANDIDATE не прошёл квалификацию.'
});
export const quotaReadinessReasons = value => [...new Set([...(value.Readiness?.Blockers ?? []), ...(value.RuntimeBlockers ?? []), value.RuntimeReason]
  .filter(code => code && code !== value.HoldReason)
  .map(code => quotaReasons[code] ?? reason(code)))];
const presence = value => ({ PRESENT: 'Есть', NONE: 'Нет' })[value] ?? text.none;
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const quantity = (value, unit) => Number.isFinite(value) ? number.format(value) + unit : text.none;
const points = value => quantity(value, ' п. п.');
const percent = value => quantity(value, '%');
const forecastConfidence = {
  INSUFFICIENT: 'Недостаточно данных',
  EARLY: 'Предварительная',
  LIMITED: 'Ограниченная',
  MODERATE: 'Умеренная'
};
const backgroundBasis = {
  EXCLUDES_KNOWN_JINKA_INTERVALS: 'исключены известные интервалы Jinka',
  ACCOUNT_WIDE_UPPER_PROXY: 'верхняя оценка по всему аккаунту, без атрибуции'
};
const telemetryStatus = {
  FRESH: 'Свежее',
  STALE: 'Устарело',
  INVALID: 'Некорректное',
  UNAVAILABLE: 'Недоступно'
};
const shortWindowStatus = {
  REPORTED: 'Подтверждено',
  REPORTED_INVALID: 'Получено, но данные окна непригодны',
  PRO_WEEKLY_ONLY: 'Pro: 5 h N/A, 10080 min',
  NOT_ADVERTISED_APPLICABILITY_UNCONFIRMED: 'Провайдер не сообщил окно. Применимость не подтверждена',
  UNVERIFIED_TELEMETRY: 'Нет свежего подтверждённого измерения'
};
const backlogDeliveryStatus = {
  RESOLVED: 'Запись закрыта',
  SOURCE_CHANGED: 'Исходная запись изменилась',
  DEPENDENCY_REOPENED: 'Зависимость открыта повторно',
  WAITING_PUBLICATION_VERIFICATION: 'Ожидает проверки публикации',
  AWAITING_RELEASE_EVIDENCE: 'Нужны тесты, ревью и подтверждение публикации',
  BACKLOG_UNAVAILABLE: 'Backlog недоступен, будет повторная проверка'
};

export function engineeringGoalView(value, action = 'show') {
  if (action === 'live-readiness') return [value.Status + '  ' + (value.SourceSHA ?? 'source unknown'),
    ...Object.entries(value.Gates).map(([name, row]) =>
      [name, row.Status, row.Reason, row.EvidenceAt ?? 'unknown', row.NextAction, row.OperatorRequired ? 'operator' : 'system'].join(' | '))
  ].join('\n');
  if (action === 'list') {
    if (!value.Items.length) return text.empty;
    const ids = new Set(value.Items.map(row => row.GoalID));
    const tree = (row, depth) => [
      `${'  '.repeat(depth)}${row.GoalID}  ${state(row)}  ${row.Title}${row.BlockedReason ? '  /  ' + reason(row.BlockedReason) : ''}`,
      ...value.Items.filter(other => other.ParentGoalID === row.GoalID).flatMap(other => tree(other, depth + 1))
    ];
    return [text.goals + '  ' + value.Total,
      ...value.Items.filter(row => !ids.has(row.ParentGoalID)).flatMap(row => tree(row, 0))].join('\n');
  }
  if (action === 'quota') return [text.quota,
    line('Состояние измерения', telemetryStatus[value.TelemetryStatus] ?? text.none),
    line('Израсходовано за неделю', percent(value.Weekly?.UsedPercent)),
    line(text.weekly, percent(value.Weekly?.RemainingPercent)),
    line('Краткосрочный остаток', percent(value.ShortTerm?.RemainingPercent)),
    line('Статус краткосрочного окна', shortWindowStatus[value.ShortTermStatus] ?? text.none),
    line('Идентификаторы всех окон', value.WindowContractSHA256 ? 'Подтверждены' : text.none),
    line('Длительность окон провайдера, мин', value.AdvertisedWindowMinutes?.length ? value.AdvertisedWindowMinutes.join(', ') : text.none),
    line('Купленные кредиты', presence(value.PurchasedCredits)),
    line('Кредиты сброса окна', presence(value.ResetCreditsStatus)),
    line(text.reserve, value.OwnerReservePercent == null ? text.none : value.OwnerReservePercent + '%'),
    line('Зарезервировано под текущие миссии', points(value.Forecast?.ActiveCommittedCost)),
    line('Запас сверх резерва и обязательств', points(value.Forecast?.UncommittedHeadroom)),
    line('Режим', value.Mode),
    line('Автономный запуск', value.RuntimeAdmission === 'HOLD' ? 'Приостановлен (HOLD)' : value.RuntimeAdmission ?? text.none),
    line('Последнее успешное измерение по Москве', date(value.LastSuccessfulMeasurement)),
    line(text.reset, value.Weekly?.ResetsAtMoscow),
    line('Ближайший сброс из полученных окон', date(value.EarliestResetAt) ?? text.none),
    ...(value.Telemetry ? [line('Телеметрия / возраст (с)', value.Telemetry.State + ' / ' +
      (value.Telemetry.AgeMs == null ? text.none : Math.floor(value.Telemetry.AgeMs / 1000)))] : []),
    ...quotaForecastLines(value.Forecast?.Outlook),
    line(text.forecast, date(value.Forecast?.Outlook?.ReserveETA)),
    line(text.reason, value.HoldReasonRu ?? reason(value.HoldReason)),
    ...quotaReadinessReasons(value).map(message => '• ' + message)
  ].join('\n');
  if (action === 'capabilities') {
    const catalogue = value.CodexCatalog;
    const reported = flag => flag === true ? 'да' : flag === false ? 'нет' : text.none;
    return [...Object.entries(value.Capabilities).map(([name, row]) => name + '  ' + row.State),
      ...(catalogue ? ['', line('Снимок каталога Codex', date(catalogue.ObservedAt)), ...catalogue.Roles.map(role =>
        role.ProfileID + '  ' + role.RequestedModelID + ' / ' + role.RequestedEffort +
        '  | в каталоге: ' + reported(role.CatalogListed) + ', medium: ' + reported(role.CatalogMedium) +
        ', изображения: ' + reported(role.CatalogImageInput) + '  | реальный запуск: ' +
        (role.EffectiveInferenceModel ?? 'не квалифицирован'))] : [])].join('\n');
  }
  if (action === 'history') return [text.history, ...value.map(row =>
    [row.Revision, date(row.At), labels[row.Status] ?? row.Status, row.Reason ? reason(row.Reason) : ''].join('  '))].join('\n');
  if (action === 'evidence') return [text.evidence, ...value.Evidence.map(row =>
    [row.CriterionID, row.ReceiptSHA256, row.GitHubURL].filter(Boolean).join('  ')),
    line(text.checkpoint, value.LastCheckpoint?.SHA256)].join('\n');
  return [value.GoalID + '  ' + state(value) + '  ' + value.Title,
    line(text.revision, value.Revision), line(text.parent, value.ParentGoalID), line(text.date, date(value.Deadline)),
    line(text.progress, value.Progress.Verified + '/' + value.AcceptanceCriteria.length),
    line('\u0412 \u0440\u0430\u0431\u043e\u0442\u0435', elapsed(value.Lease?.StartedAt)),
    line(text.stage, value.NextAction), line(text.reason, reason(value.BlockedReason)),
    ...[value.Lease?.TaskID ?? value.NextTaskID].filter(Boolean).map(task => line('Задача плана', task)),
    ...(value.BacklogDelivery ? [line('Исходная запись Backlog', backlogDeliveryStatus[value.BacklogDelivery] ?? value.BacklogDelivery)] : []),
    line(text.supervisor, value.AssignedSupervisor), line(text.worker, value.AssignedWorkers.join(', ') || null),
    line(text.mission, value.MissionIDs.join(', ') || null), line(text.checkpoint, value.LastCheckpoint?.SHA256),
    line(text.pr, value.GitHubReferences.join(', ') || null)].join('\n');
}

function quotaForecastLines(outlook) {
  if (!outlook) return [];
  const background = outlook.Background;
  return [
    line('Достоверность прогноза по аккаунту', forecastConfidence[outlook.Confidence] ?? text.none),
    ...(outlook.AtReset ? [line('К сбросу, расчётный / консервативный остаток',
      percent(outlook.AtReset.EstimatedRemainingPercent) + ' / ' + percent(outlook.AtReset.ConservativeRemainingPercent))] : []),
    ...(outlook.Horizons ?? []).map(row => line(
      'Через ' + row.Hours + ' ч, расчётный / консервативный остаток',
      percent(row.EstimatedRemainingPercent) + ' / ' + percent(row.ConservativeRemainingPercent)
    )),
    ...(background ? [line('Верхняя оценка фонового расхода',
      quantity(background.UpperPointsPerHour, ' п. п./ч') + ' (' + (backgroundBasis[background.Basis] ?? text.none) + ')')] : [])
  ];
}

export async function engineeringGoalCommand(api, action = 'list', args = [], projectID) {
  if (!api) throw new Error('ENGINEERING_GOALS_CONTROLLER_REQUIRED');
  if (action === 'list' && args.length <= 1) return api.list({ projectID, offset: Number(args[0] ?? 0) });
  if (action === 'create' && args.length === 1) return api.create(JSON.parse(await readFile(args[0], 'utf8')));
  if (action === 'from-backlog' && args.length === 1) return api.fromBacklog(JSON.parse(await readFile(args[0], 'utf8')));
  if (['show', 'history', 'evidence'].includes(action) && args.length === 1) return api[action](args[0]);
  if (action === 'quota' && args.length === 0) return api.quota();
  if (action === 'live-readiness' && (!args.length || args.length === 1 && args[0] === '--refresh')) {
    if (api.liveReadiness) return api.liveReadiness({ refresh: args.length > 0 });
    const [caps, quota] = await Promise.all([api.capabilities().catch(() => null), api.quota().catch(() => null)]);
    const models = caps?.Editor?.Profiles?.map(profile => profile.ModelID) ?? [];
    const report = liveReadiness(quota, caps, buildIdentity.SourceCommitSha, Date.now(), models);
    report.Refresh = args.length ? 'UNAVAILABLE' : 'NOT_REQUESTED';
    return report;
  }
  if (action === 'capabilities' && args.length === 0) return api.capabilities();
  if (['ready', 'pause', 'resume', 'stop', 'cancel'].includes(action) && args.length === 2 && /^\d+$/.test(args[1])) {
    return api.action(args[0], action.toUpperCase(), Number(args[1]));
  }
  throw new Error('Use /goals list, create|from-backlog FILE, show|history|evidence GOAL, quota, live-readiness [--refresh], or ready|pause|resume|stop|cancel GOAL REVISION');
}
