import { describe, expect, it } from 'vitest';
import { KIT_PACKAGES, migrateKitPackages } from './kit-packages';

const CODELOAD = 'https://codeload.github.com/prompifysup-hub/crm-kit/tar.gz/refs/tags/v1.0.0';
const [CRM_KIT] = KIT_PACKAGES;

// The shape of the CRM template's files before 2026-12-17.
const packageJson = (crmKit: string) =>
  JSON.stringify(
    { name: 'prompify-crm', version: '0.1.0', dependencies: { 'prompify-crm-kit': crmKit, react: '^19.1.0' } },
    null,
    2
  ) + '\n';

const packageLock = (crmKit: string, resolved: string, integrity: string) =>
  JSON.stringify(
    {
      name: 'prompify-crm',
      version: '0.1.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'prompify-crm', version: '0.1.0', dependencies: { 'prompify-crm-kit': crmKit, react: '^19.1.0' } },
        'node_modules/prompify-crm-kit': {
          version: '1.0.0',
          resolved,
          integrity,
          license: 'MIT',
          peerDependencies: { react: '^19' },
        },
        'node_modules/react': {
          version: '19.1.0',
          resolved: 'https://registry.npmjs.org/react/-/react-19.1.0.tgz',
          integrity: 'sha512-react',
        },
      },
    },
    null,
    2
  ) + '\n';

describe('migrateKitPackages', () => {
  it('points package.json and the lock file of an old CRM app at the npm copy', () => {
    const result = migrateKitPackages(packageJson(CODELOAD), packageLock(CODELOAD, CODELOAD, 'sha512-github'));

    expect(result.migrated).toEqual(['prompify-crm-kit']);
    expect(JSON.parse(result.packageJson!).dependencies['prompify-crm-kit']).toBe('1.0.0');

    const lock = JSON.parse(result.packageLock!);
    expect(lock.packages[''].dependencies['prompify-crm-kit']).toBe('1.0.0');
    expect(lock.packages['node_modules/prompify-crm-kit']).toEqual({
      version: '1.0.0',
      resolved: CRM_KIT.tarball,
      integrity: CRM_KIT.integrity,
      license: 'MIT',
      peerDependencies: { react: '^19' },
    });

    // Everything else is untouched.
    expect(lock.packages['node_modules/react'].resolved).toBe('https://registry.npmjs.org/react/-/react-19.1.0.tgz');
    expect(result.packageLock!.endsWith('\n')).toBe(true);
    expect(result.packageJson).toContain('\n  "dependencies"');
  });

  it('also fixes a lock file still pointing at GitHub when package.json already says 1.0.0', () => {
    const result = migrateKitPackages(packageJson('1.0.0'), packageLock('1.0.0', CODELOAD, 'sha512-github'));

    expect(result.packageJson).toBeUndefined();
    expect(JSON.parse(result.packageLock!).packages['node_modules/prompify-crm-kit'].resolved).toBe(CRM_KIT.tarball);
  });

  it('changes nothing in an app that already uses the npm copy, or has no kit', () => {
    expect(migrateKitPackages(packageJson('1.0.0'), packageLock('1.0.0', CRM_KIT.tarball, CRM_KIT.integrity))).toEqual({
      migrated: [],
    });
    expect(migrateKitPackages('{"dependencies":{"react":"^19"}}', '{"packages":{}}')).toEqual({ migrated: [] });
  });

  it('works without a lock file, and asks for an unreadable one to be rebuilt', () => {
    const noLock = migrateKitPackages(packageJson(CODELOAD));

    expect(noLock.packageLock).toBeUndefined();
    expect(JSON.parse(noLock.packageJson!).dependencies['prompify-crm-kit']).toBe('1.0.0');

    expect(migrateKitPackages(packageJson(CODELOAD), '{ not json').packageLock).toBeNull();
  });

  it('recognises other ways of writing the GitHub copy and the Inventory kit', () => {
    const result = migrateKitPackages(
      JSON.stringify({
        dependencies: {
          'prompify-crm-kit': 'github:prompifysup-hub/crm-kit#v1.0.0',
          'prompify-admin-kit': 'https://codeload.github.com/prompifysup-hub/admin-kit/tar.gz/refs/tags/v1.0.0',
        },
      })
    );

    expect(result.migrated).toEqual(['prompify-crm-kit', 'prompify-admin-kit']);
    expect(JSON.parse(result.packageJson!).dependencies).toEqual({
      'prompify-crm-kit': '1.0.0',
      'prompify-admin-kit': '1.0.0',
    });
  });

  it('leaves a package.json it cannot read alone', () => {
    expect(migrateKitPackages('{ broken', undefined)).toEqual({ migrated: [] });
  });
});
