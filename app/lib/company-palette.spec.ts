import { describe, expect, it } from 'vitest';
import { parseCompanyPalette } from './company-palette';

const context = (palette: string) => `# Acme — Brand & Design Context

## Company Overview
Acme makes rockets. Brand colour #FF0000 is mentioned here but is not in the palette section.

## Colour Palette
${palette}

## Typography
- Headings: Inter (#111111 text)
`;

describe('parseCompanyPalette', () => {
  it('reads the labelled roles from the palette section only', () => {
    const ctx = context(
      '- Primary (`#1e40af`): CTAs\n- Neutral text (`#334155`)\n- Secondary (`#dbeafe`): cards\n- Accent (`#f59e0b`): badges'
    );

    expect(parseCompanyPalette(ctx)).toEqual(['#1E40AF', '#DBEAFE', '#F59E0B']);
  });

  it('fills unlabelled roles from the remaining brand colours, skipping neutrals', () => {
    const ctx = context('- Brand blue `#0ea5e9`: buttons\n- Border grey `#e5e7eb`\n- Highlight `#f43f5e`');

    expect(parseCompanyPalette(ctx)).toEqual(['#0EA5E9', '#F43F5E', expect.stringMatching(/^#[0-9A-F]{6}$/)]);
  });

  it('derives a light secondary and a deep accent from a single colour', () => {
    expect(parseCompanyPalette(context('- Primary (`#000`): everything'))).toEqual(['#000000', '#BFBFBF', '#000000']);
    expect(parseCompanyPalette(context('- Primary (`#ff8000`)'))).toEqual(['#FF8000', '#FFDFBF', '#A65300']);
  });

  it('returns null without a usable palette', () => {
    expect(parseCompanyPalette('')).toBeNull();
    expect(parseCompanyPalette(null)).toBeNull();
    expect(parseCompanyPalette(context('Not determinable from the landing page.'))).toBeNull();
    expect(parseCompanyPalette('# Acme\n\nPrimary #123456 but no palette heading')).toBeNull();
    expect(parseCompanyPalette(context('- Neutral surface `#f8fafc`'))).toBeNull();
  });
});
