/*
 * DeepSeek models sometimes stop writing <boltAction> tags and switch to their own built-in tool-call
 * markup ("DSML"), e.g.
 *
 *   <｜DSML｜function_calls>
 *   <｜DSML｜invoke name="boltAction">
 *   <｜DSML｜parameter name="filePath" string="true">src/App.tsx</｜DSML｜parameter>
 *   <｜DSML｜parameter name="type" string="true">file</｜DSML｜parameter>
 *   </｜DSML｜invoke>
 *   </｜DSML｜function_calls>
 *
 * (seen with doubled bars, a space before the tag name, and `calls` for `function_calls`). The builder
 * does not understand it, so the raw markup was shown in the chat and nothing ran. Worse, once one
 * such reply was in the history the model copied it in every following reply.
 *
 * normalizeDsml() turns each complete DSML block into <boltAction> tags when it carries everything an
 * action needs, and into a short note when it does not (often the model wrote only the file name and
 * no content). It is used on the AI's replies before they are parsed, on the history before it is
 * sent back to the model, and by the chat route to decide whether to ask the model to redo the reply.
 */

export const DSML_SKIPPED_NOTE =
  '\n\n_(The AI wrote a step in a format the builder cannot run, so that step was skipped.)_\n\n';

// Any DSML tag: `<｜DSML｜invoke …>`, `</｜｜DSML｜｜ parameter>`, also with ASCII bars.
const DSML_TAG = /<(\/?)\s*[｜|]+\s*DSML\s*[｜|]+\s*([A-Za-z_]+)([^>]*)>/g;

// Something at the end of a streaming reply that may still become a DSML tag: `<`, `</`, `<｜DS`…
const PARTIAL_TAG_AT_END = /<\/?\s*(?:[｜|][^<>]*)?$/;

// Where the model went back to the builder's own tags; an unclosed DSML block ends there.
const BOLT_TAG = /<\/?bolt(?:Artifact|Action)\b/g;

export interface DsmlResult {
  text: string;

  // DSML blocks found (complete ones only).
  blocks: number;

  // Actions recovered from them.
  converted: number;

  // Calls that could not become an action (missing content, unknown kind).
  skipped: number;
}

interface DsmlTag {
  closing: boolean;
  name: string;
  attrs: string;
  start: number;
  end: number;
}

export function hasDsml(text: string): boolean {
  DSML_TAG.lastIndex = 0;
  return DSML_TAG.test(text);
}

/**
 * `final`: the reply is complete. While it is still streaming (`final` false) an unfinished DSML block
 * at the end is held back, and so is anything that may be the start of one; the result is always a
 * prefix of the result for the longer text, which the streaming parser relies on.
 */
export function normalizeDsml(text: string, final = true): DsmlResult {
  const result: DsmlResult = { text, blocks: 0, converted: 0, skipped: 0 };

  if (!text.includes('DSML')) {
    if (!final) {
      result.text = holdBackPartialTag(text);
    }

    return result;
  }

  const tags: DsmlTag[] = [];
  DSML_TAG.lastIndex = 0;

  for (let m = DSML_TAG.exec(text); m; m = DSML_TAG.exec(text)) {
    tags.push({
      closing: m[1] === '/',
      name: m[2].toLowerCase(),
      attrs: m[3],
      start: m.index,
      end: m.index + m[0].length,
    });
  }

  let out = '';
  let cursor = 0;
  let t = 0;

  while (t < tags.length) {
    const blockStart = tags[t].start;
    let depth = 0;
    let blockEnd = -1;
    let k = t;

    // A block runs from its first DSML tag until every tag it opened is closed again.
    for (; k < tags.length; k++) {
      const tag = tags[k];

      if (tag.closing) {
        depth = Math.max(0, depth - 1);
      } else {
        depth++;
      }

      if (depth === 0) {
        blockEnd = tag.end;
        break;
      }
    }

    if (blockEnd === -1) {
      // An unclosed block ends where the model's own <boltArtifact>/<boltAction> tags start again.
      BOLT_TAG.lastIndex = tags[t].end;

      const boltTag = BOLT_TAG.exec(text);

      if (boltTag) {
        blockEnd = boltTag.index;
        k = t;

        while (k + 1 < tags.length && tags[k + 1].start < blockEnd) {
          k++;
        }
      }
    }

    if (blockEnd === -1) {
      if (!final) {
        // Still streaming: show nothing from here on until the block is complete.
        result.text = out + text.slice(cursor, blockStart);
        return result;
      }

      blockEnd = text.length;
      k = tags.length - 1;
    }

    out += text.slice(cursor, blockStart);

    const block = convertBlock(text, tags.slice(t, k + 1), blockEnd);
    result.blocks++;
    result.converted += block.actions.length;
    result.skipped += block.skipped;
    out += block.actions.join('\n');

    if (block.skipped > 0) {
      out += DSML_SKIPPED_NOTE;
    }

    cursor = blockEnd;
    t = k + 1;
  }

  out += text.slice(cursor);
  result.text = final ? out : holdBackPartialTag(out);

  return result;
}

