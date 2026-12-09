/*
 * The brand colours from the company context (api.generate-context.ts writes a "## Colour Palette"
 * section with lines like "- Primary (`#f97316`): CTAs"), as the wizard's three palette roles. The
 * wizard offers them as the "Your company" palette and pre-selects it.
 */

const HEX = /#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/i;
const HEADING = /^#{1,4}\s/;
const PALETTE_HEADING = /^#{1,4}\s*colou?r\s+palette/i;

/** Lines naming greys / surfaces; never used as a brand role unless labelled as one. */
const NEUTRAL = /neutral|surface|border|text|background|grey|gray|foreground|muted/i;

const normalize = (hex: string) => {
  const h = hex.slice(1).toUpperCase();

  return `#${h.length === 3 ? [...h].map(c => c + c).join('') : h}`;
};

/** Mix a colour with white (amount > 0) or black (amount < 0). */
function mix(hex: string, amount: number): string {
  const target = amount > 0 ? 255 : 0;
  const weight = Math.abs(amount);
  const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

  return `#${channels
    .map(c =>
      Math.round(c + (target - c) * weight)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`.toUpperCase();
}

export function parseCompanyPalette(context: string | null | undefined): [string, string, string] | null {
  if (!context) {
    return null;
  }

  const lines = context.split('\n');
  const start = lines.findIndex(line => PALETTE_HEADING.test(line.trim()));

  if (start === -1) {
    return null;
  }

  const section: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (HEADING.test(line.trim())) {
      break;
    }

    section.push(line);
  }

  const entries = section
    .map(line => ({ line, hex: line.match(HEX)?.[0] }))
    .filter((entry): entry is { line: string; hex: string } => !!entry.hex)
    .map(entry => ({ line: entry.line, hex: normalize(entry.hex) }));

  const used = new Set<string>();
  const byRole = (role: RegExp) => {
    const found = entries.find(entry => role.test(entry.line) && !used.has(entry.hex));

    if (found) {
      used.add(found.hex);
    }

    return found?.hex;
  };

  let primary = byRole(/primary/i);
  let secondary = byRole(/secondary/i);
  let accent = byRole(/accent/i);

  // Roles not labelled: the remaining brand (non-neutral) colours, in the order listed.
  const rest = entries.filter(entry => !NEUTRAL.test(entry.line) && !used.has(entry.hex)).map(entry => entry.hex);
  primary ??= rest.shift();
  secondary ??= rest.shift();
  accent ??= rest.shift();

  if (!primary) {
    return null;
  }

  // Same shape as the quick palettes: a light secondary surface and a deep accent.
  return [primary, secondary ?? mix(primary, 0.75), accent ?? mix(primary, -0.35)];
}
