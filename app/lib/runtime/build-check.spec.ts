import { describe, expect, it, vi } from 'vitest';

vi.mock('~/lib/webcontainer', () => ({ webcontainer: new Promise(() => undefined) }));
vi.mock('~/lib/stores/workbench', () => ({ workbenchStore: {} }));
vi.mock('~/lib/diagnostics/clientTrace', () => ({ trace: () => undefined }));
vi.mock('~/lib/previewThumbnail', () => ({ requestBlankCheck: () => undefined }));

const { planBuildCheck, summariseBuildErrors } = await import('./build-check');

const pkg = (build?: string) => JSON.stringify({ scripts: build ? { build } : {} });
const vite = [
  'vite',
  'build',
  '--outDir',
  'node_modules/.cache/prompify-build-check',
  '--emptyOutDir',
  '--logLevel',
  'error',
];

describe('planBuildCheck', () => {
  it('mirrors the template build scripts', () => {
    expect(planBuildCheck(pkg('tsc -p tsconfig.app.json && vite build'), true)).toEqual([
      ['tsc', '-p', 'tsconfig.app.json', '--noEmit'],
      vite,
    ]);
    expect(planBuildCheck(pkg('vite build'), true)).toEqual([vite]);
  });

  it('leaves tsc -b alone', () => {
    expect(planBuildCheck(pkg('tsc -b && vite build'), true)[0]).toEqual(['tsc', '-b']);
  });

  it('falls back to vite build when there is no build script but a vite config', () => {
    expect(planBuildCheck(pkg(), true)).toEqual([vite]);
    expect(planBuildCheck(pkg(), false)).toEqual([]);
  });

  it('skips steps it does not know and bad package.json', () => {
    expect(planBuildCheck(pkg('next build'), false)).toEqual([]);
    expect(planBuildCheck('{not json', true)).toEqual([]);
    expect(planBuildCheck(null, false)).toEqual([]);
  });
});

describe('summariseBuildErrors', () => {
  it('keeps the error lines', () => {
    const output = [
      'src/booking/booking-page.tsx(15,15): error TS2305: Module "@/config/app" has no exported member BOOKING.',
      '  some context',
      'src/a.tsx(1,1): error TS2339: Property x does not exist.',
    ].join('\n');
    const result = summariseBuildErrors(output);

    expect(result.description).toContain('TS2305');
    expect(result.content.split('\n')).toHaveLength(2);
  });

  it('catches rollup export errors and strips colours', () => {
    const result = summariseBuildErrors(
      '\u001b[31mx\u001b[39m Build failed\nsrc/x.tsx (3:9): "BADGE_VARIANT" is not exported by "src/config/app.ts"'
    );

    expect(result.content).toContain('BADGE_VARIANT');
    expect(result.content).not.toContain('\u001b');
  });
});
