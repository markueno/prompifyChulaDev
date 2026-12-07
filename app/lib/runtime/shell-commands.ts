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
