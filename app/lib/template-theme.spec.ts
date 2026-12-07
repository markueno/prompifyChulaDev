import { describe, expect, it } from 'vitest';
import { BRAND_PRESETS, buildTemplateTheme, contrast, parseHex } from './template-theme';
import { applyWizardChoices, markdownSections, wizardGuides } from './template-customize';

const varOf = (css: string, name: string) => new RegExp(`--${name}: ([^;]+);`).exec(css)?.[1];
const rgb = (channels: string) => channels.split(' ').map(Number) as [number, number, number];

describe('buildTemplateTheme', () => {
  it('leaves the template alone when there is neither a palette nor a style', () => {
    expect(buildTemplateTheme({ palette: null, brands: [] })).toBeNull();
  });

  it("uses the style's own colours when the palette was skipped", () => {
    const theme = buildTemplateTheme({ palette: null, brands: ['airbnb'] })!;
    expect(varOf(theme.css, 'primary')).toBe(parseHex(BRAND_PRESETS.airbnb.palette[0])!.join(' '));
    expect(theme.css).toContain('Nunito+Sans');
    expect(varOf(theme.css, 'radius')).toBe(BRAND_PRESETS.airbnb.radius);
  });

  it("puts the user's primary colour on buttons and takes light or dark from the style", () => {
    const theme = buildTemplateTheme({ palette: ['#10B981', '#1E293B', '#F59E0B'], brands: ['linear'] })!;
    expect(theme.mode).toBe('dark');
    expect(varOf(theme.css, 'primary')).toBe('16 185 129');
    expect(theme.css).toContain('color-scheme: dark');
  });

  it('the first style leads when two are picked', () => {
    const theme = buildTemplateTheme({ palette: null, brands: ['stripe', 'linear'] })!;
    expect(theme.mode).toBe('light');
    expect(varOf(theme.css, 'radius')).toBe(BRAND_PRESETS.stripe.radius);
  });

  it('without a style, a pale secondary gives a light app and a dark one a dark app', () => {
    expect(buildTemplateTheme({ palette: ['#F43F5E', '#FFE4E6', '#BE123C'], brands: [] })!.mode).toBe('light');
    expect(buildTemplateTheme({ palette: ['#F43F5E', '#1F2937', '#BE123C'], brands: [] })!.mode).toBe('dark');
  });

  it('text on buttons is readable, and a very pale primary still reads as a link on cards', () => {
    const theme = buildTemplateTheme({ palette: ['#FEF3C7', '#FFFFFF', '#FDE68A'], brands: ['apple'] })!;
    const primary = rgb(varOf(theme.css, 'primary')!);
    expect(contrast(primary, rgb(varOf(theme.css, 'card')!))).toBeGreaterThanOrEqual(3);
    expect(contrast(primary, rgb(varOf(theme.css, 'primary-foreground')!))).toBeGreaterThanOrEqual(2.5);
  });

  it('defines every variable the templates use', () => {
    const theme = buildTemplateTheme({ palette: null, brands: ['notion'] })!;

    for (const name of [
      'background',
      'foreground',
      'card',
      'muted',
      'muted-foreground',
      'border',
      'input',
      'primary',
      'primary-foreground',
      'secondary',
      'secondary-foreground',
      'accent',
      'accent-foreground',
      'accent-strong',
      'success',
      'warning',
      'destructive',
      'destructive-foreground',
      'radius',
      'font-sans',
      'shadow-card',
      'shadow-lg',
    ]) {
      expect(varOf(theme.css, name), name).toBeTruthy();
    }
  });

  it('gives secondary and accent their own colours, readable text on them, and a readable accent shade', () => {
    const theme = buildTemplateTheme({ palette: ['#dd0e35', '#1b692f', '#fce8d4'], brands: ['apple'] })!;
    const light = theme.css.slice(theme.css.indexOf(':root,'), theme.css.indexOf('.dark {'));

    expect(varOf(light, 'secondary')).toBe('27 105 47'); // the user's exact secondary
    expect(varOf(light, 'secondary-foreground')).toBe('255 255 255');
    expect(varOf(light, 'accent')).toBe('252 232 212'); // the user's exact accent for fills
    expect(varOf(light, 'accent-foreground')).toBe('17 17 17');
    expect(contrast(rgb(varOf(light, 'accent-strong')!), rgb(varOf(light, 'card')!))).toBeGreaterThanOrEqual(3);
  });

  it('tones a pale secondary down in dark mode so it does not glare', () => {
    const theme = buildTemplateTheme({ palette: ['#7c3aed', '#f5f3ff', '#f59e0b'], brands: ['linear'] })!;
    const dark = theme.css.slice(theme.css.indexOf(':root,'), theme.css.indexOf('.light {'));

    expect(contrast(rgb(varOf(dark, 'secondary')!), rgb(varOf(dark, 'card')!))).toBeLessThan(3);
    expect(varOf(dark, 'secondary')).not.toBe('245 243 255');
  });
});

