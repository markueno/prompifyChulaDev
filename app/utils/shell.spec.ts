import type { WebContainerProcess } from '@webcontainer/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ITerminal } from '~/types/terminal';
import { isDevServerCommand } from '~/lib/runtime/shell-commands';
import { BoltShell, parseOscEvents } from './shell';

vi.mock('~/lib/diagnostics/clientTrace', () => ({
  trace: () => undefined,
  traceStart: () => () => undefined,
}));

const PROMPT = '\x1b]654;prompt\x07';
const INTERACTIVE = '\x1b]654;interactive\x07';
const exitReport = (code: number) => `\x1b]654;exit=-1:${code}\x07`;

/*
 * A stand-in for jsh: commands typed into the terminal are recorded; the test decides when each one
 * ends. Ctrl+C ends the running command with 130, or just shows a new prompt. Like the real one, it
 * often sends "command ended" and the next prompt in ONE piece of output.
 */
class FakeJsh {
  typed: string[] = [];
  running: string | undefined;
  ctrlC = 0;
  #controller!: ReadableStreamDefaultController<string>;
  readonly reader: ReadableStreamDefaultReader<string>;

  constructor() {
    const stream = new ReadableStream<string>({
      start: controller => {
        this.#controller = controller;
      },
    });
    this.reader = stream.getReader();
  }

  readonly terminal: ITerminal = {
    reset: () => undefined,
    write: () => undefined,
    onData: () => undefined,
    input: (data: string) => {
      if (data === '\x03') {
        this.ctrlC++;

        if (this.running) {
          this.end(130);
        } else {
          this.emit(`^C\r\n${PROMPT}`);
        }

        return;
      }

      this.running = data.trim();
      this.typed.push(this.running);
      this.emit(`${this.running}\r\n`);
    },
  };

  emit(text: string) {
    this.#controller.enqueue(text);
  }

  start() {
    this.emit(`${INTERACTIVE}~/project ${PROMPT}`);
  }

