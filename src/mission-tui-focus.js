// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createWidgetStyle } from './mission-tui-theme.js';

const ordinary = ['sidebar', 'main', 'supervisor', 'worker', 'editor'];
const mutableParts = ['border', 'label', 'selected', 'focus', 'scrollbar'];
export const assertIndependentStyles = (widgets) => {
  const panels = Object.values(widgets).filter(Boolean);
  for (let i = 0; i < panels.length; i++) for (let j = i + 1; j < panels.length; j++) {
    for (const part of mutableParts) if (panels[i].style?.[part] &&
      panels[i].style[part] === panels[j].style?.[part])
      throw new Error(`Shared widget style: ${part}`);
  }
};
export const applyFocusStyles = (widgets, panel, overlay = null, colorsEnabled = true) => {
  for (const name of ordinary) {
    const widget = widgets[name];
    if (widget) widget.style = createWidgetStyle('panel', !overlay && name === panel, colorsEnabled);
  }
  assertIndependentStyles(widgets);
};
export const createFocusManager = (widgets, initial = 'editor', colorsEnabled = true) => {
  if (!ordinary.includes(initial)) throw new Error(`Unknown focus target: ${initial}`);
  let panel = initial;
  let overlay = null;
  const sync = (nextOverlay = null) => {
    overlay = nextOverlay;
    applyFocusStyles(widgets, panel, overlay, colorsEnabled);
    const target = overlay ? widgets[overlay] : widgets[panel];
    if (target?.screen?.focused !== target || !target.screen) target?.focus?.();
    return overlay ?? panel;
  };
  const set = (name) => {
    if (!ordinary.includes(name)) throw new Error(`Unknown focus target: ${name}`);
    panel = name;
    return sync(overlay);
  };
  return Object.freeze({ panel: () => panel, active: () => overlay ?? panel,
    set, sync, ordinaryActive: () => overlay ? [] : [panel] });
};
