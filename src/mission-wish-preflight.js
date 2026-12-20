// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const SOURCE = Object.freeze({ Source: 'ART-011, PDF pp. 1, 25?28', SourceLink: null });
const suggestion = (SuggestionID, Text) => Object.freeze({ SuggestionID, Text, ...SOURCE, State: 'PROPOSED' });
const evidence = (wish) => !/\b(tests?|verify|verification|acceptance|evidence)\b/i.test(wish) ?
  suggestion('evidence', 'Define objective test and artifact evidence before dispatch.') : null;
const dependencies = (wish) => /\b(depend\w*|integrat\w*|across|multiple|pipeline|and then|after)\b/i.test(wish) ?
  suggestion('dependencies', 'List task dependencies and identify independently executable slices.') : null;
const risks = (wish) => /\b(deploy\w*|production|migrat\w*|delet\w*|credentials?|secrets?|security|budget|payments?|providers?)\b/i.test(wish) ?
  suggestion('risks', 'Record the main risk and owner-authority boundary before execution.') : null;
const smallestSlice = (wish) => wish.trim().split(/\s+/).length > 30 || /\b(across|multiple|and then)\b/i.test(wish) ?
  suggestion('smallest-slice', 'Reduce the request to the smallest independently verifiable useful slice.') : null;

export const wishPreflight = (wish) => {
  if (typeof wish !== 'string' || !wish.trim()) throw new Error('Wish must be non-empty');
  return Object.freeze({ Wish: wish, WishDraft: wish, Blocking: false, AutoApplied: false,
    Authority: 'UNCHANGED', Acceptance: 'UNCHANGED',
    Suggestions: Object.freeze([evidence(wish), dependencies(wish), risks(wish), smallestSlice(wish)].filter(Boolean)) });
};

export const decideWishPreflight = (preflight, { Action, SuggestionID, EditedWish } = {}) => {
  const action = String(Action ?? '').toUpperCase();
  if (!['ACCEPT', 'EDIT', 'REJECT'].includes(action)) throw new Error('Preflight action must be ACCEPT, EDIT or REJECT');
  const selected = preflight.Suggestions.find((item) => item.SuggestionID === SuggestionID);
  if (!selected) throw new Error(`Unknown preflight suggestion: ${SuggestionID ?? 'missing'}`);
  if (selected.State !== 'PROPOSED') throw new Error(`Preflight suggestion already decided: ${SuggestionID}`);
  if (action === 'EDIT' && (typeof EditedWish !== 'string' || !EditedWish.trim())) throw new Error('Edited wish must be non-empty');
  const WishDraft = action === 'ACCEPT' ?
    `${preflight.Wish}\n\nOwner-accepted preflight [${SuggestionID}]: ${selected.Text}` :
    action === 'EDIT' ? EditedWish : preflight.Wish;
  return Object.freeze({ ...preflight, WishDraft,
    Suggestions: Object.freeze(preflight.Suggestions.map((item) => item.SuggestionID === SuggestionID ?
      Object.freeze({ ...item, State: action === 'ACCEPT' ? 'ACCEPTED' : `${action}ED` }) : item)),
    Decision: Object.freeze({ Action, SuggestionID }) });
};

export const wishPreflightLines = (preflight) => [
  'WISH PREFLIGHT (NON-BLOCKING; NO AUTO-APPLY)',
  ...(preflight.Suggestions.length ? preflight.Suggestions.flatMap((item) => [
    `${item.SuggestionID} [${item.State}] ${item.Text}`,
    `Source: ${item.Source} · ${item.SourceLink}`
  ]) : ['No suggestions. The unchanged wish can be submitted normally.']),
  'Owner actions: /preflight accept ID · /preflight edit ID EDITED_WISH · /preflight reject ID',
  'No mission was submitted; authority and acceptance remain unchanged.'
];
