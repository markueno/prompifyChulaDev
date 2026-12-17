import { describe, expect, it } from 'vitest';
import { isNetworkError } from './network-errors';

describe('isNetworkError', () => {
  it('recognises a failed npm download (from a real preview terminal, 2026-12-16)', () => {
    const output = `npm error code ECONNRESET
npm error errno ECONNRESET
npm error network request to https://codeload.github.com/prompifysup-hub/crm-kit/tar.gz/refs/tags/v1.0.0 failed, reason: socket hang up
npm error network This is a problem related to network connectivity.`;

    expect(isNetworkError(output)).toBe(true);
  });

  it('recognises other network failures', () => {
    expect(isNetworkError('npm ERR! code ETIMEDOUT')).toBe(true);
    expect(isNetworkError('getaddrinfo ENOTFOUND registry.npmjs.org')).toBe(true);
    expect(isNetworkError('Error: socket hang up')).toBe(true);
  });

  it('leaves code errors to the auto-fix', () => {
    expect(isNetworkError("src/App.tsx:69:11 - error TS2339: Property 'data' does not exist")).toBe(false);
    expect(isNetworkError('jsh: command not found: vite')).toBe(false);
    expect(isNetworkError('Failed to resolve import "react-dom/client"')).toBe(false);
    expect(isNetworkError('The network tab shows a 404 for /api/orders')).toBe(false);
  });
});
