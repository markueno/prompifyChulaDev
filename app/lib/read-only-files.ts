/*
 * A template's read-only files, from the project's `.bolt/ignore` (gitignore syntax), which the
 * template import writes into the project (selectStarterTemplate.ts). The builder refuses AI writes
 * that would overwrite one (workbench.ts) and the server names them on every message
 * (stream-text.ts). The list file itself is protected too, so the AI cannot unlock the others.
 */
import ignore from 'ignore';

export const READ_ONLY_LIST_PATH = '.bolt/ignore';

/** Project-relative path, from a file store / WebContainer path (`/home/project-x/src/a.ts`). */
export const projectRelativePath = (path: string) => path.replace(/^\/home\/project[^/]*\//, '').replace(/^\//, '');

/** A test for project-relative paths; never matches anything when the project has no list. */
export function readOnlyMatcher(listContent: string | undefined): (relativePath: string) => boolean {
  if (!listContent?.trim()) {
    return () => false;
  }

  const patterns = listContent
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  const ig = ignore().add([...patterns, READ_ONLY_LIST_PATH]);

  return relativePath => {
    const path = projectRelativePath(relativePath);

    try {
      return path !== '' && ig.ignores(path);
    } catch {
      // `ignore` throws on paths it considers invalid (e.g. "../x"); those are never protected.
      return false;
    }
  };
}
