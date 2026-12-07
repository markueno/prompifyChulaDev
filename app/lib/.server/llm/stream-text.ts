import { convertToCoreMessages, streamText as _streamText, type Message } from 'ai';
import { MAX_TOKENS, type FileMap } from './constants';
import { getSystemPrompt } from '~/lib/common/prompts/prompts';
import { DEFAULT_MODEL, MODIFICATIONS_TAG_NAME, WORK_DIR } from '~/utils/constants';
import { DEFAULT_PROVIDER, PROVIDER_LIST } from '~/utils/constants.server';
import type { IProviderSetting } from '~/types/model';
import { PromptLibrary } from '~/lib/common/prompt-library';
import { allowedHTMLElements } from '~/utils/markdown';
import { LLMManager } from '~/lib/modules/llm/manager';
import { createScopedLogger } from '~/utils/logger';
import { createFilesContext, extractPropertiesFromMessage } from './utils';
import { getFilePaths } from './select-context';
import { getSchemaContext } from '~/lib/data-provision.server';
import { projectRelativePath, READ_ONLY_LIST_PATH, readOnlyMatcher } from '~/lib/read-only-files';

export type Messages = Message[];

export type StreamingOptions = Omit<Parameters<typeof _streamText>[0], 'model'>;

const logger = createScopedLogger('stream-text');

