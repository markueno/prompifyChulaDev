import { generateText, type CoreTool, type GenerateTextResult, type Message } from 'ai';
import ignore from 'ignore';
import type { IProviderSetting } from '~/types/model';
import { IGNORE_PATTERNS, type FileMap } from './constants';
import { DEFAULT_MODEL } from '~/utils/constants';
import { DEFAULT_PROVIDER, PROVIDER_LIST } from '~/utils/constants.server';
import { extractCurrentContext, extractPropertiesFromMessage, simplifyBoltActions } from './utils';
import { createScopedLogger } from '~/utils/logger';
import { LLMManager } from '~/lib/modules/llm/manager';

// Common patterns to ignore, similar to .gitignore

const ig = ignore().add(IGNORE_PATTERNS);
const logger = createScopedLogger('select-context');

/*
 * How much of the project's code the AI is given, in characters (~4 per token, so ~50k tokens).
 *
 * This used to be 5 files chosen by a pre-pass. A template app has 80+ files, so most changes
 * touched files the AI had never seen; it rewrote them from memory and broke the app (removed
 * exports other files import, changed component props). Now the whole project goes in when it
 * fits (Helpdesk, Appointments, Landing and Warehouse do; Projects and CRM are larger); larger
 * projects get the pre-pass's picks first and as many other files as still fit.
 */
export const CODE_CONTEXT_BUDGET_CHARS = 200_000;

/*
 * Not code the AI needs to read: assets, licences, source maps, docs, and the template's .bolt/
 * notes (the template instructions already reach the AI in the prompt). node_modules, lock files
 * and build output are in IGNORE_PATTERNS.
 */
const NOT_CONTEXT =
  /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|eot|mp3|mp4|webm|pdf|zip|map|md)$|(^|\/)(LICENSE|LICENCE)(\.\w+)?$|^\.bolt\//i;

