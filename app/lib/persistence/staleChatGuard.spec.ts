import { beforeEach, describe, expect, it } from 'vitest';
import { enterChatRoute, resetHostedChatKeyForTests, shouldReloadForChatChange } from './staleChatGuard';

describe('shouldReloadForChatChange', () => {
  it('never reloads on the first builder render of a page load', () => {
    expect(shouldReloadForChatChange(null, '', true)).toBe(false);
    expect(shouldReloadForChatChange(null, 'abc', true)).toBe(false);
  });

  it('does not reload when the route is the same chat', () => {
    expect(shouldReloadForChatChange('abc', 'abc', true)).toBe(false);
    expect(shouldReloadForChatChange('', '', true)).toBe(false);
  });

  it('reloads when moving to another chat while the old one is still held', () => {
    expect(shouldReloadForChatChange('golden-age', '', true)).toBe(true);
    expect(shouldReloadForChatChange('', 'other', true)).toBe(true);
    expect(shouldReloadForChatChange('a', 'b', true)).toBe(true);
  });

  it('does not reload when nothing from the previous chat is held', () => {
    expect(shouldReloadForChatChange('a', 'b', false)).toBe(false);
  });
});

describe('enterChatRoute', () => {
  beforeEach(() => resetHostedChatKeyForTests());

  it('lets a new chat keep re-rendering while it builds', () => {
    expect(enterChatRoute('', false)).toBe(false);

    // The first prompt gives the chat an id and files; the route key stays '' (replaceState).
    expect(enterChatRoute('', true)).toBe(false);
    expect(enterChatRoute('', true)).toBe(false);
  });

  it('reloads when an in-app link opens the builder for a new project from an old one', () => {
    expect(enterChatRoute('golden-age', false)).toBe(false);
    expect(enterChatRoute('', true)).toBe(true);
  });
});
