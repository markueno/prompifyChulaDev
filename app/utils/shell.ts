import type { WebContainer, WebContainerProcess } from '@webcontainer/api';
import type { ITerminal } from '~/types/terminal';
import { withResolvers } from './promises';
import { atom } from 'nanostores';
import { trace, traceStart } from '~/lib/diagnostics/clientTrace';

export async function newShellProcess(webcontainer: WebContainer, terminal: ITerminal) {
  const args: string[] = [];

  // we spawn a JSH process with a fallback cols and rows in case the process is not attached yet to a visible terminal
  const process = await webcontainer.spawn('/bin/jsh', ['--osc', ...args], {
    terminal: {
      cols: terminal.cols ?? 80,
      rows: terminal.rows ?? 15,
    },
  });

  const input = process.input.getWriter();
  const output = process.output;

  const jshReady = withResolvers<void>();

  let isInteractive = false;
  output.pipeTo(
    new WritableStream({
      write(data) {
        if (!isInteractive) {
          const [, osc] = data.match(/\x1b\]654;([^\x07]+)\x07/) || [];

          if (osc === 'interactive') {
            // wait until we see the interactive OSC
            isInteractive = true;

            jshReady.resolve();
          }
        }

        terminal.write(data);
      },
    })
  );

  terminal.onData(data => {
    // console.log('terminal onData', { data, isInteractive });

    if (isInteractive) {
      input.write(data);
    }
  });

  await jshReady.promise;

  return process;
}

export type ExecutionResult = { output: string; exitCode: number } | undefined;

export interface ExecuteOptions {
  /*
   * The command keeps running until it is stopped (the dev server). A command that arrives while it
   * runs stops it (Ctrl+C) and takes its place. Any other command — an install, a build — is left
   * to finish, and later commands wait for it in line.
   */
  longRunning?: boolean;
}

/*
 * jsh (started with --osc) reports its state as `ESC ] 654 ; name[=a:b] BEL`: `prompt` when it waits
 * for input, `exit=<x>:<exit code>` when a command ended, `interactive` once at start.
 */
const OSC_PATTERN = /\x1b\]654;([^\x07=]+)=?((-?\d+):(\d+))?\x07/g;

export interface OscEvent {
  name: string;
  exitCode?: number;
}

/** Every jsh state report in a piece of terminal output, in order (a piece often holds several). */
export function parseOscEvents(text: string): OscEvent[] {
  const events: OscEvent[] = [];

  for (const match of text.matchAll(OSC_PATTERN)) {
    events.push(match[1] === 'exit' ? { name: 'exit', exitCode: parseInt(match[4] ?? '0', 10) } : { name: match[1] });
  }

  return events;
}

/*
 * How long a command waits for a non-long-running one ahead of it before stopping it anyway (a
 * command that hangs, e.g. one waiting for a "y/n" answer nobody gives). Slow installs take minutes.
 */
const MAX_WAIT_FOR_PREVIOUS_MS = 10 * 60_000;

// After Ctrl+C, how long to wait for the prompt before trying again.
const PROMPT_WAIT_MS = 10_000;

interface RunningCommand {
  label: string;
  longRunning: boolean;
  abort?: () => void;
  interrupted?: boolean;
  output: string;
  finish: (result: ExecutionResult) => void;
}

/*
 * The terminal Prompify runs its commands in (installs, the dev server, the AI's shell actions).
 *
 * It used to let every caller read the terminal's output itself to find out when its command ended.
 * Several callers read at the same time (the running dev server, the next action, the auto-start of
 * the dev server, its restart), each piece of output went to only one of them, and only the first
 * state report in a piece was looked at. "Command ended" and "ready for input" reports were lost or
 * landed with the wrong caller: commands were reported finished after 0 ms with another command's
 * exit code, commands were typed into a terminal that was still busy (the garbled
 * `npm ru dev❯ npm ru de❯` lines), and four callers once waited 9 minutes for a report another caller
 * had already taken (seen in production, 2026-12-16).
 *
 * Now one loop reads the output and handles every report in it; commands run one at a time, in the
 * order they were asked for, and each is typed only once the terminal shows its prompt.
 */
export class BoltShell {
  #initialized: (() => void) | undefined;
  #readyPromise: Promise<void>;
  #terminal: ITerminal | undefined;
  #process: WebContainerProcess | undefined;
  executionState = atom<
    { sessionId: string; active: boolean; executionPrms?: Promise<any>; abort?: () => void } | undefined
  >();

  #generation = 0;
  #atPrompt = false;
  #promptWaiters: Array<() => void> = [];
  #interactiveWaiters: Array<() => void> = [];
  #running: RunningCommand | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #waiting = 0;

