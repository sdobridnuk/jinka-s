// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const supervisorPlanningDisabledTitle = 'Supervisor planning is disabled in configuration.';
const restartAdvice = 'Verify budget admission, then set supervisor.enabled=true in the active configuration and restart the idle Controller.';

export const supervisorPlanningDisabledLines = (profileID, available = false) => [
  supervisorPlanningDisabledTitle,
  profileID ? `Profile ${profileID} is ${available ? 'available' : 'configured'}, but mission decomposition is not enabled.` :
    'Mission decomposition requires an enabled Supervisor profile.',
  restartAdvice
];

export const isSupervisorPlanningDisabled = (message) => message?.startsWith(supervisorPlanningDisabledTitle) ||
  message?.startsWith('Supervisor unavailable for complex mission: supervisor.enabled=false');
