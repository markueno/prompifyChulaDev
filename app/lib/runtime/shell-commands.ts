/*
 * Shell commands from the AI that are skipped instead of run (see the 'shell' case in
 * action-runner.ts): the AI never sees their output, and running one stops the dev server.
 */

// Look-around commands: they only print things.
const READ_ONLY = new Set([
  'grep',
  'rg',
  'ls',
  'cat',
  'head',
  'tail',
  'find',
  'curl',
  'wget',
  'echo',
  'wc',
  'pwd',
  'tree',
  'stat',
  'which',
]);

// Build and type-check runs, which Prompify's own build check replaces.
const CHECK =
  /^(npm (run )?(build|typecheck|type-check|lint|test)|pnpm (run )?(build|typecheck|lint|test)|yarn (build|typecheck|lint|test)|npx (tsc|vite build|eslint)|tsc|vite build|eslint)\b/;

/**
 * True when every step of the command (split on && ; ||, ignoring pipes into others) is a
 * read-only or build/type-check command. A command that also does real work (npm install,
 * mkdir, node scripts) still runs.
 */
export function isPointlessShellCommand(command: string): boolean {
  const steps = command
    .split(/&&|\|\||;|\n/)
    .map(step =>
      step
        .split('|')[0]
        .replace(/\s2>&1|\s2>\/dev\/null/g, '')
        .trim()
    )
    .filter(Boolean);

  return (
    steps.length > 0 &&
    // A step that writes to a file (echo x > file) does real work.
    steps.every(step => !step.includes('>') && (READ_ONLY.has(step.split(/\s+/)[0]) || CHECK.test(step)))
  );
}

/**
 * True when the command leaves a quote open, so the shell would wait for the rest of it forever.
 *
 * Seen 2026-12-15: the AI ran prose into a command (`cat src/prompify-preview.ts I'll continue by
 * installing…`). The apostrophe opened a quote that never closed, the terminal sat at its
 * continuation prompt, and the builder waited on it with no end. Such a command can never do what
 * was meant, so it is skipped like the pointless ones.
 *
 * Heredocs are left alone: their bodies are free text in which an apostrophe is fine.
 */
export function hasUnclosedQuote(command: string): boolean {
  if (command.includes('<<')) {
    return false;
  }

  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }

      continue;
    }

    if (ch === '\\') {
      i++;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      }

      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(command[i - 1]))) {
      // A comment runs to the end of the line; an apostrophe in it opens nothing.
      const end = command.indexOf('\n', i);

      if (end === -1) {
        break;
      }

      i = end;
    }
  }

  return quote !== null;
}

/** Shell commands the builder skips instead of running. */
export function shouldSkipShellCommand(command: string): boolean {
  return isPointlessShellCommand(command) || hasUnclosedQuote(command);
}

// A dev server: runs until stopped. `npm install && npm run dev` counts too (its last step).
const DEV_SERVER =
  /^(npm (run )?(dev|start|preview|serve)|pnpm (run )?(dev|start|preview)|yarn (dev|start|preview)|npx (vite|serve|next dev)|vite|serve)(\s|$)/;

/**
 * True when the command ends by starting a dev server, which never ends by itself. The AI sometimes
 * writes one as a plain shell action instead of a start action; the terminal must treat it as
 * long-running (the next command stops it) instead of waiting for it to finish.
 */
export function isDevServerCommand(command: string): boolean {
  const steps = command
    .split(/&&|\|\||;|\n/)
    .map(step => step.trim())
    .filter(Boolean);

  return steps.length > 0 && DEV_SERVER.test(steps[steps.length - 1]);
}
