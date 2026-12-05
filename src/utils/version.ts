/**
 * Package version for the CLI and the wire, kept separate from releases on
 * other distribution channels when a GitHub-only tarball is published.
 */
import { createRequire } from 'module';

interface PackageVersions {
  version?: string;
  sigilrailDistribution?: {
    stableRegistryVersion?: string;
    operatorImageTag?: string;
  };
}

function readPackageVersions(): PackageVersions {
  try {
    // Works from both src/utils (tsx) and dist/utils (compiled): ../../package.json
    const require = createRequire(import.meta.url);
    return require('../../package.json') as PackageVersions;
  } catch {
    return {};
  }
}

export function stableRegistryVersion(pkg: PackageVersions, prereleaseStable?: string): string {
  const version = pkg.version ?? '0.0.0';
  return pkg.sigilrailDistribution?.stableRegistryVersion ??
    (version.includes('-') ? prereleaseStable : undefined) ?? version;
}

const pkg = readPackageVersions();
export const VERSION = pkg.version ?? '0.0.0';
export const OPERATOR_IMAGE_TAG = pkg.sigilrailDistribution?.operatorImageTag ?? VERSION;
