import { useLoaderData, useNavigate, useSearchParams } from '@remix-run/react';
import { useState, useEffect, useMemo, useRef } from 'react';
import { atom } from 'nanostores';
import type { Message } from 'ai';
import { toast } from 'react-toastify';
import { workbenchStore } from '~/lib/stores/workbench';
import { UNWRAPPED_ARTIFACT_PREFIX } from '~/lib/runtime/message-parser';
import { logStore } from '~/lib/stores/logs';
import {
  getMessages,
  getNextId,
  getUrlId,
  setMessages,
  duplicateChat,
  createChatFromMessages,
  queueChatWrite,
  type IChatMetadata,
} from './db';
import { loadSnapshot, loadSnapshotVersion } from '~/lib/snapshots/loadSnapshot';
import { buildProjectChatPath, DEFAULT_PROJECT_ID, resolveProjectIdFromPathname } from '~/utils/chatRoutes';
import {
  db,
  snapshotsEnabled,
  chatId,
  description,
  scheduleSnapshotSave,
  refreshSnapshotCache,
  ensureChatIdForSave,
} from '~/lib/snapshots/scheduleSnapshot';
import { MODEL_REGEX, PROVIDER_REGEX } from '~/utils/constants';
import { enterChatRoute } from './staleChatGuard';
import { trace, traceStart } from '~/lib/diagnostics/clientTrace';

/*
 * Re-export so the `persistence/index.ts` barrel and direct imports from
 * `useChatHistory` continue to resolve these shared atoms.
 */
export { db, chatId, description };

export interface ChatHistoryItem {
  id: string;
  urlId?: string;
  /** Who created it. Workspace listings are shared, so this is what says which are yours. */
  ownerId?: string;
  description?: string;
  messages: Message[];
  timestamp: string;
  metadata?: IChatMetadata;
  /** When the gallery picture of the app was taken (server listings only); absent when there is none. */
  thumbnailAt?: string;
}

/**
 * Day 19 — extract a per-version label from the last USER message's text content, stripping
 * the leading `[Model: ...]` / `[Provider: ...]` prefixes that bolt.diy injects (mirrors the
 * server-side extractPropertiesFromMessage strip, but client-safe). Truncates to ~60 chars.
 * Returns undefined when there is no usable user prompt (e.g. manual saves).
 */
function labelFromMessages(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.role !== 'user') {
      continue;
    }

    const raw = Array.isArray(msg.content)
      ? (msg.content.find(part => part.type === 'text')?.text ?? '')
      : typeof msg.content === 'string'
        ? msg.content
        : '';

    if (!raw) {
      continue;
    }

    const cleaned = raw.replace(MODEL_REGEX, '').replace(PROVIDER_REGEX, '').trim();

    if (!cleaned) {
      continue;
    }

    // Collapse newlines/extra whitespace for a single-line label.
    const singleLine = cleaned.replace(/\s+/g, ' ').slice(0, 60);

    return singleLine || undefined;
  }

  return undefined;
}

/**
 * Day 9b — restore a chat's codebase from its latest snapshot, then mount it into the
 * WebContainer and flag the workbench so historical FILE-write replay is suppressed. Returns
 * true on a successful mount (caller suppresses nothing extra — the guard handles it), false
 * when there is no snapshot or any step fails, in which case the caller falls through to the
 * existing message-replay path (Tier 3). Best-effort and fully isolated: a restore failure
 * must never break chat loading. Must run BEFORE setInitialMessages so the mount + guard are
 * in place before the Chat component replays messages.
 */
/**
 * Day 17 — restore the codebase state mapped to a rewind target. Snapshot versions record the
 * message they were saved after (message_id), so the newest version belonging to any KEPT
 * message is exactly the codebase state at the rewind point. Returns false (→ fall back to
 * message replay) when no mapped version exists — e.g. history from before Day 17.
 */
async function restoreSnapshotForRewind(id: string, keptMessages: Message[]): Promise<boolean> {
  try {
    const res = await fetch(`/api/chats/${id}/versions`);

    if (!res.ok) {
      return false;
    }

    const { versions } = (await res.json()) as {
      versions: { versionNumber: number; messageId: string | null }[];
    };

    const keptIds = new Set(keptMessages.map(m => m.id));

    // List is newest-first, so the first hit is the latest state within the kept range.
    const match = versions.find(v => v.messageId !== null && keptIds.has(v.messageId));

    if (!match) {
      return false;
    }

    const snapshot = await loadSnapshotVersion(id, match.versionNumber);

    if (!snapshot) {
      return false;
    }

    await workbenchStore.mountSnapshot(snapshot.files);
    workbenchStore.setRestoredFromSnapshot(true);

    return true;
  } catch (error) {
    console.warn('Rewind snapshot restore failed (falling back to message replay):', error);
    return false;
  }
}

