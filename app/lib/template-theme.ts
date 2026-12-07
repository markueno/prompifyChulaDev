/*
 * Turns the wizard's colour palette and style answer into a complete theme for a template.
 *
 * Templates keep their whole look in one file, `src/theme.css` (CSS variables: colours as
 * "R G B" channels, plus radius, font and shadows). After a template is imported, Prompify
 * replaces that file with the one built here, so the user's colours and chosen style are applied
 * everywhere, reliably, without the AI having to recolour dozens of components. The AI then follows
 * the brand's design file (app/lib/design-md) only for finer styling.
 *
 * Rules (decided with the product owner, 2026-11-25):
 *  - The user's palette replaces the template's colours completely: primary = buttons, links and
 *    active navigation; secondary = tints the backgrounds, cards and sidebar; accent = highlights,
 *    badges and notifications.
 *  - The style answer (first brand if two) sets light or dark, the neutral surfaces, corner radius,
 *    font and shadows.
 *  - Palette untouched + a brand chosen: the brand's own colours. Neither: the template keeps its
 *    own theme (buildTemplateTheme returns null).
 */

export type Rgb = [number, number, number];

interface BrandPreset {
  mode: 'light' | 'dark';
  background: string;
  card: string;
  muted: string;
  border: string;
  foreground: string;
  mutedForeground: string;
  radius: string;
  /** CSS font-family value. */
  font: string;
  /** Google Fonts family to load, when the font is not a system font or Inter (bundled). */
  googleFont?: string;
  shadowCard: string;
  shadowLg: string;
  /** The brand's own palette, used when the user did not pick colours: primary, secondary, accent. */
  palette: [string, string, string];
}

const SYSTEM_SANS = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const INTER = `'Inter', ${SYSTEM_SANS}`;

