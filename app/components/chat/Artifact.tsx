import { useStore } from '@nanostores/react';
import { AnimatePresence, motion } from 'framer-motion';
import { computed } from 'nanostores';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createHighlighter, type BundledLanguage, type BundledTheme, type HighlighterGeneric } from 'shiki';
import type { ActionState } from '~/lib/runtime/action-runner';
import { shouldSkipShellCommand } from '~/lib/runtime/shell-commands';
import { workbenchStore } from '~/lib/stores/workbench';
import { classNames } from '~/utils/classNames';
import { cubicEasingFn } from '~/utils/easings';
import { WORK_DIR } from '~/utils/constants';

const highlighterOptions = {
  langs: ['shell'],
  themes: ['light-plus', 'dark-plus'],
};

const shellHighlighter: HighlighterGeneric<BundledLanguage, BundledTheme> =
  import.meta.hot?.data.shellHighlighter ?? (await createHighlighter(highlighterOptions));

if (import.meta.hot) {
  import.meta.hot.data.shellHighlighter = shellHighlighter;
}

interface ArtifactProps {
  messageId: string;
}

export const Artifact = memo(({ messageId }: ArtifactProps) => {
  const userToggledActions = useRef(false);
  const [showActions, setShowActions] = useState(false);
  const [allActionFinished, setAllActionFinished] = useState(false);

  const artifacts = useStore(workbenchStore.artifacts);
  const artifact = artifacts[messageId];

  const actions = useStore(
    computed(artifact.runner.actions, actions => {
      return Object.values(actions);
    })
  );

  const toggleActions = () => {
    userToggledActions.current = true;
    setShowActions(!showActions);
  };

  useEffect(() => {
    if (actions.length && !showActions && !userToggledActions.current) {
      setShowActions(true);
    }

    if (actions.length !== 0 && artifact.type === 'bundled') {
      const finished = !actions.find(action => action.status !== 'complete');

      if (allActionFinished !== finished) {
        setAllActionFinished(finished);
      }
    }
  }, [actions]);

  return (
    <div className="artifact border border-bolt-elements-borderColor flex flex-col overflow-hidden rounded-lg w-full transition-border duration-150">
      <div className="flex">
        <button
          className="flex items-stretch bg-bolt-elements-artifacts-background hover:bg-bolt-elements-artifacts-backgroundHover w-full overflow-hidden"
          onClick={() => {
            const showWorkbench = workbenchStore.showWorkbench.get();
            workbenchStore.showWorkbench.set(!showWorkbench);
          }}
        >
          {artifact.type == 'bundled' && (
            <>
              <div className="p-4">
                {allActionFinished ? (
                  <div className={'i-ph:files-light'} style={{ fontSize: '2rem' }}></div>
                ) : (
                  <div className={'i-svg-spinners:90-ring-with-bg'} style={{ fontSize: '2rem' }}></div>
                )}
              </div>
              <div className="bg-bolt-elements-artifacts-borderColor w-[1px]" />
            </>
          )}
          <div className="px-5 p-3.5 w-full text-left">
            <div className="w-full text-bolt-elements-textPrimary font-medium leading-5 text-sm">{artifact?.title}</div>
            <div className="w-full w-full text-bolt-elements-textSecondary text-xs mt-0.5">Click to open Workbench</div>
          </div>
        </button>
        <div className="bg-bolt-elements-artifacts-borderColor w-[1px]" />
        <AnimatePresence>
          {actions.length && artifact.type !== 'bundled' && (
            <motion.button
              initial={{ width: 0 }}
              animate={{ width: 'auto' }}
              exit={{ width: 0 }}
              transition={{ duration: 0.15, ease: cubicEasingFn }}
              className="bg-bolt-elements-artifacts-background hover:bg-bolt-elements-artifacts-backgroundHover"
              onClick={toggleActions}
            >
              <div className="p-4">
                <div className={showActions ? 'i-ph:caret-up-bold' : 'i-ph:caret-down-bold'}></div>
              </div>
            </motion.button>
          )}
        </AnimatePresence>
      </div>
      <AnimatePresence>
        {artifact.type !== 'bundled' && showActions && actions.length > 0 && (
          <motion.div
            className="actions"
            initial={{ height: 0 }}
            animate={{ height: 'auto' }}
            exit={{ height: '0px' }}
            transition={{ duration: 0.15 }}
          >
            <div className="bg-bolt-elements-artifacts-borderColor h-[1px]" />

            <div className="p-5 text-left bg-bolt-elements-actions-background">
              <ActionList actions={actions} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

interface ShellCodeBlockProps {
  classsName?: string;
  code: string;
}

function ShellCodeBlock({ classsName, code }: ShellCodeBlockProps) {
  return (
    <div
      className={classNames('text-xs', classsName)}
      dangerouslySetInnerHTML={{
        __html: shellHighlighter.codeToHtml(code, {
          lang: 'shell',
          theme: 'dark-plus',
        }),
      }}
    ></div>
  );
}

interface ActionListProps {
  actions: ActionState[];
}

const actionVariants = {
  hidden: { opacity: 0, y: 20 },
  visible: { opacity: 1, y: 0 },
};

function openArtifactInWorkbench(filePath: any) {
  if (workbenchStore.currentView.get() !== 'code') {
    workbenchStore.currentView.set('code');
  }

  workbenchStore.setSelectedFile(`${WORK_DIR}/${filePath}`);
}

/** Above this many steps, only the latest are shown until the user asks for the rest. */
const VISIBLE_STEPS = 6;

/*
 * Commands the builder skips (they only read files, whose output the AI never sees, or they are
 * malformed) are not listed: a reply with forty of them buried the chat in "Run command" cards that
 * did nothing. They are counted on one line instead.
 */
const isSkippedCommand = (action: ActionState) =>
  action.type === 'shell' && action.content.trim() !== '' && shouldSkipShellCommand(action.content);

const ActionList = memo(({ actions: allActions }: ActionListProps) => {
  const [showAll, setShowAll] = useState(false);
  const actions = useMemo(() => allActions.filter(action => !isSkippedCommand(action)), [allActions]);
  const skipped = allActions.length - actions.length;
  const hidden = showAll ? 0 : Math.max(0, actions.length - VISIBLE_STEPS);
  const shown = hidden > 0 ? actions.slice(hidden) : actions;

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }}>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mb-2.5 text-xs font-medium text-bolt-elements-textSecondary hover:text-bolt-elements-textPrimary hover:underline"
        >
          Show {hidden} earlier {hidden === 1 ? 'step' : 'steps'}
        </button>
      )}
      <ul className="list-none space-y-2.5">
        {shown.map((action, index) => {
          const { status, type, content } = action;
          const isLast = index === shown.length - 1;

          return (
            <motion.li
              key={hidden + index}
              variants={actionVariants}
              initial="hidden"
              animate="visible"
              transition={{
                duration: 0.2,
                ease: cubicEasingFn,
              }}
            >
              <div
                className={classNames(
                  'rounded-xl border border-bolt-elements-borderColor',
                  'bg-bolt-elements-background-depth-2 px-3.5 py-2.5',
                  'text-bolt-elements-textPrimary shadow-sm'
                )}
              >
                <div className="flex items-center gap-1.5 text-sm">
                  <div className={classNames('shrink-0 text-lg', getIconColor(action.status))}>
                    {status === 'running' ? (
                      <>
                        {type !== 'start' ? (
                          <div className="i-svg-spinners:90-ring-with-bg"></div>
                        ) : (
                          <div className="i-ph:terminal-window-duotone"></div>
                        )}
                      </>
                    ) : status === 'pending' ? (
                      <div className="i-ph:circle-duotone"></div>
                    ) : status === 'complete' ? (
                      <div className="i-ph:check"></div>
                    ) : status === 'failed' || status === 'aborted' ? (
                      <div className="i-ph:x"></div>
                    ) : null}
                  </div>
                  {type === 'file' ? (
                    <div className="min-w-0">
                      Create{' '}
                      <code
                        className="bg-bolt-elements-artifacts-inlineCode-background text-bolt-elements-artifacts-inlineCode-text px-1.5 py-1 rounded-md text-bolt-elements-item-contentAccent font-semibold hover:underline cursor-pointer"
                        onClick={() => openArtifactInWorkbench(action.filePath)}
                      >
                        {action.filePath}
                      </code>
                    </div>
                  ) : type === 'shell' ? (
                    <div className="flex items-center w-full min-h-[28px]">
                      <span className="flex-1">Run command</span>
                    </div>
                  ) : type === 'start' ? (
                    <a
                      onClick={e => {
                        e.preventDefault();
                        workbenchStore.currentView.set('preview');
                      }}
                      className="flex items-center w-full min-h-[28px] cursor-pointer"
                    >
                      <span className="flex-1">Start Application</span>
                    </a>
                  ) : null}
                </div>
                {(type === 'shell' || type === 'start') && (
                  <ShellCodeBlock
                    classsName={classNames('mt-2', {
                      'mb-0.5': !isLast,
                    })}
                    code={content}
                  />
                )}
              </div>
            </motion.li>
          );
        })}
      </ul>
      {skipped > 0 && (
        <p className="mt-2.5 text-xs text-bolt-elements-textTertiary">
          Skipped {skipped} {skipped === 1 ? 'command' : 'commands'} that only looked at files.
        </p>
      )}
    </motion.div>
  );
});

function getIconColor(status: ActionState['status']) {
  switch (status) {
    case 'pending': {
      return 'text-bolt-elements-textTertiary';
    }
    case 'running': {
      return 'text-bolt-elements-loader-progress';
    }
    case 'complete': {
      return 'text-bolt-elements-icon-success';
    }
    case 'aborted': {
      return 'text-bolt-elements-textSecondary';
    }
    case 'failed': {
      return 'text-bolt-elements-icon-error';
    }
    default: {
      return undefined;
    }
  }
}