describe('applyWizardChoices', () => {
  const files = [
    { name: 'theme.css', path: 'src/theme.css', content: ':root { --primary: 37 99 235; }' },
    {
      name: 'prompify-settings.ts',
      path: 'src/prompify-settings.ts',
      content: "export type Audience = 'team' | 'customers' | 'both';\n\nexport const AUDIENCE: Audience = 'team';\n",
    },
    { name: 'App.tsx', path: 'src/App.tsx', content: 'app' },
  ];

  it('writes the theme and the audience and reports both', () => {
    const { files: out, applied } = applyWizardChoices(files, { audience: 'both', palette: null, brands: ['apple'] });
    expect(out[0].content).toContain('apple style');
    expect(out[1].content).toContain("export const AUDIENCE: Audience = 'both';");
    expect(out[2]).toBe(files[2]);
    expect(applied).toHaveLength(2);
  });

  it('keeps the template theme when no colours or style were chosen', () => {
    const { files: out, applied } = applyWizardChoices(files, { audience: 'team', palette: null, brands: [] });
    expect(out[0]).toBe(files[0]);
    expect(applied).toEqual(["src/prompify-settings.ts: AUDIENCE = 'team'"]);
  });

  it('changes nothing for a free-form prompt', () => {
    expect(applyWizardChoices(files, null)).toEqual({ files, applied: [] });
  });
});

describe('theme modes', () => {
  it('writes the chosen mode as the default and the other mode for templates with a switch', () => {
    const theme = buildTemplateTheme({ palette: null, brands: ['linear'] })!;
    expect(theme.css).toMatch(/:root,\n\.dark \{/);
    expect(theme.css).toMatch(/\n\.light \{\n {2}color-scheme: light;/);
  });

  it('sets THEME_MODE in the settings file when the template has one', () => {
    const settings = {
      name: 'prompify-settings.ts',
      path: 'src/prompify-settings.ts',
      content: "export const AUDIENCE: Audience = 'team';\nexport const THEME_MODE: ThemeMode = 'dark';\n",
    };
    const { files, applied } = applyWizardChoices([settings], {
      audience: 'customers',
      palette: null,
      brands: ['apple'],
    });
    expect(files[0].content).toContain("export const THEME_MODE: ThemeMode = 'light';");
    expect(files[0].content).toContain("export const AUDIENCE: Audience = 'customers';");
    expect(applied).toHaveLength(2);
  });
});

describe('style look tokens', () => {
  it('writes the chosen style typography, spacing and shapes', () => {
    const apple = buildTemplateTheme({ palette: null, brands: ['apple'] })!;
    expect(varOf(apple.css, 'radius-button')).toBe('9999px');
    expect(varOf(apple.css, 'card-padding')).toBe('1.5rem');

    const linear = buildTemplateTheme({ palette: null, brands: ['linear'] })!;
    expect(varOf(linear.css, 'font-size-base')).toBe('14px');
    expect(varOf(linear.css, 'heading-weight')).toBe('500');
  });

  it('uses the default look when only colours were chosen', () => {
    const theme = buildTemplateTheme({ palette: ['#F43F5E', '#FFE4E6', '#BE123C'], brands: [] })!;
    expect(varOf(theme.css, 'font-size-base')).toBe('16px');
    expect(varOf(theme.css, 'radius-badge')).toBe('9999px');
  });
});

describe('wizard guides', () => {
  const file = (name: string, content: string) => ({ name, path: `.bolt/wizard/${name}`, content });
  const files = [
    file(
      'description.md',
      `## description
Adapt the placeholders.`
    ),
    file(
      'colours.md',
      `## colours
Palette already applied.`
    ),
    file(
      'style.md',
      `## all-styles
Shared rules.

## apple
Apple rules.

## linear
Linear rules.`
    ),
    file(
      'audience.md',
      `## team
Staff only.

## both
Staff and public.`
    ),
  ];

  it('splits a file into its ## sections', () => {
    expect(
      Object.keys(
        markdownSections(`intro
## a
x
## B title
y`)
      )
    ).toEqual(['a', 'b']);
  });

  it('sends only the sections matching the answers', () => {
    const text = wizardGuides(files, { audience: 'both', palette: null, brands: ['apple'] }, () => 'FULL');
    expect(text).toContain('Adapt the placeholders.');
    expect(text).toContain('Palette already applied.');
    expect(text).toContain('Shared rules.');
    expect(text).toContain('Apple rules.');
    expect(text).not.toContain('Linear rules.');
    expect(text).toContain('Staff and public.');
    expect(text).not.toContain('Staff only.');
    expect(text).not.toContain('FULL');
  });

  it('falls back to the full design guide for a style the template does not cover', () => {
    const text = wizardGuides(files, { audience: null, palette: null, brands: ['spotify'] }, b => `FULL ${b}`);
    expect(text).toContain('FULL spotify');
  });

  it('still sends the style guide for a template without wizard files', () => {
    expect(wizardGuides([], { audience: 'team', palette: null, brands: ['notion'] }, b => `FULL ${b}`)).toContain(
      'FULL notion'
    );
    expect(wizardGuides([], null, () => 'FULL')).toBe('');
  });

  it('skips colours when neither a palette nor a style was chosen', () => {
    expect(wizardGuides(files, { audience: 'team', palette: null, brands: [] }, () => undefined)).not.toContain(
      'Palette already applied.'
    );
  });
});