export const BRAND_PRESETS: Record<string, BrandPreset> = {
  apple: {
    mode: 'light',
    background: '#f5f5f7',
    card: '#ffffff',
    muted: '#ececf0',
    border: '#e3e3e8',
    foreground: '#1d1d1f',
    mutedForeground: '#6e6e73',
    radius: '0.875rem',
    font: `-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Helvetica Neue', sans-serif`,
    googleFont: 'Inter:wght@400;500;600;700', // the fallback on Windows / Android (no SF Pro there)
    shadowCard: '0 2px 12px rgb(0 0 0 / 0.06)',
    shadowLg: '0 12px 32px rgb(0 0 0 / 0.12)',
    palette: ['#0071e3', '#f5f5f7', '#0071e3'],
  },
  airbnb: {
    mode: 'light',
    background: '#ffffff',
    card: '#ffffff',
    muted: '#f7f7f7',
    border: '#dddddd',
    foreground: '#222222',
    mutedForeground: '#6a6a6a',
    radius: '1.25rem',
    font: `'Nunito Sans', ${SYSTEM_SANS}`,
    googleFont: 'Nunito+Sans:wght@400;500;600;700;800',
    shadowCard: 'rgb(0 0 0 / 0.02) 0 0 0 1px, rgb(0 0 0 / 0.04) 0 2px 6px, rgb(0 0 0 / 0.1) 0 4px 8px',
    shadowLg: 'rgb(0 0 0 / 0.08) 0 8px 28px',
    palette: ['#ff385c', '#f7f7f7', '#e00b41'],
  },
  stripe: {
    mode: 'light',
    background: '#f6f9fc',
    card: '#ffffff',
    muted: '#eef2f7',
    border: '#e3e8ee',
    foreground: '#061b31',
    mutedForeground: '#64748d',
    radius: '0.375rem',
    font: INTER,
    shadowCard: 'rgb(50 50 93 / 0.12) 0 2px 5px -1px, rgb(0 0 0 / 0.08) 0 1px 3px -1px',
    shadowLg: 'rgb(50 50 93 / 0.25) 0 13px 27px -5px, rgb(0 0 0 / 0.3) 0 8px 16px -8px',
    palette: ['#533afd', '#f6f9fc', '#00d4ff'],
  },
  notion: {
    mode: 'light',
    background: '#ffffff',
    card: '#ffffff',
    muted: '#f6f5f4',
    border: '#e9e8e6',
    foreground: '#31302e',
    mutedForeground: '#787774',
    radius: '0.375rem',
    font: INTER,
    shadowCard: 'none',
    shadowLg: 'rgb(15 15 15 / 0.05) 0 0 0 1px, rgb(15 15 15 / 0.1) 0 3px 6px, rgb(15 15 15 / 0.2) 0 9px 24px',
    palette: ['#0075de', '#f6f5f4', '#213183'],
  },
  linear: {
    mode: 'dark',
    background: '#08090a',
    card: '#0f1011',
    muted: '#191a1b',
    border: '#23252a',
    foreground: '#f7f8f8',
    mutedForeground: '#8a8f98',
    radius: '0.5rem',
    font: INTER,
    shadowCard: 'rgb(255 255 255 / 0.04) 0 0 0 1px inset',
    shadowLg: 'rgb(0 0 0 / 0.5) 0 8px 24px',
    palette: ['#5e6ad2', '#191a1b', '#7170ff'],
  },
  figma: {
    mode: 'light',
    background: '#ffffff',
    card: '#ffffff',
    muted: '#f5f5f5',
    border: '#e6e6e6',
    foreground: '#000000',
    mutedForeground: '#6b6b6b',
    radius: '0.75rem',
    font: INTER,
    shadowCard: 'rgb(0 0 0 / 0.08) 0 0 0 1px',
    shadowLg: 'rgb(0 0 0 / 0.15) 0 10px 30px',
    palette: ['#0d99ff', '#f5f5f5', '#a259ff'],
  },
  spotify: {
    mode: 'dark',
    background: '#121212',
    card: '#181818',
    muted: '#252525',
    border: '#2a2a2a',
    foreground: '#ffffff',
    mutedForeground: '#b3b3b3',
    radius: '0.5rem',
    font: `'Figtree', ${SYSTEM_SANS}`,
    googleFont: 'Figtree:wght@400;500;600;700;800',
    shadowCard: 'none',
    shadowLg: 'rgb(0 0 0 / 0.5) 0 8px 24px',
    palette: ['#1ed760', '#181818', '#1db954'],
  },
  framer: {
    mode: 'dark',
    background: '#000000',
    card: '#0d0d0d',
    muted: '#1a1a1a',
    border: '#262626',
    foreground: '#ffffff',
    mutedForeground: '#a6a6a6',
    radius: '0.75rem',
    font: INTER,
    shadowCard: 'rgb(255 255 255 / 0.06) 0 0 0 1px',
    shadowLg: 'rgb(0 0 0 / 0.6) 0 12px 40px',
    palette: ['#0099ff', '#1a1a1a', '#0099ff'],
  },
  raycast: {
    mode: 'dark',
    background: '#07080a',
    card: '#101111',
    muted: '#1b1c1e',
    border: '#252629',
    foreground: '#f9f9f9',
    mutedForeground: '#9c9c9d',
    radius: '0.75rem',
    font: INTER,
    shadowCard: 'rgb(255 255 255 / 0.05) 0 1px 0 0 inset, rgb(0 0 0 / 0.4) 0 2px 8px',
    shadowLg: 'rgb(0 0 0 / 0.6) 0 16px 40px',
    palette: ['#ff6363', '#1b1c1e', '#56c2ff'],
  },
  supabase: {
    mode: 'dark',
    background: '#121212',
    card: '#171717',
    muted: '#242424',
    border: '#2e2e2e',
    foreground: '#fafafa',
    mutedForeground: '#898989',
    radius: '0.375rem',
    font: INTER,
    shadowCard: 'none',
    shadowLg: 'rgb(0 0 0 / 0.5) 0 8px 24px',
    palette: ['#3ecf8e', '#242424', '#00c573'],
  },
};

/** Neutral bases when the user picked colours but no style: light or dark from the secondary colour. */
const NEUTRAL: Record<'light' | 'dark', Omit<BrandPreset, 'palette'>> = {
  light: {
    mode: 'light',
    background: '#f8fafc',
    card: '#ffffff',
    muted: '#f1f5f9',
    border: '#e2e8f0',
    foreground: '#0f172a',
    mutedForeground: '#64748b',
    radius: '0.5rem',
    font: INTER,
    shadowCard: 'rgb(0 0 0 / 0.05) 0 1px 3px',
    shadowLg: 'rgb(0 0 0 / 0.12) 0 10px 25px -5px',
  },
  dark: {
    mode: 'dark',
    background: '#111827',
    card: '#1f2937',
    muted: '#374151',
    border: '#374151',
    foreground: '#f3f4f6',
    mutedForeground: '#9ca3af',
    radius: '0.5rem',
    font: INTER,
    shadowCard: 'none',
    shadowLg: 'rgb(0 0 0 / 0.3) 0 10px 15px -3px',
  },
};

