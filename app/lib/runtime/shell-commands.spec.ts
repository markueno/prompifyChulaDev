import { describe, expect, it } from 'vitest';
import { hasUnclosedQuote, isPointlessShellCommand, shouldSkipShellCommand } from './shell-commands';

describe('isPointlessShellCommand', () => {
  it.each([
    'npm run build 2>&1 | tail -25',
    'npm run build',
    'npx tsc --noEmit',
    'grep -rn "availability" src/App.tsx 2>/dev/null | head -20',
    'ls -la src/dashboard/ 2>&1; echo "---"; grep -n "DashboardPage" src/App.tsx',
    'curl -s -o /dev/null -w "%{http_code}" http://localhost:5173/ 2>&1; echo " <- root status"',
  ])('skips %s', command => {
    expect(isPointlessShellCommand(command)).toBe(true);
  });

  it.each([
    'npm install',
    'npm install date-fns && npm run build',
    'mkdir -p src/dashboard',
    'echo "VITE_X=1" > .env',
    'node scripts/seed.js',
    'npm run dev',
    '',
  ])('runs %s', command => {
    expect(isPointlessShellCommand(command)).toBe(false);
  });
});

describe('hasUnclosedQuote', () => {
  it.each([
    "cat src/prompify-preview.ts I'll continue by installing dependencies and rewriting",
    'echo "unterminated',
    "npm install x && echo 'oops",
  ])('flags %s', command => {
    expect(hasUnclosedQuote(command)).toBe(true);
    expect(shouldSkipShellCommand(command)).toBe(true);
  });

  it.each([
    'npm install',
    `echo "it's fine" > notes.txt`,
    `node -e 'console.log("hi")'`,
    "mkdir -p src # don't worry",
    "cat > a.txt <<'EOF'\nI'll be fine\nEOF",
    'echo \\"escaped',
  ])('accepts %s', command => {
    expect(hasUnclosedQuote(command)).toBe(false);
  });
});