function holdBackPartialTag(text: string): string {
  const lastOpen = text.lastIndexOf('<');

  return lastOpen !== -1 && PARTIAL_TAG_AT_END.test(text.slice(lastOpen)) ? text.slice(0, lastOpen) : text;
}

function attr(attrs: string, name: string): string | undefined {
  return attrs.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i'))?.[1];
}

const FILE_TOOL_NAMES = /^(file|write_?file|create_?file|edit_?file|save_?file)$/i;
const SHELL_TOOL_NAMES = /^(shell|bash|terminal|run|run_?command|execute(_?command)?)$/i;

function convertBlock(text: string, tags: DsmlTag[], blockEnd: number): { actions: string[]; skipped: number } {
  const actions: string[] = [];
  let skipped = 0;

  const invokes: Array<{ open: DsmlTag; inner: DsmlTag[]; bodyEnd: number }> = [];

  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];

    if (tag.name !== 'invoke' || tag.closing) {
      continue;
    }

    const inner: DsmlTag[] = [];
    let j = i + 1;

    while (j < tags.length && tags[j].name !== 'invoke') {
      inner.push(tags[j]);
      j++;
    }

    // The invoke's body ends at its own close tag, else at the wrapper's close tag, else with the block.
    const closer = tags[j];
    const wrapperClose = inner.find(x => x.closing && x.name !== 'parameter');
    const bodyEnd =
      closer && closer.name === 'invoke' && closer.closing ? closer.start : (wrapperClose?.start ?? blockEnd);

    invokes.push({ open: tag, inner: inner.filter(x => x.start < bodyEnd), bodyEnd });
    i = closer && closer.closing ? j : j - 1;
  }

  for (const { open, inner, bodyEnd } of invokes) {
    const params: Record<string, string> = {};
    let loose = '';
    let pos = open.end;
    let openParam: DsmlTag | undefined;

    for (const tag of inner) {
      if (tag.name === 'parameter' && !tag.closing) {
        loose += text.slice(pos, tag.start);
        openParam = tag;
        pos = tag.end;
      } else if (tag.name === 'parameter' && tag.closing && openParam) {
        const name = attr(openParam.attrs, 'name');

        if (name) {
          params[name] = text.slice(pos, tag.start);
        }

        openParam = undefined;
        pos = tag.end;
      } else {
        loose += text.slice(pos, tag.start);
        pos = tag.end;
      }
    }

    if (openParam) {
      const name = attr(openParam.attrs, 'name');

      if (name) {
        params[name] = text.slice(pos, bodyEnd);
      }
    } else {
      loose += text.slice(pos, bodyEnd);
    }

    const action = toBoltAction(open.attrs, params, loose);

    if (action) {
      actions.push(action);
    } else {
      skipped++;
    }
  }

  // A block with no invoke at all (only a stray wrapper) still produced nothing runnable.
  if (invokes.length === 0) {
    skipped++;
  }

  return { actions, skipped };
}

function pick(params: Record<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = params[name];

    if (value !== undefined && value.trim() !== '') {
      return value;
    }
  }

  return undefined;
}

function toBoltAction(invokeAttrs: string, params: Record<string, string>, loose: string): string | undefined {
  const toolName = attr(invokeAttrs, 'name') ?? '';
  const filePath = (pick(params, 'filePath', 'file_path', 'path') ?? attr(invokeAttrs, 'filePath'))?.trim();
  let type = (pick(params, 'type') ?? attr(invokeAttrs, 'type'))?.trim().toLowerCase();

  if (!type) {
    if (filePath || FILE_TOOL_NAMES.test(toolName)) {
      type = 'file';
    } else if (SHELL_TOOL_NAMES.test(toolName)) {
      type = 'shell';
    } else if (/^(start|data)$/i.test(toolName)) {
      type = toolName.toLowerCase();
    }
  }

  const content = pick(params, 'content', 'code', 'contents', 'text', 'body', 'command', 'tables') ?? loose;
  const body = trimOuterBlankLines(content);

  if (body.trim() === '') {
    return undefined;
  }

  switch (type) {
    case 'file':
      return filePath ? `<boltAction type="file" filePath="${filePath}">\n${body}\n</boltAction>` : undefined;
    case 'shell':
    case 'start':
    case 'data':
      return `<boltAction type="${type}">\n${body}\n</boltAction>`;
    default:
      return undefined;
  }
}

function trimOuterBlankLines(value: string): string {
  return value.replace(/^\s*\n/, '').replace(/\n\s*$/, '');
}