const relativePathOf = (path: string) => path.replace(/^\/home\/project-[^\/]+\//, '').replace(/^\//, '');

/** The project's readable code files, keyed by relative path. */
function codeFiles(files: FileMap): Map<string, string> {
  const result = new Map<string, string>();

  for (const path of getFilePaths(files)) {
    const dirent = files[path];
    const rel = relativePathOf(path);

    if (dirent?.type !== 'file' || dirent.isBinary || NOT_CONTEXT.test(rel)) {
      continue;
    }

    result.set(rel, dirent.content);
  }

  return result;
}

/**
 * Fills the budget: the given files first (in order, skipping any that no longer fit), then the
 * rest smallest-first, so as many files as possible are seen in full.
 */
function fillBudget(code: Map<string, string>, first: string[]): FileMap {
  const chosen: FileMap = {};
  let used = 0;
  const rest = [...code.keys()]
    .filter(p => !first.includes(p))
    .sort((a, b) => code.get(a)!.length - code.get(b)!.length);

  for (const rel of [...first.filter(p => code.has(p)), ...rest]) {
    const content = code.get(rel)!;

    if (used + content.length > CODE_CONTEXT_BUDGET_CHARS) {
      continue;
    }

    used += content.length;
    chosen[rel] = { type: 'file', content, isBinary: false };
  }

  /*
   * Hand the files over in path order, not priority order. The model does not care, but DeepSeek
   * bills a request's leading part at a fraction of the price when it repeats the previous
   * request's start (prompt cache). With a fixed order, every file up to the first changed one is
   * that repeated start; with priority order the picks moved to the front on every message.
   */
  return Object.fromEntries(
    Object.keys(chosen)
      .sort()
      .map(rel => [rel, chosen[rel]])
  );
}

export async function selectContext(props: {
  messages: Message[];
  env?: Env;
  apiKeys?: Record<string, string>;
  files: FileMap;
  providerSettings?: Record<string, IProviderSetting>;
  promptId?: string;
  contextOptimization?: boolean;
  summary: string;
  onFinish?: (resp: GenerateTextResult<Record<string, CoreTool<any, any>>, never>) => void;
}) {
  const { messages, env: serverEnv, apiKeys, files, providerSettings, summary, onFinish } = props;
  let currentModel = DEFAULT_MODEL;
  let currentProvider = DEFAULT_PROVIDER.name;
  const processedMessages = messages.map(message => {
    if (message.role === 'user') {
      const { model, provider, content } = extractPropertiesFromMessage(message);
      currentModel = model;
      currentProvider = provider;

      return { ...message, content };
    } else if (message.role == 'assistant') {
      let content = message.content;

      content = simplifyBoltActions(content);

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

  const code = codeFiles(files || {});
  const totalChars = [...code.values()].reduce((sum, content) => sum + content.length, 0);

  // The whole project fits: give the AI all of it, and skip the file-picking call entirely.
  if (totalChars <= CODE_CONTEXT_BUDGET_CHARS) {
    logger.info(`Total files: ${code.size} (whole project, ${totalChars} chars)`);
    return fillBudget(code, []);
  }

  const { codeContext } = extractCurrentContext(processedMessages);

  let filePaths = getFilePaths(files || {});
  filePaths = filePaths.filter(x => {
    // Handle dynamic workdir paths (e.g., /home/project-abc123/)
    const relPath = x.replace(/^\/home\/project-[^\/]+\//, '');
    return !ig.ignores(relPath);
  });

  let context = '';
  const currrentFiles: string[] = [];
  const contextFiles: FileMap = {};

  if (codeContext?.type === 'codeContext') {
    const codeContextFiles: string[] = codeContext.files;
    Object.keys(files || {}).forEach(path => {
      let relativePath = path;

      if (path.match(/^\/home\/project-[^\/]+\//)) {
        // Handle dynamic workdir paths (e.g., /home/project-abc123/)
        relativePath = path.replace(/^\/home\/project-[^\/]+\//, '');
      }

      if (codeContextFiles.includes(relativePath)) {
        contextFiles[relativePath] = files[path];
        currrentFiles.push(relativePath);
      }
    });
    /*
     * Names only. This call just picks files; sending the previous context's full content (up to
     * CODE_CONTEXT_BUDGET_CHARS, ~50k tokens) on every message of a large project paid for the
     * whole code twice per message.
     */
    context = currrentFiles.map(path => `- ${path}`).join('\n');
  }

  const summaryText = `Here is the summary of the chat till now: ${summary}`;

  const extractTextContent = (message: Message) =>
    Array.isArray(message.content)
      ? (message.content.find(item => item.type === 'text')?.text as string) || ''
      : message.content;

  const lastUserMessage = processedMessages.filter(x => x.role == 'user').pop();

  if (!lastUserMessage) {
    throw new Error('No user message found');
  }

  // select files from the list of code file from the project that might be useful for the current request from the user
  const resp = await generateText({
    system: `
        You are a software engineer. You are working on a project. You have access to the following files:

        AVAILABLE FILES PATHS
        ---
        ${filePaths.map(path => `- ${path}`).join('\n')}
        ---

        These files were in the context buffer for the previous message (names only):

        CURRENT CONTEXT BUFFER
        ---
        ${context}
        ---

        Now, you are given a task. You need to select the files that are relevant to the task from the list of files above.

        RESPONSE FORMAT:
        your response should be in following format:
---
<updateContextBuffer>
    <includeFile path="path/to/file"/>
    <excludeFile path="path/to/file"/>
</updateContextBuffer>
---
        * Your should start with <updateContextBuffer> and end with </updateContextBuffer>.
        * You can include multiple <includeFile> and <excludeFile> tags in the response.
        * You should not include any other text in the response.
        * You should not include any file that is not in the list of files above.
        * You should not include any file that is already in the context buffer.
        * If no changes are needed, you can leave the response empty updateContextBuffer tag.
        `,
    prompt: `
        ${summaryText}

        Users Question: ${extractTextContent(lastUserMessage)}

        update the context buffer with the files that are relevant to the task from the list of files above.

        CRITICAL RULES:
        * Only include relevant files in the context buffer.
        * context buffer should not include any file that is not in the list of files above.
        * Include every file the change will touch, and the files those depend on, most relevant first.
        * If no changes are needed, you can leave the response empty updateContextBuffer tag.

        `,
    model: provider.getModelInstance({
      model: currentModel,
      serverEnv,
      apiKeys,
      providerSettings,
    }),
  });

  const response = resp.text;
  const updateContextBuffer = response.match(/<updateContextBuffer>([\s\S]*?)<\/updateContextBuffer>/);

  if (!updateContextBuffer) {
    throw new Error('Invalid response. Please follow the response format');
  }

  const includeFiles =
    updateContextBuffer[1]
      .match(/<includeFile path="(.*?)"/gm)
      ?.map(x => x.replace('<includeFile path="', '').replace('"', '')) || [];
  const excludeFiles =
    updateContextBuffer[1]
      .match(/<excludeFile path="(.*?)"/gm)
      ?.map(x => x.replace('<excludeFile path="', '').replace('"', '')) || [];

  const picked = includeFiles.map(relativePathOf).filter(p => !excludeFiles.map(relativePathOf).includes(p));
  const kept = currrentFiles.filter(p => !excludeFiles.map(relativePathOf).includes(p));
  const filteredFiles = fillBudget(code, [...new Set([...picked, ...kept])]);

  if (onFinish) {
    onFinish(resp);
  }

  const totalFiles = Object.keys(filteredFiles).length;
  logger.info(`Total files: ${totalFiles} of ${code.size} (project is ${totalChars} chars, over the budget)`);

  if (totalFiles == 0) {
    throw new Error(`Bolt failed to select files`);
  }

  return filteredFiles;

  // generateText({
}

export function getFilePaths(files: FileMap) {
  let filePaths = Object.keys(files);
  filePaths = filePaths.filter(x => {
    // Handle dynamic workdir paths (e.g., /home/project-abc123/)
    const relPath = x.replace(/^\/home\/project-[^\/]+\//, '');
    return !ig.ignores(relPath);
  });

  return filePaths;
}
