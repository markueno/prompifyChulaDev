/**
 * Guard against one project's state leaking into the next.
 *
 * The builder's state lives in module-level stores that outlive a route change: the chat id, the
 * project name (`description`), the workbench files and the WebContainer itself. Only a full page
 * load resets them. When the builder was reached by an in-app link instead (the header logo,
 * "Back to app", a project link on Overview), the new project inherited the previous one: its
 * name, its chat id (so the new conversation was saved into the old project's record) and its
 * files, which were sent to the AI with every prompt. Seen 2026-12-15: a fresh "startup landing
 * page" came out titled "Golden Age Foundation — Project Cost Planner", and the AI tried to read
 * files from an unrelated older project.
 *
 * Resetting the stores in place was tried before and raced the first prompt's file writes (see
 * the new-chat branch of useChatHistory), so the guard reloads the page instead: the URL already
 * points at the target, and a fresh load is exactly what "Start new chat" does.
 */

/** The chat this page has hosted; null until the builder first renders in this page load. */
let hostedChatKey: string | null = null;

/**
 * Decide whether the builder must reload before showing `nextKey` ('' for a new chat, otherwise
 * the chat id or url id from the route).
 *
 * Reloads only when the route moved to a DIFFERENT chat than this page load has already shown and
 * something from that chat is still held. Re-runs for the same route (a search-param change, the
 * user loading in) never reload, and neither does the new-chat flow: it switches its URL with
 * history.replaceState, which the router does not see, so the route key stays ''.
 */
export function shouldReloadForChatChange(
  previousKey: string | null,
  nextKey: string,
  holdsPreviousState: boolean
): boolean {
  if (previousKey === null || previousKey === nextKey) {
    return false;
  }

  return holdsPreviousState;
}

/**
 * Record that the builder is showing `nextKey` and report whether the page must reload first.
 * When it returns true the caller should stop and call `window.location.reload()`.
 */
export function enterChatRoute(nextKey: string, holdsPreviousState: boolean): boolean {
  const reload = shouldReloadForChatChange(hostedChatKey, nextKey, holdsPreviousState);

  hostedChatKey = nextKey;

  return reload;
}

/** Test-only: forget which chat this page load has shown. */
export function resetHostedChatKeyForTests(): void {
  hostedChatKey = null;
}