export function parseHex(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());

  if (!m) {
    return null;
  }

  const h = m[1].length === 3 ? [...m[1]].map(c => c + c).join('') : m[1];

  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)) as Rgb;
}

const mix = (a: Rgb, b: Rgb, amount: number): Rgb => a.map((v, i) => Math.round(v + (b[i] - v) * amount)) as Rgb;

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance([r, g, b]: Rgb): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };

  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE: Rgb = [255, 255, 255];
const NEAR_BLACK: Rgb = [17, 17, 17];

/** White or near-black, whichever reads better on the given fill. */
/**
 * Text colour on a filled button or badge. White whenever it reaches 2.5:1 (what brands do on
 * orange, green or red buttons: the text is medium-weight UI text), otherwise near-black.
 */
const textOn = (fill: Rgb): Rgb => (contrast(fill, WHITE) >= 2.5 ? WHITE : NEAR_BLACK);

/**
 * Keeps the user's exact colour unless it is too pale to see on the page (under 2:1, e.g. a pastel
 * yellow); only then nudges it toward the text colour until it reaches 3:1, the WCAG minimum for UI.
 */
function readableOn(color: Rgb, background: Rgb, foreground: Rgb): Rgb {
  if (contrast(color, background) >= 2) {
    return color;
  }

  let c = color;

  for (let step = 0; step < 10 && contrast(c, background) < 3; step++) {
    c = mix(c, foreground, 0.15);
  }

  return c;
}

const channels = (c: Rgb) => c.join(' ');

export interface ThemeInput {
  /** Primary, secondary, accent as hex, or null when the user left the palette untouched. */
  palette: [string, string, string] | null;
  /** Style answers (brand ids), first one leads. */
  brands: string[];
}

export interface TemplateTheme {
  mode: 'light' | 'dark';
  /** Full contents for the template's src/theme.css. */
  css: string;
  /** One-line summary for the AI prompt. */
  summary: string;
}

/**
 * Typography, spacing and shapes per style, for templates that read these variables (fallbacks in
 * the template keep older templates working). Distilled from app/lib/design-md, scaled for an app
 * screen rather than a marketing page. fontSizeBase scales the whole app (rem-based Tailwind).
 */
export interface Look {
  fontSizeBase: string;
  headingWeight: string;
  letterSpacing: string;
  cardPadding: string;
  controlPaddingX: string;
  controlPaddingY: string;
  radiusButton: string;
  radiusBadge: string;
}

export const DEFAULT_LOOK: Look = {
  fontSizeBase: '16px',
  headingWeight: '700',
  letterSpacing: 'normal',
  cardPadding: '1rem',
  controlPaddingX: '1rem',
  controlPaddingY: '0.625rem',
  radiusButton: '0.5rem',
  radiusBadge: '9999px',
};

const look = (o: Partial<Look>): Look => ({ ...DEFAULT_LOOK, ...o });

