import { describe, expect, it } from 'vitest';
import { DSML_SKIPPED_NOTE, hasDsml, normalizeDsml } from './dsml';
import { StreamingMessageParser } from './message-parser';

// Copied from a real reply (DeepSeek V4 Flash, 2026-12-16): the file name, but no content.
const EMPTY_FILE_CALL = `I'll redesign the customer portal.

<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="boltAction">
<｜｜DSML｜｜ parameter name="filePath" string="true">src/components/portal/CustomerPortal.tsx</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="type" string="true">file</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;

const FULL_FILE_CALL = `Here it is.
<｜DSML｜function_calls>
<｜DSML｜invoke name="boltAction">
<｜DSML｜parameter name="type" string="true">file</｜DSML｜parameter>
<｜DSML｜parameter name="filePath" string="true">src/App.tsx</｜DSML｜parameter>
<｜DSML｜parameter name="content" string="true">export const App = () => <div>Hi</div>;
</｜DSML｜parameter>
</｜DSML｜invoke>
</｜DSML｜function_calls>
Done.`;

// Also from the real chat: the type written inside the name, the JSON as the invoke's body.
const DATA_CALL = `Fixing the table.

<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="boltAction type="data">
{"tables":[{"tableName":"order_messages","columns":[{"name":"text","type":"text"}]}]}
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;

describe('normalizeDsml', () => {
  it('leaves replies without DSML alone', () => {
    const text = 'Hello <boltArtifact id="a" title="A"><boltAction type="shell">npm i</boltAction></boltArtifact>';

    expect(normalizeDsml(text)).toEqual({ text, blocks: 0, converted: 0, skipped: 0 });
    expect(hasDsml(text)).toBe(false);
  });

  it('replaces a call with no content by a note', () => {
    const result = normalizeDsml(EMPTY_FILE_CALL);

    expect(hasDsml(EMPTY_FILE_CALL)).toBe(true);
    expect(result).toMatchObject({ blocks: 1, converted: 0, skipped: 1 });
    expect(result.text).toBe(`I'll redesign the customer portal.\n\n${DSML_SKIPPED_NOTE}`);
    expect(result.text).not.toContain('DSML');
  });

  it('turns a complete file call into a file action', () => {
    const result = normalizeDsml(FULL_FILE_CALL);

    expect(result).toMatchObject({ blocks: 1, converted: 1, skipped: 0 });
    expect(result.text).toBe(
      'Here it is.\n<boltAction type="file" filePath="src/App.tsx">\nexport const App = () => <div>Hi</div>;\n</boltAction>\nDone.'
    );
  });

  it('turns a data call whose JSON is the body into a data action', () => {
    const result = normalizeDsml(DATA_CALL);

    expect(result).toMatchObject({ converted: 1, skipped: 0 });
    expect(result.text).toContain(
      '<boltAction type="data">\n{"tables":[{"tableName":"order_messages","columns":[{"name":"text","type":"text"}]}]}\n</boltAction>'
    );
  });

  it('understands ASCII bars and shell tool names', () => {
    const text =
      '<|DSML|function_calls><|DSML|invoke name="run_command"><|DSML|parameter name="command">npm run build</|DSML|parameter></|DSML|invoke></|DSML|function_calls>';

    expect(normalizeDsml(text).text).toBe('<boltAction type="shell">\nnpm run build\n</boltAction>');
  });

  it('ends an unclosed block where the builder tags start again', () => {
    const text = `${DATA_CALL.replace(/<\/｜｜DSML｜｜ (invoke|calls)>\n?/g, '')}\n<boltArtifact id="x" title="X"></boltArtifact>`;
    const streaming = normalizeDsml(text, false);

    expect(streaming.converted).toBe(1);
    expect(streaming.text).toContain('<boltAction type="data">');
    expect(streaming.text.endsWith('<boltArtifact id="x" title="X"></boltArtifact>')).toBe(true);
  });

  it('holds back an unfinished block while streaming, and finishes it at the end', () => {
    const partial = EMPTY_FILE_CALL.slice(0, EMPTY_FILE_CALL.indexOf('</｜｜DSML｜｜ invoke>'));

    expect(normalizeDsml(partial, false).text).toBe(`I'll redesign the customer portal.\n\n`);
    expect(normalizeDsml(partial, true).text).toBe(`I'll redesign the customer portal.\n\n${DSML_SKIPPED_NOTE}`);
  });

  it('gives a growing prefix as the reply streams in', () => {
    const full = `${FULL_FILE_CALL}\n\n${EMPTY_FILE_CALL}\nThe end.`;
    let previous = '';

    for (let i = 1; i <= full.length; i++) {
      const text = normalizeDsml(full.slice(0, i), false).text;

      expect(text.startsWith(previous)).toBe(true);
      previous = text;
    }

    expect(normalizeDsml(full, true).text.startsWith(previous)).toBe(true);
  });
});

describe('StreamingMessageParser with DSML replies', () => {
  function run(chunks: string[]) {
    const actions: Array<{ type: string; filePath?: string; content: string }> = [];
    const parser = new StreamingMessageParser({
      artifactElement: () => '[card]',
      callbacks: {
        onActionClose: ({ action }) =>
          actions.push({
            type: action.type,
            filePath: 'filePath' in action ? action.filePath : undefined,
            content: action.content,
          }),
      },
    });
    let text = '';
    let shown = '';

    chunks.forEach((_, index) => {
      text += chunks[index];
      shown += parser.parse('m1', text, true, index === chunks.length - 1);
    });

    return { actions, shown };
  }

  it('runs the file a DSML reply wrote, streamed in small pieces', () => {
    const chunks = FULL_FILE_CALL.match(/[\s\S]{1,7}/g)!;
    const { actions, shown } = run(chunks);

    expect(actions).toEqual([
      { type: 'file', filePath: 'src/App.tsx', content: 'export const App = () => <div>Hi</div>;\n' },
    ]);
    expect(shown).toBe('Here it is.\n[card]\nDone.');
  });

  it('shows the note, not the markup, for a call that cannot run', () => {
    const { actions, shown } = run(EMPTY_FILE_CALL.match(/[\s\S]{1,5}/g)!);

    expect(actions).toEqual([]);
    expect(shown).not.toContain('DSML');
    expect(shown).toContain('format the builder cannot run');
  });
});
