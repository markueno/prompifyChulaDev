/**
 * Build check: after every AI reply, build the app the way a deploy would, and hand any errors
 * to the existing auto-fix (Chat.client.tsx), which sends them back to the AI.
 *
 * Why: the AI cannot see command output, so it used to run `npm run build` and then tell the user
 * "the build passes" while the app was broken. The preview's dev server is lenient (it ignores
 * type errors and keeps showing the last version that compiled), so a broken change could look
 * like "nothing happened" in the preview and only fail later at deploy.
 *
 * The check runs as its own process, not in the terminal the AI's commands use, so the dev server
 * and the preview keep running while it works. Vite writes its output inside node_modules/.cache,
 * outside the project's visible files.
 */
import { webcontainer } from '~/lib/webcontainer';
import { workbenchStore } from '~/lib/stores/workbench';
import { streamingState } from '~/lib/stores/streaming';
import { trace } from '~/lib/diagnostics/clientTrace';
import { requestBlankCheck } from '~/lib/previewThumbnail';

const BUILD_OUT_DIR = 'node_modules/.cache/prompify-build-check';
const STEP_TIMEOUT_MS = 180_000;

// Let the last file writes land and the reply settle before building.
const SETTLE_MS = 1500;

/*
 * Errors are reported to the AI at most this many times in a row. The auto-fix's own limit resets
 * after 30 s idle, and a fix reply takes longer than that, so without this a build the AI cannot
 * fix would loop forever. Reset when a build passes or the user sends a message themselves.
 */
const MAX_REPORTS_IN_A_ROW = 2;

