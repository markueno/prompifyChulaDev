/*
 * The CRM and Inventory templates use a component kit. Apps made before 2026-12-17 install it from
 * GitHub (codeload.github.com). Inside the preview that install fails: StackBlitz's connection drops
 * any request to a non-npm host that carries a header it does not know, and npm sends its checksum
 * header (`pacote-integrity`) whenever the lock file holds the kit's checksum, i.e. in every saved
 * project. Requests to the npm registry are not affected. (Tested inside the preview on 2026-12-17:
 * plain and npm-header requests to codeload work, any request with `pacote-integrity` or an invented
 * header gets "socket hang up"; the same headers sent to GitHub from outside work.)
 *
 * The kits are published to the npm registry under the same names and version. Before npm runs, the
 * builder points an app's package.json and package-lock.json at the registry copy.
 */

export interface KitPackage {
  name: string;
  githubRepo: string;
  version: string;
  tarball: string;
  integrity: string;
}

export const KIT_PACKAGES: KitPackage[] = [
  {
    name: 'prompify-crm-kit',
    githubRepo: 'prompifysup-hub/crm-kit',
    version: '1.0.0',
    tarball: 'https://registry.npmjs.org/prompify-crm-kit/-/prompify-crm-kit-1.0.0.tgz',
    integrity: 'sha512-wRWVHo/tky5+vDakUjBEtvWlRU7WQX/RJy9Qpci0OcrfVJQkGTqPFftkH5ppui55804B0eKkF+K/tWykatrhXg==',
  },
  {
    name: 'prompify-admin-kit',
    githubRepo: 'prompifysup-hub/admin-kit',
    version: '1.0.0',
    tarball: 'https://registry.npmjs.org/prompify-admin-kit/-/prompify-admin-kit-1.0.0.tgz',
    integrity: 'sha512-BABITtbpeiS1s+A+rN9rtmy1+cde8/LFdyENq91N80wclK4xwZOOB+VRS1c0Y6j6Q9ceT24x1OSILDw9xpBOdw==',
  },
];

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function fromGitHub(spec: unknown, kit: KitPackage): boolean {
  return typeof spec === 'string' && spec.includes(kit.githubRepo);
}

function stringify(value: unknown, original: string): string {
  const indent = original.match(/^[ \t]+(?=")/m)?.[0] ?? '  ';
  return JSON.stringify(value, null, indent) + (original.endsWith('\n') ? '\n' : '');
}

export interface KitMigration {
  /** New package.json text, or undefined when it needs no change. */
  packageJson?: string;

  /** New package-lock.json text; null means delete the lock file (it could not be updated safely). */
  packageLock?: string | null;

  migrated: string[];
}

/**
 * Points dependencies on the GitHub copy of a kit at its npm copy, in package.json and in the lock
 * file. Pure: takes and returns file contents. Leaves files it cannot parse alone.
 */
export function migrateKitPackages(packageJsonText: string, packageLockText?: string): KitMigration {
  const result: KitMigration = { migrated: [] };

  let pkg: Record<string, any>;

  try {
    pkg = JSON.parse(packageJsonText);
  } catch {
    return result;
  }

  for (const kit of KIT_PACKAGES) {
    for (const field of DEPENDENCY_FIELDS) {
      const deps = pkg[field];

      if (deps && typeof deps === 'object' && fromGitHub(deps[kit.name], kit)) {
        deps[kit.name] = kit.version;

        if (!result.migrated.includes(kit.name)) {
          result.migrated.push(kit.name);
        }
      }
    }
  }

  // An earlier "fix" by the AI may have pointed the lock at GitHub while package.json already says 1.0.0.
  const lockNeedsKit = (lock: Record<string, any>, kit: KitPackage) => {
    const entry = lock.packages?.[`node_modules/${kit.name}`];
    return entry && typeof entry.resolved === 'string' && entry.resolved.includes(kit.githubRepo);
  };

  let lock: Record<string, any> | undefined;

  if (packageLockText !== undefined) {
    try {
      lock = JSON.parse(packageLockText);
    } catch {
      lock = undefined;
    }
  }

  const lockKits = lock ? KIT_PACKAGES.filter(kit => lockNeedsKit(lock!, kit)) : [];

  if (result.migrated.length === 0 && lockKits.length === 0) {
    return result;
  }

  if (result.migrated.length > 0) {
    result.packageJson = stringify(pkg, packageJsonText);
  }

  if (packageLockText === undefined) {
    return result;
  }

  if (!lock || typeof lock.packages !== 'object') {
    // An old-format or broken lock file: npm rebuilds it.
    result.packageLock = null;
    return result;
  }

  for (const kit of KIT_PACKAGES) {
    const root = lock.packages[''];

    for (const field of DEPENDENCY_FIELDS) {
      if (root?.[field] && fromGitHub(root[field][kit.name], kit)) {
        root[field][kit.name] = kit.version;
      }
    }

    const entry = lock.packages[`node_modules/${kit.name}`];

    if (entry && (fromGitHub(entry.resolved, kit) || result.migrated.includes(kit.name))) {
      entry.version = kit.version;
      entry.resolved = kit.tarball;
      entry.integrity = kit.integrity;

      if (!result.migrated.includes(kit.name)) {
        result.migrated.push(kit.name);
      }
    }
  }

  // Old lock files (v1/v2) also keep a "dependencies" tree; drop the kit there so npm re-reads it.
  for (const kit of KIT_PACKAGES) {
    if (lock.dependencies?.[kit.name]) {
      delete lock.dependencies[kit.name];
    }
  }

  result.packageLock = stringify(lock, packageLockText);

  return result;
}