async function restoreCodebaseSnapshot(id: string): Promise<boolean> {
  const done = traceStart('snapshot-restore');

  try {
    const snapshot = await loadSnapshot(id);

    if (!snapshot) {
      done('not restored: replaying messages instead');
      return false; // no snapshot (never saved, or unreachable) — fall back to message replay
    }

    await workbenchStore.mountSnapshot(snapshot.files);
    workbenchStore.setRestoredFromSnapshot(true);
    done(`mounted ${Object.keys(snapshot.files).length} files`);

    return true;
  } catch (error) {
    done(`failed: ${error instanceof Error ? error.message : String(error)}`);
    console.warn('Snapshot restore failed (falling back to message replay):', error);

    return false;
  }
}

/** Set by the server on a reply it saved because the browser could not (saveReplyIfMissing). */
const RECOVERED_MARK = 'server-recovered';

// How many times this page load started loading a chat (see the chat-load trace).
let loadChatRuns = 0;

const isRecovered = (m: Message) => Array.isArray(m.annotations) && m.annotations.includes(RECOVERED_MARK);

/*
 * Messages whose actions count as already applied when a chat is reopened. A server-recovered reply
 * never ran in the browser, so the files snapshot predates it: leave it out so its file actions run.
 */
const replayedIds = (messages: Message[]) => messages.filter(m => !isRecovered(m)).map(m => m.id);

// Drop the mark once the reply is in the browser, so the browser's next save stores it as a normal reply.
const withoutRecoveredMark = (messages: Message[]) =>
  messages.map(m => (isRecovered(m) ? { ...m, annotations: m.annotations!.filter(a => a !== RECOVERED_MARK) } : m));

const contentLength = (m: Message | undefined) =>
  typeof m?.content === 'string' ? m.content.length : JSON.stringify(m?.content ?? '').length;

/**
 * Returns the server's copy of a chat when it holds more than this browser's IndexedDB copy, which
 * happens when the server kept a reply the browser never saved. Any failure keeps the local copy.
 */