export const BRAND_LOOKS: Record<string, Look> = {
  // Calm and airy: generous padding, semibold headings, pill buttons.
  apple: look({
    headingWeight: '600',
    letterSpacing: '-0.01em',
    cardPadding: '1.5rem',
    controlPaddingY: '0.75rem',
    radiusButton: '9999px',
  }),
  // Warm: generous padding, very round cards (radius above), 8px buttons, 14px badges.
  airbnb: look({
    headingWeight: '600',
    cardPadding: '1.5rem',
    controlPaddingY: '0.75rem',
    radiusButton: '0.5rem',
    radiusBadge: '0.875rem',
  }),
  // Precise and refined: slightly denser, light headings, small 4px corners.
  stripe: look({
    fontSizeBase: '15px',
    headingWeight: '300',
    letterSpacing: '-0.01em',
    cardPadding: '1.25rem',
    controlPaddingX: '0.75rem',
    controlPaddingY: '0.5rem',
    radiusButton: '0.25rem',
    radiusBadge: '0.25rem',
  }),
  // Quiet, document-like: bold headings, 4px buttons, pill badges.
  notion: look({
    fontSizeBase: '15px',
    letterSpacing: '-0.01em',
    cardPadding: '1.25rem',
    controlPaddingX: '0.75rem',
    controlPaddingY: '0.5rem',
    radiusButton: '0.25rem',
  }),
  // Dense and precise: small base size, medium headings, compact padding, 6px buttons.
  linear: look({
    fontSizeBase: '14px',
    headingWeight: '500',
    letterSpacing: '-0.01em',
    controlPaddingX: '0.75rem',
    controlPaddingY: '0.5rem',
    radiusButton: '0.375rem',
    radiusBadge: '0.25rem',
  }),
  // Playful: generous padding, medium headings, pill buttons and badges.
  figma: look({ headingWeight: '500', letterSpacing: '-0.01em', cardPadding: '1.5rem', radiusButton: '9999px' }),
  // Bold and dense: bold headings, compact padding, pill buttons, small badges.
  spotify: look({
    fontSizeBase: '15px',
    controlPaddingX: '0.875rem',
    controlPaddingY: '0.5rem',
    radiusButton: '9999px',
    radiusBadge: '0.25rem',
  }),
  // Cinematic: tight letter-spacing, generous padding, pill buttons.
  framer: look({ headingWeight: '500', letterSpacing: '-0.02em', cardPadding: '1.5rem', radiusButton: '9999px' }),
  // Crisp instrument: slightly wide letter-spacing, 6px buttons and badges.
  raycast: look({
    fontSizeBase: '15px',
    headingWeight: '500',
    letterSpacing: '0.01em',
    cardPadding: '1.25rem',
    controlPaddingX: '0.875rem',
    controlPaddingY: '0.5rem',
    radiusButton: '0.375rem',
    radiusBadge: '0.375rem',
  }),
  // Developer tool: regular-weight headings, pill buttons and badges.
  supabase: look({
    fontSizeBase: '15px',
    headingWeight: '400',
    cardPadding: '1.25rem',
    controlPaddingX: '0.875rem',
    controlPaddingY: '0.5rem',
    radiusButton: '9999px',
  }),
};

type Mode = 'light' | 'dark';
type Base = Omit<BrandPreset, 'palette'>;

/** The colour variables for one mode: surfaces from the base, tinted by the secondary colour. */
function modeVariables(base: Base, primaryIn: Rgb, secondary: Rgb, accentIn: Rgb): string {
  const light = base.mode === 'light';
  const hex = (h: string) => parseHex(h)!;

  /*
   * The secondary colour tints the surfaces. Strong on the inputs / hover / sidebar fills (muted),
   * gentle on the page and cards so text stays readable; much lighter tints in dark mode, where a
   * pale secondary would otherwise wash the whole app out.
   */
  const t = light
    ? { bg: 0.07, card: 0.03, muted: 0.2, border: 0.2 }
    : { bg: 0.05, card: 0.07, muted: 0.12, border: 0.14 };
  const background = mix(hex(base.background), secondary, t.bg);
  const card = mix(hex(base.card), secondary, t.card);
  const muted = mix(hex(base.muted), secondary, t.muted);
  const border = mix(hex(base.border), secondary, t.border);
  const foreground = hex(base.foreground);
  const mutedForeground = hex(base.mutedForeground);
  const primary = readableOn(primaryIn, card, foreground);

  /*
   * Secondary and accent are real colours, not only tints, so the palette reads as three colours
   * instead of "primary everywhere". Secondary fills structural surfaces (sidebar / header / section
   * bands); in dark mode a pale secondary is toned down so it does not glare. Accent keeps the user's
   * exact colour for fills (badges, avatars, highlights); accent-strong is the same hue made readable
   * as text, icons or lines on cards.
   */
  const secondarySurface = !light && luminance(secondary) > 0.4 ? mix(card, secondary, 0.3) : secondary;
  const accentFill = !light && luminance(accentIn) > 0.6 ? mix(card, accentIn, 0.75) : accentIn;
  const accentStrong = readableOn(accentIn, card, foreground);

  return `  color-scheme: ${base.mode};

  --background: ${channels(background)};
  --foreground: ${channels(foreground)};
  --card: ${channels(card)};
  --muted: ${channels(muted)};
  --muted-foreground: ${channels(mutedForeground)};
  --border: ${channels(border)};
  --input: ${channels(muted)};
  --hover: ${channels(muted)};
  --hover-foreground: ${channels(foreground)};

  --primary: ${channels(primary)};
  --primary-foreground: ${channels(textOn(primary))};
  --ring: ${channels(primary)};
  --secondary: ${channels(secondarySurface)};
  --secondary-foreground: ${channels(textOn(secondarySurface))};
  --accent: ${channels(accentFill)};
  --accent-foreground: ${channels(textOn(accentFill))};
  --accent-strong: ${channels(accentStrong)};

  --success: ${light ? '22 163 74' : '74 222 128'};
  --warning: ${light ? '202 138 4' : '250 204 21'};
  --destructive: ${light ? '220 38 38' : '239 68 68'};
  --destructive-foreground: 255 255 255;

  --shadow-card: ${base.shadowCard};
  --shadow-lg: ${base.shadowLg};`;
}

