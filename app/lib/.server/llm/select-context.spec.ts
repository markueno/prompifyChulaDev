import { describe, expect, it } from 'vitest';
import { CODE_CONTEXT_BUDGET_CHARS, selectContext } from './select-context';
import type { FileMap } from './constants';

const file = (content: string) => ({ type: 'file' as const, content, isBinary: false });
const user = {
  id: '1',
  role: 'user' as const,
  content: '[Model: deepseek-v4-flash]\n\n[Provider: Deepseek]\n\nadd a dashboard',
};

describe('selectContext', () => {
  it('gives the whole project when it fits, without assets, docs or .bolt notes', async () => {
    const files: FileMap = {
      '/home/project-abc/src/App.tsx': file('export default function App() {}'),
      '/home/project-abc/src/config/app.ts': file('export const APP = {};'),
      '/home/project-abc/package.json': file('{}'),
      '/home/project-abc/public/logo.svg': file('<svg/>'),
      '/home/project-abc/README.md': file('# readme'),
      '/home/project-abc/.bolt/prompt': file('notes'),
      '/home/project-abc/src': { type: 'folder' },
    };
    const result = await selectContext({ messages: [user] as any, files, summary: '' });

    expect(Object.keys(result).sort()).toEqual(['package.json', 'src/App.tsx', 'src/config/app.ts']);
    expect(result['src/App.tsx']).toEqual(file('export default function App() {}'));
  });

  it('has a budget that fits the Appointments template (about 183k characters)', () => {
    expect(CODE_CONTEXT_BUDGET_CHARS).toBeGreaterThanOrEqual(190_000);
  });
});
