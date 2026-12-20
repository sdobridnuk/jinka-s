// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const messageID = (entry, index) => entry?.MessageID ?? entry?.ID ?? `#${index}`;

export const createChatScrollStore = () => {
  const states = new Map();
  const get = (key) => {
    if (!states.has(key)) states.set(key, { ScrollOffset: 0, IsAtBottom: true, FollowLatest: true,
      UnreadMessageCount: 0, LastViewedMessageID: null });
    return states.get(key);
  };
  const markViewed = (state, messages) => {
    state.UnreadMessageCount = 0;
    state.LastViewedMessageID = messages.length ? messageID(messages.at(-1), messages.length - 1) : null;
  };
  const unread = (state, messages) => {
    if (!messages.length) return 0;
    if (state.LastViewedMessageID === null) return messages.length;
    const index = messages.findIndex((entry, i) => messageID(entry, i) === state.LastViewedMessageID);
    return index < 0 ? 0 : messages.length - 1 - index;
  };
  const settle = (state, offset, maxScroll, messages) => {
    state.ScrollOffset = Math.max(0, Math.min(offset, maxScroll));
    state.IsAtBottom = state.ScrollOffset >= maxScroll;
    if (state.IsAtBottom) { state.FollowLatest = true; markViewed(state, messages); }
    else state.FollowLatest = false;
    return state.ScrollOffset;
  };
  return {
    get: (key) => ({ ...get(key) }),
    apply: (key, messages, maxScroll) => {
      const state = get(key);
      if (state.FollowLatest) { state.ScrollOffset = maxScroll; state.IsAtBottom = true;
        markViewed(state, messages); return maxScroll; }
      const offset = Math.min(state.ScrollOffset, maxScroll);
      state.IsAtBottom = offset >= maxScroll && maxScroll > 0;
      if (state.IsAtBottom) { state.FollowLatest = true; markViewed(state, messages); }
      else state.UnreadMessageCount = unread(state, messages);
      return offset;
    },
    scrollBy: (key, delta, maxScroll, messages) => {
      const state = get(key);
      return settle(state, Math.min(state.ScrollOffset, maxScroll) + delta, maxScroll, messages);
    },
    sync: (key, offset, maxScroll, messages) => settle(get(key), offset, maxScroll, messages),
    home: (key) => { const state = get(key); state.ScrollOffset = 0; state.FollowLatest = false;
      state.IsAtBottom = false; return 0; },
    end: (key, maxScroll, messages) => { const state = get(key); state.FollowLatest = true;
      state.IsAtBottom = true; state.ScrollOffset = maxScroll; markViewed(state, messages); return maxScroll; },
    follow: (key) => { get(key).FollowLatest = true; },
  };
};