  end(code: number, output = '') {
    this.running = undefined;
    this.emit(`${output}${exitReport(code)}\r\n~/project ${PROMPT}`);
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function untilTyped(jsh: FakeJsh, count: number) {
  for (let i = 0; i < 200 && jsh.typed.length < count; i++) {
    await tick();
  }

  expect(jsh.typed.length).toBe(count);
}

async function newShell() {
  const jsh = new FakeJsh();
  const shell = new BoltShell();
  const attached = shell.attach({} as WebContainerProcess, jsh.reader, jsh.terminal);
  jsh.start();
  await attached;

  return { jsh, shell };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parseOscEvents', () => {
  it('finds every report in one piece of output, not just the first', () => {
    expect(parseOscEvents(`done${exitReport(1)}\r\n~ ${PROMPT}`)).toEqual([
      { name: 'exit', exitCode: 1 },
      { name: 'prompt' },
    ]);
  });
});

describe('BoltShell', () => {
  it("gives each command its own exit code when 'ended' and the prompt arrive together", async () => {
    const { jsh, shell } = await newShell();

    const first = shell.executeCommand('s', 'npm install');
    await untilTyped(jsh, 1);
    jsh.end(1, 'npm error code ECONNRESET\r\n');

    expect((await first)?.exitCode).toBe(1);
    expect((await first)?.output).toContain('ECONNRESET');

    const second = shell.executeCommand('s', 'npm run build');
    await untilTyped(jsh, 2);
    jsh.end(0);

    expect((await second)?.exitCode).toBe(0);
  });

  it('lets an install finish: the next command waits instead of pressing Ctrl+C', async () => {
    const { jsh, shell } = await newShell();

    const install = shell.executeCommand('s', 'npm ci');
    await untilTyped(jsh, 1);

    const ctrlCBefore = jsh.ctrlC;
    const next = shell.executeCommand('s', 'npm install zod');
    await tick();
    await tick();

    expect(jsh.ctrlC).toBe(ctrlCBefore);
    expect(jsh.typed).toEqual(['npm ci']);

    jsh.end(0);
    expect((await install)?.exitCode).toBe(0);

    await untilTyped(jsh, 2);
    expect(jsh.typed[1]).toBe('npm install zod');
    jsh.end(0);
    expect((await next)?.exitCode).toBe(0);
  });

  it('stops a dev server for the next command and tells the dev server it was stopped', async () => {
    const { jsh, shell } = await newShell();
    const stopped = vi.fn();

    const server = shell.executeCommand('s', 'npm run dev', stopped, { longRunning: true });
    await untilTyped(jsh, 1);

    const next = shell.executeCommand('s', 'npm install zod');

    expect((await server)?.exitCode).toBe(130);
    expect(stopped).toHaveBeenCalledTimes(1);

    await untilTyped(jsh, 2);
    jsh.end(0);
    expect((await next)?.exitCode).toBe(0);
  });

  it('runs commands that arrive together one after another, each with its own result (no 0 ms "finished")', async () => {
    const { jsh, shell } = await newShell();

    const server = shell.executeCommand('s', 'npm run dev', undefined, { longRunning: true });
    await untilTyped(jsh, 1);

    // Three callers at once while the dev server runs (seen in production: four, stuck 9 minutes).
    const a = shell.executeCommand('s', 'npm install');
    const b = shell.executeCommand('s', 'npm run dev', undefined, { longRunning: true });
    const c = shell.executeCommand('s', 'npm run dev', undefined, { longRunning: true });

    expect((await server)?.exitCode).toBe(130);

    await untilTyped(jsh, 2);
    expect(jsh.typed[1]).toBe('npm install');
    jsh.end(0);
    expect((await a)?.exitCode).toBe(0);

    // b starts, but c already waits behind it, so b is stopped at once and c is the one left running.
    expect((await b)?.exitCode).toBe(130);
    await untilTyped(jsh, 4);
    expect(jsh.typed.slice(2)).toEqual(['npm run dev', 'npm run dev']);
    expect(jsh.running).toBe('npm run dev');

    jsh.end(0);
    expect((await c)?.exitCode).toBe(0);
  });

  it('never types into a busy terminal: waits for the prompt, pressing Ctrl+C if it does not come', async () => {
    vi.useFakeTimers();

    const { jsh, shell } = await newShell();

    // Something typed by hand is still running in the terminal.
    jsh.terminal.input('npm view react');
    jsh.typed = [];

    const next = shell.executeCommand('s', 'npm install');
    await vi.advanceTimersByTimeAsync(10);

    // The hand-typed command was stopped (exit 130 that is not taken as npm install's result).
    expect(jsh.ctrlC).toBe(1);
    expect(jsh.typed).toEqual(['npm install']);

    jsh.end(0);
    expect((await next)?.exitCode).toBe(0);
  });

  it('stops a command that keeps the line busy for more than 10 minutes', async () => {
    vi.useFakeTimers();

    const { jsh, shell } = await newShell();

    const stuck = shell.executeCommand('s', 'npx create-something');
    await vi.advanceTimersByTimeAsync(10);

    const ctrlCBefore = jsh.ctrlC;
    const next = shell.executeCommand('s', 'npm install');
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(jsh.ctrlC).toBe(ctrlCBefore);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(jsh.ctrlC).toBeGreaterThan(ctrlCBefore);
    expect((await stuck)?.exitCode).toBe(130);

    await vi.advanceTimersByTimeAsync(10);
    jsh.end(0);
    expect((await next)?.exitCode).toBe(0);
  });
});

describe('isDevServerCommand', () => {
  it('recognises commands that end by starting a dev server', () => {
    expect(isDevServerCommand('npm run dev')).toBe(true);
    expect(isDevServerCommand('npm install && npm run dev')).toBe(true);
    expect(isDevServerCommand('npx vite --port 3000')).toBe(true);
    expect(isDevServerCommand('npm start')).toBe(true);
  });

  it('leaves commands that end by themselves alone', () => {
    expect(isDevServerCommand('npm install')).toBe(false);
    expect(isDevServerCommand('npm run dev-setup')).toBe(false);
    expect(isDevServerCommand('npm run build')).toBe(false);
    expect(isDevServerCommand('npm run dev && echo done ; npm install')).toBe(false);
  });
});