  constructor() {
    this.#readyPromise = new Promise(resolve => {
      this.#initialized = resolve;
    });
  }

  ready() {
    return this.#readyPromise;
  }

  async init(webcontainer: WebContainer, terminal: ITerminal) {
    const { process, output } = await this.newBoltShellProcess(webcontainer, terminal);
    await this.attach(process, output.getReader(), terminal);
  }

  /** Starts reading a jsh process's output. Separate from init() so tests can give a fake process. */
  async attach(process: WebContainerProcess, reader: ReadableStreamDefaultReader<string>, terminal: ITerminal) {
    const generation = ++this.#generation;

    // A command that was running in a previous shell will never get its exit report.
    this.#running?.finish({ output: this.#running.output, exitCode: -1 });
    this.#running = undefined;
    this.#atPrompt = false;

    this.#terminal = terminal;
    this.#process = process;

    const interactive = new Promise<void>(resolve => this.#interactiveWaiters.push(resolve));
    void this.#readOutput(reader, generation);
    await interactive;

    this.#initialized?.();
  }

  get terminal() {
    return this.#terminal;
  }

  get process() {
    return this.#process;
  }

  async #readOutput(reader: ReadableStreamDefaultReader<string>, generation: number) {
    while (generation === this.#generation) {
      let chunk: ReadableStreamReadResult<string>;

      try {
        chunk = await reader.read();
      } catch {
        return;
      }

      if (chunk.done || generation !== this.#generation) {
        return;
      }

      this.#handleOutput(chunk.value ?? '');
    }
  }

  #handleOutput(text: string) {
    if (this.#running) {
      this.#running.output += text;
    }

    for (const event of parseOscEvents(text)) {
      if (event.name === 'interactive') {
        this.#interactiveWaiters.splice(0).forEach(resolve => resolve());
      } else if (event.name === 'exit') {
        const running = this.#running;

        if (running) {
          this.#running = undefined;
          running.finish({ output: running.output, exitCode: event.exitCode ?? 0 });
        }
      } else if (event.name === 'prompt') {
        this.#atPrompt = true;
        this.#promptWaiters.splice(0).forEach(resolve => resolve());
      }
    }
  }

  #waitForPrompt(timeoutMs: number): Promise<boolean> {
    if (this.#atPrompt) {
      return Promise.resolve(true);
    }

    return new Promise(resolve => {
      const onPrompt = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.#promptWaiters = this.#promptWaiters.filter(waiter => waiter !== onPrompt);
        resolve(false);
      }, timeoutMs);

      this.#promptWaiters.push(onPrompt);
    });
  }

  /** Resolves true on the next prompt report from now on (false after the timeout). */
  #waitForNextPrompt(timeoutMs: number): Promise<boolean> {
    this.#atPrompt = false;

    return this.#waitForPrompt(timeoutMs);
  }

  #interrupt() {
    const running = this.#running;

    if (!running || running.interrupted) {
      return;
    }

    running.interrupted = true;
    running.abort?.();
    this.#terminal?.input('\x03');
  }

  async executeCommand(
    sessionId: string,
    command: string,
    abort?: () => void,
    options: ExecuteOptions = {}
  ): Promise<ExecutionResult> {
    if (!this.process || !this.terminal) {
      return undefined;
    }

    const label = command.trim().slice(0, 80);
    const waitDone = traceStart('shell-wait-prompt', label);

    // A dev server never ends by itself: stop it now so this command (and any queued before it) can run.
    if (this.#running?.longRunning) {
      this.#interrupt();
    }

    // Anything else ahead of us is left to finish, but not forever.
    const waitLimit = setTimeout(() => {
      if (this.#running) {
        trace('shell-stop-stuck', this.#running.label);
        this.#interrupt();
      }
    }, MAX_WAIT_FOR_PREVIOUS_MS);

    this.#waiting++;

    const turn = this.#queue.then(() => this.#run(sessionId, command, label, abort, options, waitDone, waitLimit));
    this.#queue = turn.catch(() => undefined);

    return turn;
  }

  async #run(
    sessionId: string,
    command: string,
    label: string,
    abort: (() => void) | undefined,
    options: ExecuteOptions,
    waitDone: (outcome?: string) => void,
    waitLimit: ReturnType<typeof setTimeout>
  ): Promise<ExecutionResult> {
    clearTimeout(waitLimit);
    this.#waiting--;

    if (!this.#terminal) {
      waitDone('no terminal');
      return undefined;
    }

    /*
     * Never type into a busy line: let the previous command's prompt arrive, then press Ctrl+C (it
     * stops anything typed by hand and clears half-typed input) and wait for the prompt that answers
     * it. Anything jsh reports about that Ctrl+C arrives before that prompt, so it cannot be taken
     * for this command's result.
     */
    await this.#waitForPrompt(2_000);

    let atPrompt = false;

    for (let attempt = 0; !atPrompt && attempt < 3; attempt++) {
      const nextPrompt = this.#waitForNextPrompt(PROMPT_WAIT_MS);
      this.#terminal.input('\x03');
      atPrompt = await nextPrompt;
    }

    waitDone(atPrompt ? undefined : 'no prompt, typing anyway');

    const finished = new Promise<ExecutionResult>(resolve => {
      this.#running = { label, longRunning: !!options.longRunning, abort, output: '', finish: resolve };
    });

    this.#atPrompt = false;
    this.executionState.set({ sessionId, active: true, executionPrms: finished, abort });

    const commandDone = traceStart('shell-command', label);
    this.#terminal.input(command.trim() + '\n');

    // Commands already wait behind this dev server: it would only block them, so stop it again.
    if (options.longRunning && this.#waiting > 0) {
      this.#interrupt();
    }

    const resp = await finished;

    this.executionState.set({ sessionId, active: false });
    commandDone(`exit=${resp?.exitCode}`);

    if (resp) {
      try {
        resp.output = cleanTerminalOutput(resp.output);
      } catch (error) {
        console.log('failed to format terminal output', error);
      }
    }

    return resp;
  }

  async newBoltShellProcess(webcontainer: WebContainer, terminal: ITerminal) {
    const args: string[] = [];

    // we spawn a JSH process with a fallback cols and rows in case the process is not attached yet to a visible terminal
    const process = await webcontainer.spawn('/bin/jsh', ['--osc', ...args], {
      terminal: {
        cols: terminal.cols ?? 80,
        rows: terminal.rows ?? 15,
      },
    });

    const input = process.input.getWriter();

    const [internalOutput, terminalOutput] = process.output.tee();

    const jshReady = withResolvers<void>();

    let isInteractive = false;
    terminalOutput.pipeTo(
      new WritableStream({
        write(data) {
          if (!isInteractive) {
            const [, osc] = data.match(/\x1b\]654;([^\x07]+)\x07/) || [];

            if (osc === 'interactive') {
              // wait until we see the interactive OSC
              isInteractive = true;

              jshReady.resolve();
            }
          }

          terminal.write(data);
        },
      })
    );

    terminal.onData(data => {
      // console.log('terminal onData', { data, isInteractive });

      if (isInteractive) {
        input.write(data);
      }
    });

    await jshReady.promise;

    return { process, output: internalOutput };
  }
}