/** Builds the theme file, or null when there is nothing to change (no colours and no style). */
export function buildTemplateTheme({ palette, brands }: ThemeInput): TemplateTheme | null {
  const brandId = brands.find(b => b in BRAND_PRESETS);
  const brand = brandId ? BRAND_PRESETS[brandId] : undefined;

  if (!brand && !palette) {
    return null;
  }

  const colours = palette ?? brand!.palette;
  const [primaryHex, secondaryHex, accentHex] = colours;
  const primaryIn = parseHex(primaryHex) ?? parseHex(brand?.palette[0] ?? '#2563eb')!;
  const secondary = parseHex(secondaryHex) ?? primaryIn;
  const accentIn = parseHex(accentHex) ?? primaryIn;

  // The chosen mode comes from the style, or (no style) from how light the secondary colour is.
  const base: Base = brand ?? NEUTRAL[luminance(secondary) > 0.4 ? 'light' : 'dark'];
  const other: Mode = base.mode === 'light' ? 'dark' : 'light';

  /*
   * Templates with a light / dark switch (class "light" or "dark" on <html>) also get the other
   * mode: the same palette on neutral surfaces of that mode, with the style's radius and font.
   */
  const lk: Look = (brandId && BRAND_LOOKS[brandId]) || DEFAULT_LOOK;
  const otherBase: Base = { ...NEUTRAL[other], radius: base.radius, font: base.font, googleFont: base.googleFont };

  const fontImport = base.googleFont
    ? `@import url('https://fonts.googleapis.com/css2?family=${base.googleFont}&display=swap');\n\n`
    : '';

  const style = brandId ? `${brandId} style` : 'custom colours';

  const css = `${fontImport}/*
 * THEME — the whole look of the app lives here: colours, corner radius, font and shadows.
 * Generated by Prompify from the user's choices (${style}${palette ? `, palette ${colours.join(' / ')}` : ''}).
 * Every screen uses these through Tailwind classes (bg-background, bg-card, bg-muted, border-border,
 * text-foreground, text-muted-foreground, bg-primary, text-primary-foreground, bg-secondary (structural
 * bands), bg-accent (active states, highlights), text-accent-strong, text-success,
 * text-warning, text-destructive, rounded-lg, shadow-card, font-sans). Never write raw colours in
 * components; add a variable here instead. Colours are "R G B" channels (Tailwind opacity works).
 * Default mode: ${base.mode}. The .${other} block is used only by templates with a light / dark switch.
 */
:root {
  --radius: ${base.radius};
  --font-sans: ${base.font};
  --font-size-base: ${lk.fontSizeBase};
  --heading-weight: ${lk.headingWeight};
  --letter-spacing: ${lk.letterSpacing};
  --card-padding: ${lk.cardPadding};
  --control-padding-x: ${lk.controlPaddingX};
  --control-padding-y: ${lk.controlPaddingY};
  --radius-button: ${lk.radiusButton};
  --radius-badge: ${lk.radiusBadge};
}

:root,
.${base.mode} {
${modeVariables(base, primaryIn, secondary, accentIn)}
}

.${other} {
${modeVariables(otherBase, primaryIn, secondary, accentIn)}
}
`;

  return {
    mode: base.mode,
    css,
    summary: `${base.mode} theme, ${style}, primary ${primaryHex}, secondary ${secondaryHex}, accent ${accentHex}, radius ${base.radius}`,
  };
}
