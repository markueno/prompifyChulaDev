import { describe, expect, it, vi } from 'vitest';
import { StreamingMessageParser, type ActionCallback, type ArtifactCallback } from './message-parser';

interface ExpectedResult {
  output: string;
  callbacks?: {
    onArtifactOpen?: number;
    onArtifactClose?: number;
    onActionOpen?: number;
    onActionClose?: number;
  };
}

describe('StreamingMessageParser', () => {
  it('should pass through normal text', () => {
    const parser = new StreamingMessageParser();
    expect(parser.parse('test_id', 'Hello, world!')).toBe('Hello, world!');
  });

  it('should allow normal HTML tags', () => {
    const parser = new StreamingMessageParser();
    expect(parser.parse('test_id', 'Hello <strong>world</strong>!')).toBe('Hello <strong>world</strong>!');
  });

  describe('no artifacts', () => {
    it.each<[string | string[], ExpectedResult | string]>([
      ['Foo bar', 'Foo bar'],
      ['Foo bar <', 'Foo bar '],
      ['Foo bar <p', 'Foo bar <p'],
      [['Foo bar <', 's', 'p', 'an>some text</span>'], 'Foo bar <span>some text</span>'],
    ])('should correctly parse chunks and strip out bolt artifacts (%#)', (input, expected) => {
      runTest(input, expected);
    });
  });

  describe('invalid or incomplete artifacts', () => {
    it.each<[string | string[], ExpectedResult | string]>([
      ['Foo bar <b', 'Foo bar '],
      ['Foo bar <ba', 'Foo bar <ba'],
      ['Foo bar <bol', 'Foo bar '],
      ['Foo bar <bolt', 'Foo bar '],
      ['Foo bar <bolta', 'Foo bar <bolta'],
      ['Foo bar <boltA', 'Foo bar '],
      ['Foo bar <boltArtifacs></boltArtifact>', 'Foo bar <boltArtifacs></boltArtifact>'],
      ['Before <oltArtfiact>foo</boltArtifact> After', 'Before <oltArtfiact>foo</boltArtifact> After'],
      ['Before <boltArtifactt>foo</boltArtifact> After', 'Before <boltArtifactt>foo</boltArtifact> After'],
    ])('should correctly parse chunks and strip out bolt artifacts (%#)', (input, expected) => {
      runTest(input, expected);
    });
  });

  describe('valid artifacts without actions', () => {
    it.each<[string | string[], ExpectedResult | string]>([
      [
        'Some text before <boltArtifact title="Some title" id="artifact_1">foo bar</boltArtifact> Some more text',
        {
          output: 'Some text before  Some more text',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
      [
        [
          'Some text before <boltArti',
          'fact',
          ' title="Some title" id="artifact_1" type="bundled" >foo</boltArtifact> Some more text',
        ],
        {
          output: 'Some text before  Some more text',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
      [
        [
          'Some text before <boltArti',
          'fac',
          't title="Some title" id="artifact_1"',
          ' ',
          '>',
          'foo</boltArtifact> Some more text',
        ],
        {
          output: 'Some text before  Some more text',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
      [
        [
          'Some text before <boltArti',
          'fact',
          ' title="Some title" id="artifact_1"',
          ' >fo',
          'o</boltArtifact> Some more text',
        ],
        {
          output: 'Some text before  Some more text',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
      [
        [
          'Some text before <boltArti',
          'fact tit',
          'le="Some ',
          'title" id="artifact_1">fo',
          'o',
          '<',
          '/boltArtifact> Some more text',
        ],
        {
          output: 'Some text before  Some more text',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
      [
        [
          'Some text before <boltArti',
          'fact title="Some title" id="artif',
          'act_1">fo',
          'o<',
          '/boltArtifact> Some more text',
        ],
        {
          output: 'Some text before  Some more text',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
      [
        'Before <boltArtifact title="Some title" id="artifact_1">foo</boltArtifact> After',
        {
          output: 'Before  After',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 0, onActionClose: 0 },
        },
      ],
    ])('should correctly parse chunks and strip out bolt artifacts (%#)', (input, expected) => {
      runTest(input, expected);
    });
  });

  describe('valid artifacts with actions', () => {
    it.each<[string | string[], ExpectedResult | string]>([
      [
        'Before <boltArtifact title="Some title" id="artifact_1"><boltAction type="shell">npm install</boltAction></boltArtifact> After',
        {
          output: 'Before  After',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 1, onActionClose: 1 },
        },
      ],
      [
        'Before <boltArtifact title="Some title" id="artifact_1"><boltAction type="shell">npm install</boltAction><boltAction type="file" filePath="index.js">some content</boltAction></boltArtifact> After',
        {
          output: 'Before  After',
          callbacks: { onArtifactOpen: 1, onArtifactClose: 1, onActionOpen: 2, onActionClose: 2 },
        },
      ],
    ])('should correctly parse chunks and strip out bolt artifacts (%#)', (input, expected) => {
      runTest(input, expected);
    });
  });

  describe('actions without a <boltArtifact> (seen from DeepSeek)', () => {
    function parseStreamed(message: string) {
      const actions: string[] = [];
      let opened = 0;
      let closed = 0;
      const parser = new StreamingMessageParser({
        artifactElement: () => '[card]',
        callbacks: {
          onArtifactOpen: () => opened++,
          onArtifactClose: () => closed++,
          onActionClose: ({ action }) =>
            actions.push(
              `${action.type}${'filePath' in action ? ` ${action.filePath}` : ''}: ${action.content.trim()}`
            ),
        },
      });
      let output = '';

      for (let i = 1; i <= message.length; i++) {
        output += parser.parse('m', message.slice(0, i), true);
      }

      return { actions, opened, closed, output };
    }

    it('runs actions inside a <boltAction id title> wrapper', () => {
      const result = parseStreamed(
        'Fixing.\n<boltAction id="fix" title="Fix">\n<boltAction type="shell">rm -f a.tsx</boltAction>\n' +
          '<boltAction type="file" filePath="src/b.ts">export {};</boltAction>\n</boltAction>\nDone.'
      );

      expect(result.actions).toEqual(['shell: rm -f a.tsx', 'file src/b.ts: export {};']);
      expect([result.opened, result.closed]).toEqual([1, 1]);
      expect(result.output).toBe('Fixing.\n[card]\nDone.');
    });

    it('runs a bare action and shows one card for several wrappers', () => {
      const result = parseStreamed(
        '<boltAction type="shell">npm install</boltAction> then ' +
          '<boltAction id="x" title="X"><boltAction type="start">npm run dev</boltAction></boltAction> end'
      );

      expect(result.actions).toEqual(['shell: npm install', 'start: npm run dev']);
      expect([result.opened, result.closed]).toEqual([2, 2]);
      expect(result.output).toBe('[card] then  end');
    });

    it('keeps the actions after a wrapper the model forgot to close', () => {
      const result = parseStreamed(
        '<boltAction id="a" title="A"><boltAction type="file" filePath="x.ts">x</boltAction>' +
          '<boltAction id="b" title="B"><boltAction type="file" filePath="y.ts">y</boltAction></boltAction>' +
          '<boltAction id="c" title="C"><boltAction type="start">npm run dev</boltAction></boltAction>'
      );

      expect(result.actions).toEqual(['file x.ts: x', 'file y.ts: y', 'start: npm run dev']);
      expect(result.output).toBe('[card]');
    });

    it('skips a wrapper inside a real artifact', () => {
      const result = parseStreamed(
        '<boltArtifact id="r" title="R"><boltAction id="w" title="W"><boltAction type="shell">npm install</boltAction>' +
          '</boltAction><boltAction type="file" filePath="z.ts">z</boltAction></boltArtifact>'
      );

      expect(result.actions).toEqual(['shell: npm install', 'file z.ts: z']);
    });

    it('leaves action-like text in user messages alone', () => {
      const opened: string[] = [];
      const parser = new StreamingMessageParser({
        artifactElement: () => '[card]',
        callbacks: { onArtifactOpen: data => opened.push(data.id) },
      });
      const text = 'create them in ONE <boltAction type="data"> before the start action, then the rest';

      expect(parser.parse('user-1', text)).toBe(text);
      expect(opened).toEqual([]);
    });

    it('leaves look-alike text alone', () => {
      expect(parseStreamed('a <boltActionz> b').output).toBe('a <boltActionz> b');
    });
  });
});

function runTest(input: string | string[], outputOrExpectedResult: string | ExpectedResult) {
  let expected: ExpectedResult;

  if (typeof outputOrExpectedResult === 'string') {
    expected = { output: outputOrExpectedResult };
  } else {
    expected = outputOrExpectedResult;
  }

  const callbacks = {
    onArtifactOpen: vi.fn<ArtifactCallback>(data => {
      expect(data).toMatchSnapshot('onArtifactOpen');
    }),
    onArtifactClose: vi.fn<ArtifactCallback>(data => {
      expect(data).toMatchSnapshot('onArtifactClose');
    }),
    onActionOpen: vi.fn<ActionCallback>(data => {
      expect(data).toMatchSnapshot('onActionOpen');
    }),
    onActionClose: vi.fn<ActionCallback>(data => {
      expect(data).toMatchSnapshot('onActionClose');
    }),
  };

  const parser = new StreamingMessageParser({
    artifactElement: () => '',
    callbacks,
  });

  let message = '';

  let result = '';

  const chunks = Array.isArray(input) ? input : input.split('');

  for (const chunk of chunks) {
    message += chunk;

    result += parser.parse('message_1', message);
  }

  for (const name in expected.callbacks) {
    const callbackName = name;

    expect(callbacks[callbackName as keyof typeof callbacks]).toHaveBeenCalledTimes(
      expected.callbacks[callbackName as keyof typeof expected.callbacks] ?? 0
    );
  }

  expect(result).toEqual(expected.output);
}
