import type { WizardChoices } from '~/lib/stores/vertical';
import { buildTemplateTheme } from '~/lib/template-theme';

/*
 * Applies the wizard's choices to a template's files while it is imported, before the AI sees
 * them, so the choices that can be applied mechanically always are:
 *
 *  - src/theme.css            replaced with the theme built from the palette + style answer
 *  - src/prompify-settings.ts its `AUDIENCE` line set from the "Who uses it?" answer, and its
 *                             `THEME_MODE` line (templates with a light / dark switch) set to the
 *                             theme's default mode
 *
 * Templates opt in simply by having those files (see the template's .bolt/prompt). A template
 * without them is imported unchanged and the AI applies the choices from the prompt alone.
 */

interface TemplateFile {
  name: string;
  path: string;
  content: string;
}

const THEME_PATH = 'src/theme.css';
const SETTINGS_PATH = 'src/prompify-settings.ts';
const AUDIENCE_LINE = /export const AUDIENCE: Audience = '(team|customers|both)';/;
const MODE_LINE = /export const THEME_MODE: ThemeMode = '(light|dark)';/;

export interface CustomizeResult<T extends TemplateFile> {
  files: T[];
  /** What was applied, for the template message (empty when nothing). */
  applied: string[];
}

export function applyWizardChoices<T extends TemplateFile>(
  files: T[],
  choices: WizardChoices | null | undefined
): CustomizeResult<T> {
  if (!choices) {
    return { files, applied: [] };
  }

  const applied: string[] = [];
  const theme = buildTemplateTheme({ palette: choices.palette, brands: choices.brands });

  const next = files.map(file => {
    if (file.path === THEME_PATH && theme) {
      applied.push(`${THEME_PATH}: ${theme.summary}`);
      return { ...file, content: theme.css };
    }

    if (file.path === SETTINGS_PATH) {
      let content = file.content;

      if (choices.audience && AUDIENCE_LINE.test(content)) {
        content = content.replace(AUDIENCE_LINE, `export const AUDIENCE: Audience = '${choices.audience}';`);
        applied.push(`${SETTINGS_PATH}: AUDIENCE = '${choices.audience}'`);
      }

      if (theme && MODE_LINE.test(content)) {
        content = content.replace(MODE_LINE, `export const THEME_MODE: ThemeMode = '${theme.mode}';`);
        applied.push(`${SETTINGS_PATH}: THEME_MODE = '${theme.mode}'`);
      }

      return content === file.content ? file : { ...file, content };
    }

    return file;
  });

  return { files: next, applied };
}

/*
 * Wizard guides: a template can ship one mapping file per wizard question in `.bolt/wizard/`
 * (description.md, colours.md, style.md, audience.md), split into `## <id>` sections. Only the
 * sections that match the user's answers go to the AI — e.g. `## all-styles` + `## apple`, not
 * all ten styles — which keeps the instructions short. `.bolt/` is never imported into the project.
 */
const WIZARD_DIR = '.bolt/wizard/';

/** The `## <id>` sections of a markdown file, keyed by the first word of the heading (lower case). */
export function markdownSections(md: string): Record<string, string> {
  const sections: Record<string, string> = {};

  for (const part of md.split(/^## /m).slice(1)) {
    const id = part.split(/\s/, 1)[0].toLowerCase();
    sections[id] = `## ${part.trim()}`;
  }

  return sections;
}

/**
 * The guide text for this template and these choices, or '' when the template has no wizard files.
 * `styleFallback(brand)` supplies a generic style guide (Prompify's full design file) for a style
 * the template has no section for, so a chosen style is never silently dropped.
 */
export function wizardGuides(
  files: TemplateFile[],
  choices: WizardChoices | null | undefined,
  styleFallback: (brand: string) => string | undefined
): string {
  const read = (name: string) => files.find(f => f.path === WIZARD_DIR + name)?.content;
  const description = read('description.md');
  const colours = read('colours.md');
  const style = read('style.md');
  const audience = read('audience.md');
  const parts: string[] = [];

  if (description) {
    parts.push(description.trim());
  }

  if (choices && colours && (choices.palette || choices.brands.length > 0)) {
    parts.push(colours.trim());
  }

  if (choices && choices.brands.length > 0) {
    const sections = style ? markdownSections(style) : {};

    if (sections['all-styles']) {
      parts.push(sections['all-styles']);
    }

    for (const brand of choices.brands) {
      const own = sections[brand];
      const fallback = own ? undefined : styleFallback(brand);

      if (own) {
        parts.push(own);
      } else if (fallback) {
        parts.push(
          `## ${brand} (general design guide — apply it to this template's shared components)\n${fallback.trim()}`
        );
      }
    }
  }

  if (choices?.audience && audience) {
    const section = markdownSections(audience)[choices.audience];

    if (section) {
      parts.push(section);
    }
  }

  return parts.join('\n\n');
}