/**
 * Cleans and formats terminal output while preserving structure and paths
 * Handles ANSI, OSC, and various terminal control sequences
 */
export function cleanTerminalOutput(input: string): string {
  // Step 1: Remove OSC sequences (including those with parameters)
  const removeOsc = input
    .replace(/\x1b\](\d+;[^\x07\x1b]*|\d+[^\x07\x1b]*)\x07/g, '')
    .replace(/\](\d+;[^\n]*|\d+[^\n]*)/g, '');

  // Step 2: Remove ANSI escape sequences and color codes more thoroughly
  const removeAnsi = removeOsc
    // Remove all escape sequences with parameters
    .replace(/\u001b\[[\?]?[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b\[[\?]?[0-9;]*[a-zA-Z]/g, '')
    // Remove color codes
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    // Clean up any remaining escape characters
    .replace(/\u001b/g, '')
    .replace(/\x1b/g, '');

  // Step 3: Clean up carriage returns and newlines
  const cleanNewlines = removeAnsi
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n');

  // Step 4: Add newlines at key breakpoints while preserving paths
  const formatOutput = cleanNewlines
    // Preserve prompt line
    .replace(/^([~\/][^\n❯]+)❯/m, '$1\n❯')
    // Add newline before command output indicators
    .replace(/(?<!^|\n)>/g, '\n>')
    // Add newline before error keywords without breaking paths
    .replace(/(?<!^|\n|\w)(error|failed|warning|Error|Failed|Warning):/g, '\n$1:')
    // Add newline before 'at' in stack traces without breaking paths
    .replace(/(?<!^|\n|\/)(at\s+(?!async|sync))/g, '\nat ')
    // Ensure 'at async' stays on same line
    .replace(/\bat\s+async/g, 'at async')
    // Add newline before npm error indicators
    .replace(/(?<!^|\n)(npm ERR!)/g, '\n$1');

  // Step 5: Clean up whitespace while preserving intentional spacing
  const cleanSpaces = formatOutput
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('\n');

  // Step 6: Final cleanup
  return cleanSpaces
    .replace(/\n{3,}/g, '\n\n') // Replace multiple newlines with double newlines
    .replace(/:\s+/g, ': ') // Normalize spacing after colons
    .replace(/\s{2,}/g, ' ') // Remove multiple spaces
    .replace(/^\s+|\s+$/g, '') // Trim start and end
    .replace(/\u0000/g, ''); // Remove null characters
}

export function newBoltShellProcess() {
  return new BoltShell();
}
