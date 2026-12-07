/**
 * Takes the picture of the user's app that its project tile shows in the gallery.
 *
 * The preview runs on its own origin (*.webcontainer-api.io), so Prompify's page cannot photograph
 * it. A helper inside the app does it instead — `src/prompify-preview.ts` in every template, and
 * in other apps per the system prompt. This module asks that helper for a picture once the app
 * has settled, and stores what comes back. An app without the helper never answers, and its tile
 * keeps its icon.
 */
import { chatId } from '~/lib/snapshots/scheduleSnapshot';
import { streamingState } from '~/lib/stores/streaming';

// Long enough for the app to render and load its data after a (re)load or a generation.
const SETTLE_AFTER_LOAD_MS = 6000;
const SETTLE_AFTER_GENERATION_MS = 10000;

// A preview reloads often while someone works; one picture a minute is plenty for a tile.
const MIN_GAP_MS = 60_000;

// The preview may be hidden (code view) when asked; try again a few times, then wait for the next trigger.
const RETRY_MS = 30_000;
const MAX_RETRIES = 3;

// After the build check passes, give the dev server's reload a moment before looking.
const BLANK_CHECK_DELAY_MS = 3000;

type BlankReport = (errors: string) => void;

// Set while a preview frame is being watched; see requestBlankCheck.
let activeBlankCheck: ((onBlank: BlankReport) => void) | undefined;

/**
 * Asks the app in the preview whether its page shows anything; `onBlank` runs if it shows nothing
 * (no text, no image), with the page's recent errors. Called by the build check after a build
 * passes: compile errors are caught there, but a page that renders nothing (a component throwing,
 * a route matching nothing) only shows here. Apps without the helper never answer.
 */
export function requestBlankCheck(onBlank: BlankReport) {
  activeBlankCheck?.(onBlank);
}

/**
 * Starts asking the preview frame for pictures: after each load of the frame and after each
 * generation. Returns a function that stops it.
 */
export function watchPreviewThumbnails(frame: HTMLIFrameElement): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingId: string | undefined;
  let lastSavedAt = 0;
  let retries = 0;
  let onBlank: BlankReport | undefined;

  const ask = () => {
    timer = undefined;

    if (!chatId.get() || streamingState.get() || !frame.contentWindow) {
      return;
    }

    pendingId = Math.random().toString(36).slice(2);
    frame.contentWindow.postMessage({ type: 'prompify:capture', id: pendingId }, '*');
  };

  const schedule = (delay: number, force: boolean) => {
    if (!force && Date.now() - lastSavedAt < MIN_GAP_MS) {
      return;
    }

    clearTimeout(timer);
    timer = setTimeout(ask, delay);
  };

  const onMessage = async (event: MessageEvent) => {
    const data = event.data as {
      type?: string;
      id?: string;
      image?: string;
      error?: string;
      blank?: string;
      errors?: string;
    } | null;

    if (event.source !== frame.contentWindow || data?.type !== 'prompify:thumbnail' || data.id !== pendingId) {
      return;
    }

    pendingId = undefined;

    // A blank page is never stored as the tile's picture; report it when the build check asked.
    if (data.blank === 'true') {
      onBlank?.(data.errors ?? '');
      onBlank = undefined;

      return;
    }

    if (data.error !== 'hidden') {
      onBlank = undefined;
    }

    const id = chatId.get();

    if (!data.image || !id) {
      if (retries < MAX_RETRIES) {
        retries++;
        schedule(RETRY_MS, true);
      }

      return;
    }

    retries = 0;

    try {
      const res = await fetch(`/api/chats/${encodeURIComponent(id)}/thumbnail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: data.image }),
      });

      if (res.ok) {
        lastSavedAt = Date.now();
      }
    } catch {
      // A missed picture only means the tile keeps its old one; the next load or generation tries again.
    }
  };

  const onLoad = () => {
    retries = 0;
    schedule(SETTLE_AFTER_LOAD_MS, false);
  };

  let wasStreaming = streamingState.get();
  const stopStreamingWatch = streamingState.subscribe(streaming => {
    if (wasStreaming && !streaming) {
      retries = 0;
      schedule(SETTLE_AFTER_GENERATION_MS, true);
    }

    wasStreaming = streaming;
  });

  frame.addEventListener('load', onLoad);
  window.addEventListener('message', onMessage);

  const blankCheck = (report: BlankReport) => {
    onBlank = report;
    retries = 0;
    schedule(BLANK_CHECK_DELAY_MS, true);
  };
  activeBlankCheck = blankCheck;

  return () => {
    if (activeBlankCheck === blankCheck) {
      activeBlankCheck = undefined;
    }

    clearTimeout(timer);
    stopStreamingWatch();
    frame.removeEventListener('load', onLoad);
    window.removeEventListener('message', onMessage);
  };
}
