import type { ActionType, BoltAction, BoltActionData, DataAction, FileAction, ShellAction } from '~/types/actions';
import type { BoltArtifactData } from '~/types/artifact';
import { createScopedLogger } from '~/utils/logger';
import { unreachable } from '~/utils/unreachable';
import { normalizeDsml } from './dsml';

const ARTIFACT_TAG_OPEN = '<boltArtifact';
const ARTIFACT_TAG_CLOSE = '</boltArtifact>';
const ARTIFACT_ACTION_TAG_OPEN = '<boltAction';
const ARTIFACT_ACTION_TAG_CLOSE = '</boltAction>';

/*
 * Id prefix of the artifacts opened for actions written without a <boltArtifact> (see
 * MessageState.artifactEnd). Saved replies from before these were understood contain such actions
 * that never ran, so the workbench does not run them when an old chat is reopened.
 */
export const UNWRAPPED_ARTIFACT_PREFIX = 'unwrapped:';

const logger = createScopedLogger('MessageParser');

export interface ArtifactCallbackData extends BoltArtifactData {
  messageId: string;
}

export interface ActionCallbackData {
  artifactId: string;
  messageId: string;
  actionId: string;
  action: BoltAction;
}

export type ArtifactCallback = (data: ArtifactCallbackData) => void;
export type ActionCallback = (data: ActionCallbackData) => void;

export interface ParserCallbacks {
  onArtifactOpen?: ArtifactCallback;
  onArtifactClose?: ArtifactCallback;
  onActionOpen?: ActionCallback;
  onActionStream?: ActionCallback;
  onActionClose?: ActionCallback;
}

interface ElementFactoryProps {
  messageId: string;
}

type ElementFactory = (props: ElementFactoryProps) => string;

export interface StreamingMessageParserOptions {
  callbacks?: ParserCallbacks;
  artifactElement?: ElementFactory;
}

interface MessageState {
  position: number;
  insideArtifact: boolean;
  insideAction: boolean;
  currentArtifact?: BoltArtifactData;
  currentAction: BoltActionData;
  actionId: number;

  /*
   * How the current artifact ends. Models sometimes skip <boltArtifact> and write
   * <boltAction id=".." title=".."> as the wrapper ('wrapper': ends at its </boltAction>), or a bare
   * <boltAction type=".."> with no wrapper at all ('single': ends with that one action). Without
   * this those actions were shown as text and never ran.
   */
  artifactEnd?: 'tag' | 'wrapper' | 'single';
  artifactShown?: boolean;
  syntheticArtifacts?: number;
}

function cleanoutMarkdownSyntax(content: string) {
  const codeBlockRegex = /^\s*```\w*\n([\s\S]*?)\n\s*```\s*$/;
  const match = content.match(codeBlockRegex);

  // console.log('matching', !!match, content);

  if (match) {
    return match[1]; // Remove common leading 4-space indent
  } else {
    return content;
  }
}

