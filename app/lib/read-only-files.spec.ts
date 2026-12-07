import { describe, expect, it } from 'vitest';
import { projectRelativePath, readOnlyMatcher } from './read-only-files';

describe('readOnlyMatcher', () => {
  const isReadOnly = readOnlyMatcher('src/lib/data.ts\n# comment\n\nsrc/components/ui/**\nLICENSE\n');

  it('matches the listed files and globs, with or without the workdir prefix', () => {
    expect(isReadOnly('src/lib/data.ts')).toBe(true);
    expect(isReadOnly('/home/project-ab12/src/lib/data.ts')).toBe(true);
    expect(isReadOnly('src/components/ui/Button.tsx')).toBe(true);
    expect(isReadOnly('LICENSE')).toBe(true);
  });

  it('protects the list itself and leaves other files writable', () => {
    expect(isReadOnly('.bolt/ignore')).toBe(true);
    expect(isReadOnly('src/App.tsx')).toBe(false);
    expect(isReadOnly('src/lib/data-extra.ts')).toBe(false);
  });

  it('protects nothing without a list, and never throws on odd paths', () => {
    expect(readOnlyMatcher(undefined)('src/lib/data.ts')).toBe(false);
    expect(readOnlyMatcher('  \n')('src/lib/data.ts')).toBe(false);
    expect(isReadOnly('../outside.ts')).toBe(false);
  });

  it('strips workdir prefixes', () => {
    expect(projectRelativePath('/home/project/src/a.ts')).toBe('src/a.ts');
    expect(projectRelativePath('/home/project-x1/src/a.ts')).toBe('src/a.ts');
  });
});