export async function streamText(props: {
  messages: Omit<Message, 'id'>[];
  env?: Env;
  options?: StreamingOptions;
  apiKeys?: Record<string, string>;
  files?: FileMap;
  providerSettings?: Record<string, IProviderSetting>;
  promptId?: string;
  customPrompt?: string;
  contextOptimization?: boolean;
  contextFiles?: FileMap;
  summary?: string;
  messageSliceId?: number;
  chatId?: string;
}) {
  const {
    messages,
    env: serverEnv,
    options,
    apiKeys,
    files,
    providerSettings,
    promptId,
    customPrompt,
    contextOptimization,
    contextFiles,
    summary,
    chatId,
  } = props;
  let currentModel = DEFAULT_MODEL;
  let currentProvider = DEFAULT_PROVIDER.name;
  let processedMessages = messages.map(message => {
    if (message.role === 'user') {
      const { model, provider, content } = extractPropertiesFromMessage(message);
      currentModel = model;
      currentProvider = provider;

      return { ...message, content };
    } else if (message.role == 'assistant') {
      let content = message.content;
      content = content.replace(/<div class=\\"__boltThought__\\">.*?<\/div>/s, '');
      content = content.replace(/<think>.*?<\/think>/s, '');

      return { ...message, content };
    }

    return message;
  });

  let provider = PROVIDER_LIST.find(p => p.name === currentProvider) || DEFAULT_PROVIDER;
  let staticModels = LLMManager.getInstance().getStaticModelListFromProvider(provider);
  let modelDetails = staticModels.find(m => m.name === currentModel);

  if (!modelDetails) {
    const matchingProvider = PROVIDER_LIST.find(p => (p.staticModels || []).some(m => m.name === currentModel));

    if (matchingProvider && matchingProvider.name !== provider.name) {
      logger.warn(
        `Provider mismatch detected. Requested provider=${provider.name}, model=${currentModel}, resolved provider=${matchingProvider.name}`
      );
      provider = matchingProvider;
      staticModels = LLMManager.getInstance().getStaticModelListFromProvider(provider);
      modelDetails = staticModels.find(m => m.name === currentModel);
    }
  }

  if (!modelDetails) {
    const modelsList = [
      ...(provider.staticModels || []),
      ...(await LLMManager.getInstance().getModelListFromProvider(provider, {
        apiKeys,
        providerSettings,
        serverEnv: serverEnv as any,
      })),
    ];

    if (!modelsList.length) {
      throw new Error(`No models found for provider ${provider.name}`);
    }

    modelDetails = modelsList.find(m => m.name === currentModel);

    if (!modelDetails) {
      // Fallback to first model
      logger.warn(
        `MODEL [${currentModel}] not found in provider [${provider.name}]. Falling back to first model. ${modelsList[0].name}`
      );
      modelDetails = modelsList[0];
    }
  }

  const dynamicMaxTokens = modelDetails && modelDetails.maxTokenAllowed ? modelDetails.maxTokenAllowed : MAX_TOKENS;

  let systemPrompt =
    PromptLibrary.getPropmtFromLibrary(promptId || 'default', {
      cwd: WORK_DIR,
      allowedHtmlElements: allowedHTMLElements,
      modificationTagName: MODIFICATIONS_TAG_NAME,
      customPrompt,
    }) ?? getSystemPrompt();

  // Inject the app's database schema so the AI knows what tables exist
  if (chatId) {
    const cfEnv = (serverEnv as unknown as Record<string, unknown>) ?? {};
    const schemaCtx = await getSchemaContext(chatId, cfEnv);

    if (schemaCtx) {
      systemPrompt = `${systemPrompt}\n\n${schemaCtx}`;
    }
  }

  if (files && contextFiles && contextOptimization) {
    const codeContext = createFilesContext(contextFiles, true);
    const filePaths = getFilePaths(files);

    /*
     * Name the files whose content was NOT given, so the model knows exactly which ones it must not
     * rewrite from memory (see the file-editing rules in the system prompt).
     */
    const relative = (path: string) => path.replace(/^\/home\/project-[^\/]+\//, '').replace(/^\//, '');
    const given = new Set(Object.keys(contextFiles).map(relative));
    const notGiven = filePaths.map(relative).filter(path => !given.has(path));

    // The template's read-only files (read-only-files.ts); the builder discards writes to them.
    const listEntry = Object.entries(files).find(([path]) => projectRelativePath(path) === READ_ONLY_LIST_PATH)?.[1];
    const isReadOnly = readOnlyMatcher(listEntry?.type === 'file' ? listEntry.content : undefined);
    const readOnly = filePaths.map(relative).filter(path => path !== READ_ONLY_LIST_PATH && isReadOnly(path));

    systemPrompt = `${systemPrompt}
Below are all the files present in the project:
---
${filePaths.join('\n')}
---

Below is the artifact containing the CURRENT content of the project's files (the context buffer). Each file in it is exactly what is on disk now.
CONTEXT BUFFER:
---
${codeContext}
---
${
  notGiven.length > 0
    ? `
Files whose content is NOT in the context buffer (you have not seen them; do not rewrite them from memory):
${notGiven.join('\n')}
`
    : ''
}${
      readOnly.length > 0
        ? `
READ-ONLY files (part of the template's stable core). Never write them: Prompify discards any write to them. To change behaviour, create a new file or change the files that use them:
${readOnly.join('\n')}
`
        : ''
    }`;

    if (summary) {
      systemPrompt = `${systemPrompt}
      below is the chat history till now
CHAT SUMMARY:
---
${props.summary}
---
`;

      if (props.messageSliceId) {
        processedMessages = processedMessages.slice(props.messageSliceId);
      } else {
        const lastMessage = processedMessages.pop();

        if (lastMessage) {
          processedMessages = [lastMessage];
        }
      }
    }
  }

  logger.info(`Sending llm call to ${provider.name} with model ${modelDetails.name}`);

  /*
   * Bound every LLM call so a stalled provider fails visibly instead of spinning the request
   * forever (the qwen3.7-max "invisible thinking" 20-min hang, EOD §4.5).
   *
   * Two limits, because one was not enough. The original single limit was a 3-minute cap on the
   * WHOLE call. That was fine while replies were capped at 8K tokens, but a full app is now one
   * reply of up to 32K tokens, which takes longer than 3 minutes to stream — so healthy
   * generations were cut off partway, silently, leaving the starter template's App.tsx in place
   * ("Start prompting (or editing) to see magic happen") with half the app's files written.
   *
   *  - Idle limit (LLM_STREAM_IDLE_TIMEOUT_MS, default 3 min): abort when NOTHING has arrived for
   *    that long. This is the stalled-provider guard, and it also covers a slow first token.
   *  - Total limit (LLM_STREAM_TIMEOUT_MS, default 20 min): a backstop so no call runs unbounded.
   *
   * Merged with any caller-supplied abort signal so a client cancel is not lost. abortSignal is
   * set AFTER `...options` so the merged signal always wins.
   */
  const envRecord = serverEnv as unknown as Record<string, unknown> | undefined;
  const readMs = (name: string, fallback: number) => {
    const configured = Number(envRecord?.[name] ?? process.env[name]);

    return Number.isFinite(configured) && configured > 0 ? configured : fallback;
  };
  const idleMs = readMs('LLM_STREAM_IDLE_TIMEOUT_MS', 180_000);
  const totalMs = readMs('LLM_STREAM_TIMEOUT_MS', 1_200_000);

  const timeoutController = new AbortController();
  const startedAt = Date.now();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const abortFor = (reason: string) => {
    // Logged here because an aborted stream otherwise ends without a trace in the server log.
    logger.error(
      `Aborting ${provider.name}/${modelDetails.name} after ${Math.round((Date.now() - startedAt) / 1000)}s: ${reason}`
    );
    timeoutController.abort(new Error(reason));
  };
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abortFor(`no output for ${Math.round(idleMs / 1000)}s`), idleMs);
  };
  const totalTimer = setTimeout(() => abortFor(`exceeded the ${Math.round(totalMs / 1000)}s total limit`), totalMs);
  const clearTimers = () => {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
  };

  armIdleTimer();

  const abortSignal = options?.abortSignal
    ? AbortSignal.any([options.abortSignal, timeoutController.signal])
    : timeoutController.signal;

  abortSignal.addEventListener('abort', clearTimers, { once: true });

  return await _streamText({
    model: provider.getModelInstance({
      model: modelDetails.name,
      serverEnv,
      apiKeys,
      providerSettings,
    }),
    system: systemPrompt,
    maxTokens: dynamicMaxTokens,
    messages: convertToCoreMessages(processedMessages as any),
    ...options,
    abortSignal,
    onChunk: event => {
      armIdleTimer();

      return options?.onChunk?.(event);
    },
    onFinish: event => {
      clearTimers();

      return options?.onFinish?.(event);
    },
    onError: event => {
      clearTimers();

      return options?.onError?.(event);
    },
  });
}