function cleanEscapedTags(content: string) {
  return content.replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
export class StreamingMessageParser {
  #messages = new Map<string, MessageState>();

  constructor(private _options: StreamingMessageParserOptions = {}) {}

  /**
   * `fromAssistant`: only the AI's replies get the lenient handling of actions written without a
   * <boltArtifact>. A user message can legitimately contain such text (the wizard prompt tells the
   * AI to "create them in ONE <boltAction type="data">"); parsing that as an action hid the rest of
   * the message and named the project after the placeholder card.
   *
   * `complete`: the reply has finished streaming. A reply's tool calls in DeepSeek's own markup are
   * turned into <boltAction> tags first (see dsml.ts); while it streams, an unfinished one is held back.
   */
  parse(messageId: string, rawInput: string, fromAssistant = false, complete = false) {
    const input = fromAssistant ? normalizeDsml(rawInput, complete).text : rawInput;
    let state = this.#messages.get(messageId);

    if (!state) {
      state = {
        position: 0,
        insideAction: false,
        insideArtifact: false,
        currentAction: { content: '' },
        actionId: 0,
      };

      this.#messages.set(messageId, state);
    }

    let output = '';
    let i = state.position;
    let earlyBreak = false;

    while (i < input.length) {
      if (state.insideArtifact) {
        const currentArtifact = state.currentArtifact;

        if (currentArtifact === undefined) {
          unreachable('Artifact not initialized');
        }

        if (state.insideAction) {
          const closeIndex = input.indexOf(ARTIFACT_ACTION_TAG_CLOSE, i);

          const currentAction = state.currentAction;

          if (closeIndex !== -1) {
            currentAction.content += input.slice(i, closeIndex);

            let content = currentAction.content.trim();

            if ('type' in currentAction && currentAction.type === 'file') {
              // Remove markdown code block syntax if present and file is not markdown
              if (!currentAction.filePath.endsWith('.md')) {
                content = cleanoutMarkdownSyntax(content);
                content = cleanEscapedTags(content);
              }

              content += '\n';
            }

            currentAction.content = content;

            this._options.callbacks?.onActionClose?.({
              artifactId: currentArtifact.id,
              messageId,

              /**
               * We decrement the id because it's been incremented already
               * when `onActionOpen` was emitted to make sure the ids are
               * the same.
               */
              actionId: String(state.actionId - 1),

              action: currentAction as BoltAction,
            });

            state.insideAction = false;
            state.currentAction = { content: '' };

            i = closeIndex + ARTIFACT_ACTION_TAG_CLOSE.length;

            if (state.artifactEnd === 'single') {
              this._options.callbacks?.onArtifactClose?.({ messageId, ...currentArtifact });
              state.insideArtifact = false;
              state.currentArtifact = undefined;
              state.artifactEnd = undefined;
            }
          } else {
            if ('type' in currentAction && currentAction.type === 'file') {
              let content = input.slice(i);

              if (!currentAction.filePath.endsWith('.md')) {
                content = cleanoutMarkdownSyntax(content);
                content = cleanEscapedTags(content);
              }

              this._options.callbacks?.onActionStream?.({
                artifactId: currentArtifact.id,
                messageId,
                actionId: String(state.actionId - 1),
                action: {
                  ...(currentAction as FileAction),
                  content,
                  filePath: currentAction.filePath,
                },
              });
            }

            break;
          }
        } else {
          const actionOpenIndex = input.indexOf(ARTIFACT_ACTION_TAG_OPEN, i);
          const closeTag = state.artifactEnd === 'wrapper' ? ARTIFACT_ACTION_TAG_CLOSE : ARTIFACT_TAG_CLOSE;
          const artifactCloseIndex = input.indexOf(closeTag, i);

          if (actionOpenIndex !== -1 && (artifactCloseIndex === -1 || actionOpenIndex < artifactCloseIndex)) {
            const actionEndIndex = input.indexOf('>', actionOpenIndex);

            if (
              actionEndIndex !== -1 &&
              !this.#extractAttribute(input.slice(actionOpenIndex, actionEndIndex + 1), 'type')
            ) {
              /*
               * A <boltAction id title> wrapper inside an artifact (the model forgot to close the
               * previous wrapper, or wrapped inside a real <boltArtifact>): skip its tag. Parsing it
               * as an action would swallow the real action that follows.
               */
              i = actionEndIndex + 1;
            } else if (actionEndIndex !== -1) {
              state.insideAction = true;

              state.currentAction = this.#parseActionTag(input, actionOpenIndex, actionEndIndex);

              this._options.callbacks?.onActionOpen?.({
                artifactId: currentArtifact.id,
                messageId,
                actionId: String(state.actionId++),
                action: state.currentAction as BoltAction,
              });

              i = actionEndIndex + 1;
            } else {
              break;
            }
          } else if (artifactCloseIndex !== -1) {
            this._options.callbacks?.onArtifactClose?.({ messageId, ...currentArtifact });

            state.insideArtifact = false;
            state.currentArtifact = undefined;
            state.artifactEnd = undefined;

            i = artifactCloseIndex + closeTag.length;
          } else {
            break;
          }
        }
      } else if (fromAssistant && input.startsWith('<boltAc', i)) {
        // A <boltAction> outside any <boltArtifact>: open an artifact for it (see MessageState.artifactEnd).
        const nameEnd = i + ARTIFACT_ACTION_TAG_OPEN.length;

        if (nameEnd >= input.length && ARTIFACT_ACTION_TAG_OPEN.startsWith(input.slice(i))) {
          break; // the tag is still streaming in
        }

        if (!input.startsWith(ARTIFACT_ACTION_TAG_OPEN, i) || !/[\s>]/.test(input[nameEnd] ?? '')) {
          output += input[i];
          i++;
          continue;
        }

        const tagEnd = input.indexOf('>', i);

        if (tagEnd === -1) {
          break;
        }

        const tag = input.slice(i, tagEnd + 1);
        const isWrapper = !this.#extractAttribute(tag, 'type');
        const artifactNumber = (state.syntheticArtifacts = (state.syntheticArtifacts ?? 0) + 1);
        const currentArtifact = {
          id: `${UNWRAPPED_ARTIFACT_PREFIX}${(isWrapper && this.#extractAttribute(tag, 'id')) || `${messageId}-${artifactNumber}`}`,
          title: (isWrapper && this.#extractAttribute(tag, 'title')) || 'Changes',
          type: undefined,
        } satisfies BoltArtifactData;

        state.insideArtifact = true;
        state.currentArtifact = currentArtifact;
        state.artifactEnd = isWrapper ? 'wrapper' : 'single';
        this._options.callbacks?.onArtifactOpen?.({ messageId, ...currentArtifact });

        // One card per message is enough: the card lists every action of the message.
        if (!state.artifactShown) {
          state.artifactShown = true;
          output += (this._options.artifactElement ?? createArtifactElement)({ messageId });
        }

        // A wrapper's own tag is consumed; a bare action's tag is parsed as the artifact's first action.
        i = isWrapper ? tagEnd + 1 : i;
      } else if (input[i] === '<' && input[i + 1] !== '/') {
        let j = i;
        let potentialTag = '';

        while (j < input.length && potentialTag.length < ARTIFACT_TAG_OPEN.length) {
          potentialTag += input[j];

          if (potentialTag === ARTIFACT_TAG_OPEN) {
            const nextChar = input[j + 1];

            if (nextChar && nextChar !== '>' && nextChar !== ' ') {
              output += input.slice(i, j + 1);
              i = j + 1;
              break;
            }

            const openTagEnd = input.indexOf('>', j);

            if (openTagEnd !== -1) {
              const artifactTag = input.slice(i, openTagEnd + 1);

              const artifactTitle = this.#extractAttribute(artifactTag, 'title') as string;
              const type = this.#extractAttribute(artifactTag, 'type') as string;
              const artifactId = this.#extractAttribute(artifactTag, 'id') as string;

              if (!artifactTitle) {
                logger.warn('Artifact title missing');
              }

              if (!artifactId) {
                logger.warn('Artifact id missing');
              }

              state.insideArtifact = true;

              const currentArtifact = {
                id: artifactId,
                title: artifactTitle,
                type,
              } satisfies BoltArtifactData;

              state.currentArtifact = currentArtifact;

              this._options.callbacks?.onArtifactOpen?.({ messageId, ...currentArtifact });

              const artifactFactory = this._options.artifactElement ?? createArtifactElement;

              // Every card of a message shows the same (whole-message) artifact, so show one.
              if (!state.artifactShown) {
                state.artifactShown = true;
                output += artifactFactory({ messageId });
              }

              i = openTagEnd + 1;
            } else {
              earlyBreak = true;
            }

            break;
          } else if (!ARTIFACT_TAG_OPEN.startsWith(potentialTag)) {
            output += input.slice(i, j + 1);
            i = j + 1;
            break;
          }

          j++;
        }

        if (j === input.length && ARTIFACT_TAG_OPEN.startsWith(potentialTag)) {
          break;
        }
      } else {
        output += input[i];
        i++;
      }

      if (earlyBreak) {
        break;
      }
    }

    state.position = i;

    return output;
  }

  reset() {
    this.#messages.clear();
  }

  #parseActionTag(input: string, actionOpenIndex: number, actionEndIndex: number) {
    const actionTag = input.slice(actionOpenIndex, actionEndIndex + 1);

    const actionType = this.#extractAttribute(actionTag, 'type') as ActionType;

    const actionAttributes = {
      type: actionType,
      content: '',
    };

    if (actionType === 'file') {
      const filePath = this.#extractAttribute(actionTag, 'filePath') as string;

      if (!filePath) {
        logger.debug('File path not specified');
      }

      (actionAttributes as FileAction).filePath = filePath;
    } else if (!['shell', 'start', 'data'].includes(actionType)) {
      logger.warn(`Unknown action type '${actionType}'`);
    }

    return actionAttributes as FileAction | ShellAction | DataAction;
  }

  #extractAttribute(tag: string, attributeName: string): string | undefined {
    const match = tag.match(new RegExp(`${attributeName}="([^"]*)"`, 'i'));
    return match ? match[1] : undefined;
  }
}

const createArtifactElement: ElementFactory = props => {
  const elementProps = [
    'class="__boltArtifact__"',
    ...Object.entries(props).map(([key, value]) => {
      return `data-${camelToDashCase(key)}=${JSON.stringify(value)}`;
    }),
  ];

  return `<div ${elementProps.join(' ')}></div>`;
};

function camelToDashCase(input: string) {
  return input.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}