async function preferNewerServerCopy(
  database: IDBDatabase,
  id: string,
  projectId: string,
  local: ChatHistoryItem
): Promise<ChatHistoryItem> {
  try {
    const res = await fetch(`/api/chat/${id}?projectId=${encodeURIComponent(projectId)}`, {
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return local;
    }

    const { chat } = (await res.json()) as { chat?: any };
    const remote: Message[] = Array.isArray(chat?.messages) ? chat.messages : [];
    const remoteLast = remote[remote.length - 1];
    const ahead =
      remote.length > local.messages.length ||
      (remote.length === local.messages.length &&
        !!remoteLast &&
        isRecovered(remoteLast) &&
        contentLength(remoteLast) > contentLength(local.messages[local.messages.length - 1]));

    if (!ahead) {
      return local;
    }

    await setMessages(database, chat.id, remote, chat.url_id, chat.description, undefined, chat.metadata);

    return {
      ...local,
      id: chat.id,
      urlId: chat.url_id,
      description: chat.description,
      messages: remote,
      metadata: chat.metadata,
    };
  } catch {
    return local;
  }
}

export const chatMetadata = atom<IChatMetadata | undefined>(undefined);

const persistenceEnabled = !import.meta.env.VITE_DISABLE_PERSISTENCE;

export interface UseChatHistoryOptions {
  /*
   * Load the chat of the current route (mount its snapshot, set the stores, hand its messages to the
   * chat). Only the chat itself may do that. The sidebar also used this hook (for duplicate / export)
   * and loaded the chat a second time 0.2 s after the first: its load switched the "old file writes
   * are skipped" flag off again, so every reopen re-wrote all files one by one (~57 s, production
   * trace 2026-12-17).
   */
  load?: boolean;
}

export function useChatHistory({ load = true }: UseChatHistoryOptions = {}) {
  // Local ref for TypeScript narrowing (module-level const imports aren't narrowed)
  const _hookDb = db;

  const navigate = useNavigate();
  const { id: mixedId, user, projectId } = useLoaderData<{ id?: string; projectId?: string; user?: any }>();
  const [searchParams] = useSearchParams();
  const activeProjectId = useMemo(() => {
    if (projectId) {
      return projectId;
    }

    if (typeof window !== 'undefined') {
      return resolveProjectIdFromPathname(window.location.pathname) || DEFAULT_PROJECT_ID;
    }

    return DEFAULT_PROJECT_ID;
  }, [projectId]);

  const [initialMessages, setInitialMessages] = useState<Message[]>([]);
  const [ready, setReady] = useState<boolean>(false);
  const [urlId, setUrlId] = useState<string | undefined>();
  const activeRef = useRef(true);

  /*
   * Phase 0 (perf): throttle heavy persistence during streaming. processSampledMessages
   * fires storeMessageHistory ~every 50ms; without throttling it JSON.stringifies the full
   * messages array (hundreds-of-KB with file bodies) 20×/sec, freezing the page + flooding
   * the server. See storeMessageHistory for the gate.
   */
  const lastPersistAtRef = useRef(0);

  /*
   * What was last persisted. Outside streaming there was no throttle at all, so anything that
   * re-fired storeMessageHistory with the same chat (seen in prod 2026-11-13: ~30 POST /api/chats
   * per second from one stuck tab) re-serialised and re-saved identical content until the page
   * froze. Saving an unchanged chat is never useful, so it is skipped.
   */
  const lastPersistSignatureRef = useRef('');

  useEffect(() => {
    if (!load) {
      return undefined;
    }

    activeRef.current = true;

    /*
     * A different chat than this page load has shown, reached without a page load: the stores still
     * hold the previous project (its name, chat id and files). Reload so nothing carries over; the
     * URL already points at the target. See staleChatGuard.ts.
     */
    const holdsPreviousState =
      !!chatId.get() || !!description.get() || Object.keys(workbenchStore.files.get()).length > 0;

    if (enterChatRoute(mixedId ?? '', holdsPreviousState)) {
      window.location.reload();
      return undefined;
    }

    // Local ref for TypeScript narrowing — module-level const imports aren't narrowed.
    const _db = db;

    if (!_db) {
      setReady(true);

      if (persistenceEnabled) {
        const error = new Error('Chat persistence is unavailable');
        logStore.logError('Chat persistence initialization failed', error);
        toast.error('Chat persistence is unavailable');
      }

      return;
    }

    if (mixedId) {
      const loadChat = async () => {
        try {
          if (!activeRef.current) {
            return;
          }

          // Which loads overlap (this effect re-runs when e.g. the signed-in user becomes known).
          loadChatRuns += 1;
          trace('chat-load', `run ${loadChatRuns}: user ${user?.id ? 'known' : 'not known yet'}`);

          // Day 9b — clear any restore flag from a previously-loaded chat before this load.
          if (snapshotsEnabled) {
            workbenchStore.setRestoredFromSnapshot(false);
          }

          let storedMessages = await getMessages(_db, mixedId);

          /*
           * The server may hold a reply this browser never saved (the tab slept or closed while the
           * AI was writing; see saveReplyIfMissing). Prefer the server's copy when it is ahead.
           */
          if (storedMessages && storedMessages.messages.length > 0 && user?.id) {
            storedMessages = await preferNewerServerCopy(_db, mixedId, activeProjectId, storedMessages);
          }

          if (!activeRef.current) {
            return;
          }

          if (storedMessages && storedMessages.messages.length > 0) {
            const rewindId = searchParams.get('rewindTo');
            const filteredMessages = rewindId
              ? storedMessages.messages.slice(0, storedMessages.messages.findIndex(m => m.id === rewindId) + 1)
              : storedMessages.messages;

            /*
             * Day 9b — restore + mount the codebase snapshot BEFORE messages are set, so the
             * mount and the file-replay guard are in place before the Chat component replays.
             * Day 17 — a rewind restores the version MAPPED to the rewind point (exact state,
             * fresh container from the full-page rewind reload); if no mapping exists it
             * falls back to replaying the kept messages, as before.
             */
            if (snapshotsEnabled) {
              if (rewindId) {
                await restoreSnapshotForRewind(storedMessages.id, filteredMessages);
              } else {
                await restoreCodebaseSnapshot(storedMessages.id);
              }
            }

            if (!activeRef.current) {
              return;
            }

            /*
             * Day 9b fix — arm the reloaded-messages set SYNCHRONOUSLY before the messages
             * render. The Chat component's useEffect (Chat.client.tsx) also sets this, but
             * React runs child effects before parent effects, so ChatImpl can start replaying
             * historical actions before that effect fires — letting early FILE writes race the
             * snapshot mount (observed: template files overwrote restored files
             * nondeterministically). Arming here closes that window; the useEffect stays as a
             * safety net for subsequent message updates.
             */
            workbenchStore.setReloadedMessages(replayedIds(filteredMessages));

            setInitialMessages(withoutRecoveredMark(filteredMessages));
            setUrlId(storedMessages.urlId);
            description.set(storedMessages.description);
            chatId.set(storedMessages.id);
            chatMetadata.set(storedMessages.metadata);
          } else if (user?.id) {
            const res = await fetch(`/api/chat/${mixedId}?projectId=${encodeURIComponent(activeProjectId)}`);

            if (res.ok) {
              const responseData = (await res.json()) as { chat?: any };
              const { chat } = responseData;

              if (chat?.messages?.length > 0) {
                const rewindId = searchParams.get('rewindTo');
                const filteredMessages = rewindId
                  ? chat.messages.slice(0, chat.messages.findIndex((m: any) => m.id === rewindId) + 1)
                  : chat.messages;

                /*
                 * Day 9b — restore from snapshot before setting messages (same as the
                 * IndexedDB path above). Day 17 — rewinds restore the mapped version.
                 */
                if (snapshotsEnabled) {
                  if (rewindId) {
                    await restoreSnapshotForRewind(chat.id, filteredMessages);
                  } else {
                    await restoreCodebaseSnapshot(chat.id);
                  }
                }

                if (!activeRef.current) {
                  return;
                }

                // Day 9b fix — same synchronous guard arming as the IndexedDB path above.
                workbenchStore.setReloadedMessages(replayedIds(filteredMessages));

                setInitialMessages(withoutRecoveredMark(filteredMessages));
                setUrlId(chat.url_id);
                description.set(chat.description);
                chatId.set(chat.id);
                chatMetadata.set(chat.metadata);

                if (_db) {
                  await setMessages(
                    _db,
                    chat.id,
                    chat.messages,
                    chat.url_id,
                    chat.description,
                    undefined,
                    chat.metadata
                  );
                }
              } else {
                /*
                 * No messages on the server. A snapshot may still exist locally (e.g. an
                 * edit-only chat saved before the first AI response — the fc60c0b chatId-race
                 * fix writes the snapshot but no chat record). Restore it instead of bouncing
                 * home and losing the user's work.
                 */
                let restored = false;

                if (snapshotsEnabled) {
                  const restoreId = chat?.id ?? mixedId;
                  restored = await restoreCodebaseSnapshot(restoreId);
                }

                if (restored) {
                  if (chat) {
                    setUrlId(chat.url_id);
                    description.set(chat.description);
                    chatId.set(chat.id);
                    chatMetadata.set(chat.metadata);
                  } else {
                    chatId.set(mixedId);
                  }
                } else {
                  navigate('/', { replace: true });
                }
              }
            } else {
              /*
               * Server unreachable / error. Try the local IndexedDB snapshot before
               * giving up — the optimistic Tier-1 cache may have the latest files even
               * when the server is down.
               */
              let restored = false;

              if (snapshotsEnabled) {
                restored = await restoreCodebaseSnapshot(mixedId);
              }

              if (restored) {
                chatId.set(mixedId);
              } else {
                navigate('/', { replace: true });
              }
            }
          } else {
            navigate('/', { replace: true });
          }
        } catch (error) {
          logStore.logError('Failed to load chat messages', error);
          toast.error(
            typeof error === 'object' && error && 'message' in error
              ? String((error as Error).message)
              : 'Failed to load chat'
          );
        } finally {
          if (activeRef.current) {
            setReady(true);
          }
        }
      };
      loadChat();
    } else {
      /*
       * New chat — nothing to load. "Start new chat" is a hard <a> navigation (full page
       * load), which already resets chatId, the workbench stores, and the WebContainer
       * itself, so no manual reset is needed here. (A previous in-effect reset wiped the
       * container workdir asynchronously and could race the first prompt's file writes.)
       * The previous chat's snapshots are saved incrementally by storeMessageHistory /
       * scheduleSnapshotSave during the chat itself.
       */
      setReady(true);
    }

    return () => {
      activeRef.current = false;
    };
  }, [load, activeProjectId, mixedId, user?.id, searchParams, navigate]);

  /*
   * Delegates to the shared single-flight allocator so a concurrent workbench save
   * (scheduleSnapshotSave) and a message send cannot allocate two different chat ids.
   */
  const ensureChatId = (): Promise<string | undefined> => ensureChatIdForSave(activeProjectId);

  return {
    ready: !mixedId || ready,
    initialMessages,
    ensureChatId,
    updateChatMestaData: async (metadata: IChatMetadata) => {
      const id = chatId.get();

      if (!_hookDb || !id) {
        return;
      }

      try {
        await setMessages(_hookDb, id, initialMessages, urlId, description.get(), undefined, metadata);
        chatMetadata.set(metadata);
      } catch (error) {
        toast.error('Failed to update chat metadata');
        console.error(error);
      }
    },
    storeMessageHistory: async (messages: Message[], isLoading: boolean = false) => {
      if (!_hookDb || messages.length === 0) {
        return;
      }

      const { firstArtifact } = workbenchStore;

      if (!urlId && firstArtifact?.id) {
        const urlId = await getUrlId(_hookDb, firstArtifact.id);

        navigateChat(urlId, activeProjectId);
        setUrlId(urlId);
      }

      /*
       * Name the project after the app, not after the file import that precedes it. A project
       * started from a template opens with an "imported-files" artifact ("Importing Starter
       * Files"), and naming from the first artifact gave nearly every project that same title.
       * Prefer the first artifact that is not an import; the import's title is only a placeholder
       * and is replaced once the app's own artifact arrives. A name the user chose is neither
       * empty nor the placeholder, so it is never touched.
       */
      const artifactsById = workbenchStore.artifacts.get();
      const appArtifact = workbenchStore.artifactIdList
        .map(artifactId => artifactsById[artifactId])
        // Cards made for actions the AI wrote without a <boltArtifact> carry no real app name.
        .find(
          artifact =>
            artifact?.title && artifact.id !== 'imported-files' && !artifact.id.startsWith(UNWRAPPED_ARTIFACT_PREFIX)
        );
      const placeholderTitle = firstArtifact?.id === 'imported-files' ? firstArtifact.title : undefined;
      const currentDescription = description.get();

      if (appArtifact?.title && (!currentDescription || currentDescription === placeholderTitle)) {
        description.set(appArtifact.title);
      } else if (!currentDescription && firstArtifact?.title) {
        description.set(firstArtifact.title);
      }

      if (initialMessages.length === 0 && !chatId.get()) {
        const nextId = await getNextId(_hookDb);

        chatId.set(nextId);

        if (!urlId) {
          navigateChat(nextId, activeProjectId);
        }
      }

      /*
       * Phase 0 (perf): throttle the heavy persistence (IDB write + /api/chats POST +
       * snapshot cache refresh) while streaming. JSON.stringify of the full messages array
       * (which grows into hundreds-of-KB with file bodies) 20×/sec froze the page + flooded
       * the server. Throttle to every 2s while isLoading; always persist at turn end
       * (!isLoading). The cheap chatId/description setup above runs every call (unthrottled)
       * so a new chat's id is still allocated immediately.
       */
      const now = Date.now();
      const lastMessage = messages[messages.length - 1];
      const lastContentLength =
        typeof lastMessage?.content === 'string'
          ? lastMessage.content.length
          : JSON.stringify(lastMessage?.content ?? '').length;
      const persistSignature = [
        chatId.get(),
        urlId,
        messages.length,
        lastMessage?.id,
        lastContentLength,
        description.get(),
        JSON.stringify(chatMetadata.get() ?? null),
      ].join('|');
      const unchanged = persistSignature === lastPersistSignatureRef.current;

      const shouldPersist = isLoading ? now - lastPersistAtRef.current >= 2000 : !unchanged;

      if (shouldPersist) {
        lastPersistAtRef.current = now;
        lastPersistSignatureRef.current = persistSignature;
      }

      // Save to IndexedDB (existing functionality) — throttled during streaming.
      if (shouldPersist) {
        await setMessages(
          _hookDb,
          chatId.get() as string,
          messages,
          urlId,
          description.get(),
          undefined,
          chatMetadata.get()
        );
      }

      /*
       * Also save to PostgreSQL — this is what makes history follow the user across devices.
       * A failure here used to be swallowed with a console.warn, so a chat could end up existing
       * only in this browser's IndexedDB and be invisible everywhere else. Failures are now queued
       * in the offline outbox and replayed by drainQueue on reconnect.
       */
      if (shouldPersist && user?.id) {
        const chatData = {
          id: chatId.get() as string,
          url_id: urlId,
          projectId: activeProjectId,
          description: description.get(),
          messages,
          metadata: chatMetadata.get(),
        };

        try {
          const response = await fetch('/api/chats', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(chatData),
          });

          /*
           * Only transient failures are worth queueing. A 401/403 means the session is gone —
           * replaying it can never succeed, it just burns retries and fills the outbox until the
           * user logs in again (at which point the chat is saved by the normal path anyway).
           */
          if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
              console.warn('Not saving chat to PostgreSQL — session is no longer valid. Sign in again.');
            } else {
              console.warn('Failed to save chat to PostgreSQL, queueing for retry:', response.statusText);
              await queueChatWrite(_hookDb, chatData.id, chatData).catch(() => undefined);
            }
          }
        } catch (error) {
          // Network-level failure (offline, DNS, aborted) — genuinely worth replaying.
          console.warn('Error saving chat to PostgreSQL, queueing for retry:', error);
          await queueChatWrite(_hookDb, chatData.id, chatData).catch(() => undefined);
        }
      }

      /*
       * Day 9a — snapshot save (flag-gated, debounced, best-effort).
       * Day 17 — record the last message id so the version maps to this point in the chat.
       * Day 19 — pass the triggering user prompt (stripped of [Model:]/[Provider:] prefixes,
       * truncated) as the per-version label so the version name reflects WHAT changed rather
       * than the chat title (Fix B).
       *
       * Day 20 — coalesce to ONE version per AI turn. While streaming, storeMessageHistory is
       * re-invoked every ~50ms by processSampledMessages; previously each call re-armed the 3s
       * debounce, which fired once per >3s quiet gap during generation → ~10 versions per turn.
       * Now: while streaming, only refresh the optimistic IndexedDB cache (no version row, no
       * server round-trip — keeps refresh-restore working). At turn end (isLoading=false) we
       * fire scheduleSnapshotSave ONCE; the 3s trailing debounce then fires a single time,
       * giving the action-runner queue time to flush the last file writes. buildSnapshot
       * excludes node_modules, so a trailing shell action never leaves the manifest incomplete.
       * The server no-op guard (Day 19) then skips the turn-end save for question-only turns.
       */
      if (user?.id) {
        if (isLoading) {
          /*
           * Phase 0 (perf): throttle the streaming snapshot cache refresh (it re-hashes all
           * files) to the same cadence as persistence; the turn-end save below runs always.
           */
          if (shouldPersist) {
            refreshSnapshotCache(workbenchStore.files.get(), chatId.get()).catch(error =>
              console.warn('Streaming snapshot cache refresh failed:', error)
            );
          }
        } else {
          scheduleSnapshotSave(
            workbenchStore.files.get(),
            chatId.get(),
            messages[messages.length - 1]?.id,
            false,
            labelFromMessages(messages)
          );
        }
      }
    },
    duplicateCurrentChat: async (listItemId: string) => {
      if (!_hookDb || (!mixedId && !listItemId)) {
        return;
      }

      try {
        const newId = await duplicateChat(_hookDb, mixedId || listItemId);
        navigate(buildProjectChatPath(activeProjectId, newId));
        toast.success('Chat duplicated successfully');
      } catch (error) {
        toast.error('Failed to duplicate chat');
        console.log(error);
      }
    },
    importChat: async (description: string, messages: Message[], metadata?: IChatMetadata) => {
      if (!_hookDb) {
        return;
      }

      try {
        const newId = await createChatFromMessages(_hookDb, description, messages, metadata);
        window.location.href = buildProjectChatPath(activeProjectId, newId);
        toast.success('Chat imported successfully');
      } catch (error) {
        if (error instanceof Error) {
          toast.error('Failed to import chat: ' + error.message);
        } else {
          toast.error('Failed to import chat');
        }
      }
    },
    exportChat: async (id = urlId) => {
      if (!_hookDb || !id) {
        return;
      }

      const chat = await getMessages(_hookDb, id);
      const chatData = {
        messages: chat.messages,
        description: chat.description,
        exportDate: new Date().toISOString(),
      };

      const blob = new Blob([JSON.stringify(chatData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chat-${new Date().toISOString()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    },
  };
}

function navigateChat(nextId: string, projectId: string) {
  /**
   * FIXME: Using the intended navigate function causes a rerender for <Chat /> that breaks the app.
   *
   * `navigate(buildProjectChatPath(projectId, nextId), { replace: true });`
   */
  const url = new URL(window.location.href);
  url.pathname = buildProjectChatPath(projectId, nextId);

  window.history.replaceState({}, '', url);
}