/** The commands to run, each as npx arguments, derived from the project's own build script. */
export function planBuildCheck(packageJson: string | null, hasViteConfig: boolean): string[][] {
  let build: string | undefined;

  try {
    build = packageJson ? (JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts?.build : undefined;
  } catch {
    return [];
  }

  const viteStep = ['vite', 'build', '--outDir', BUILD_OUT_DIR, '--emptyOutDir', '--logLevel', 'error'];

  if (!build) {
    return hasViteConfig ? [viteStep] : [];
  }

  const steps: string[][] = [];

  for (const part of build.split('&&').map(p => p.trim())) {
    const words = part.split(/\s+/);

    if (words[0] === 'tsc') {
      const buildMode = words.includes('-b') || words.includes('--build');
      steps.push(buildMode || words.includes('--noEmit') ? words : [...words, '--noEmit']);
    } else if (words[0] === 'vite' && words[1] === 'build') {
      steps.push(viteStep);
    }

    // Anything else (next build, custom scripts) is not something this check knows how to run safely.
  }

  return steps;
}

const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

/** The part of a failed build's output worth showing the AI: the error lines, capped. */
export function summariseBuildErrors(output: string): { description: string; content: string } {
  const lines = stripAnsi(output)
    .split('\n')
    .map(line => line.trimEnd())
    // Stack frames of the build tool itself ("    at getRollupError (…)") say nothing about the app.
    .filter(line => line && !/^\s+at\s/.test(line));
  const errorLines = lines.filter(
    line =>
      (/error/i.test(line) && !/^error during build:?$/i.test(line)) ||
      /is not exported|could not resolve|failed to resolve/i.test(line)
  );
  const relevant = errorLines.length > 0 ? errorLines : lines.slice(-40);
  const description = (relevant[0] ?? 'The app does not build').slice(0, 300);
  const more = errorLines.length > 30 ? `\n…and ${errorLines.length - 30} more errors` : '';

  return { description, content: relevant.slice(0, 30).join('\n').slice(0, 1900) + more };
}

let reportsInARow = 0;
let blankReportsSinceUserMessage = 0;
let generation = 0;

/** Called when the user sends a message themselves (not an auto-fix), which re-arms the check. */
export function noteUserMessage() {
  reportsInARow = 0;
  blankReportsSinceUserMessage = 0;
}

async function runStep(args: string[]): Promise<{ code: number; output: string }> {
  const wc = await webcontainer;
  const proc = await wc.spawn('npx', args);
  let output = '';

  proc.output
    .pipeTo(
      new WritableStream({
        write(data) {
          output = (output + data).slice(-200_000);
        },
      })
    )
    .catch(() => undefined);

  const timeout = new Promise<number>(resolve =>
    setTimeout(() => {
      proc.kill();
      resolve(-1);
    }, STEP_TIMEOUT_MS)
  );

  const code = await Promise.race([proc.exit, timeout]);

  return { code, output: code === -1 ? `${output}\n(build check timed out)` : output };
}

async function check(run: number) {
  await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
  await workbenchStore.whenActionsIdle();

  // A newer reply started while waiting: that one gets its own check.
  if (run !== generation || streamingState.get()) {
    return;
  }

  const wc = await webcontainer;
  const packageJson = await wc.fs.readFile('package.json', 'utf8').catch(() => null);
  const configs = await wc.fs.readdir('.').catch(() => [] as string[]);
  const steps = planBuildCheck(
    packageJson,
    configs.some(name => /^vite\.config\.(t|j|mj|cj)s$/.test(name))
  );

  if (steps.length === 0) {
    return;
  }

  for (const args of steps) {
    const { code, output } = await runStep(args);

    if (run !== generation) {
      return;
    }

    if (code === 0) {
      continue;
    }

    // A timeout says nothing about the code; do not send the AI chasing it.
    if (code === -1) {
      trace('build-check', `timed out: npx ${args.join(' ')}`);
      return;
    }

    const { description, content } = summariseBuildErrors(output);
    trace('build-check', `failed: npx ${args.slice(0, 3).join(' ')} | ${description}`);

    if (reportsInARow >= MAX_REPORTS_IN_A_ROW) {
      return;
    }

    reportsInARow++;
    workbenchStore.enqueueAlert({
      type: 'error',
      source: 'terminal',
      title: 'The app does not build',
      description,
      content,
    });

    return;
  }

  reportsInARow = 0;
  trace('build-check', `passed (${steps.length} step${steps.length === 1 ? '' : 's'})`);

  /*
   * It builds — but does the page show anything? A component that throws, or a route that matches
   * nothing, leaves a blank preview without any build error. Own limit, reset only by a message
   * from the user: a passing build resets the build limit, so sharing it could loop forever.
   */
  requestBlankCheck(errors => {
    if (run !== generation || streamingState.get()) {
      return;
    }

    trace('build-check', `blank page${errors ? `: ${errors.split('\n')[0]}` : ''}`);

    if (blankReportsSinceUserMessage >= MAX_REPORTS_IN_A_ROW) {
      return;
    }

    blankReportsSinceUserMessage++;
    workbenchStore.enqueueAlert({
      type: 'error',
      source: 'preview',
      title: 'The app shows a blank page',
      description: errors ? errors.split('\n')[0]! : 'The app builds, but its page renders nothing',
      content: [
        'The app builds without errors, but the preview page renders nothing (no text, no images).',
        'Usual causes: a component throws while rendering, the root component or the matching route returns nothing,',
        'or the router has no route for the start page. Check main.tsx, App.tsx and the files changed last.',
        errors ? `\nErrors the page reported:\n${errors}` : '',
      ].join('\n'),
    });
  });
}

let started = false;

/** Starts checking the build after every AI reply. Safe to call more than once. */
export function startBuildChecks() {
  if (started || typeof window === 'undefined') {
    return;
  }

  started = true;

  let wasStreaming = streamingState.get();

  streamingState.subscribe(streaming => {
    if (streaming) {
      generation++;
    } else if (wasStreaming) {
      const run = generation;
      check(run).catch(error => trace('build-check', `could not run: ${String(error)}`));
    }

    wasStreaming = streaming;
  });
}
