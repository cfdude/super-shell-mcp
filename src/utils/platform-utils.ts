import * as path from 'path';

/**
 * Supported platform types
 */
export enum PlatformType {
  WINDOWS = 'windows',
  MACOS = 'macos',
  LINUX = 'linux',
  UNKNOWN = 'unknown'
}

/**
 * Detect the current platform
 * @returns The detected platform type
 */
export function detectPlatform(): PlatformType {
  const platform = process.platform;

  if (platform === 'win32') return PlatformType.WINDOWS;
  if (platform === 'darwin') return PlatformType.MACOS;
  if (platform === 'linux') return PlatformType.LINUX;

  return PlatformType.UNKNOWN;
}

/** Fixed POSIX directories programs are resolved from. PATH is never consulted. */
export const POSIX_TRUSTED_DIRS: readonly string[] = Object.freeze([
  '/bin',
  '/usr/bin',
  '/usr/sbin',
  '/sbin'
]);

/**
 * A local drive path with one plain component (`C:\\Windows`): no UNC share, no device or
 * NT-namespace path, no drive-relative path, no `.` or `..`, no character Windows forbids.
 */
// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const WINDOWS_SYSTEM_ROOT = /^[A-Za-z]:\\[^\\/:*?"<>|\x00-\x1f]+$/;

const warnedSystemRoots = new Set<string>();

/** Warn on stderr, once per distinct value, so a bad SystemRoot is seen but not repeated. */
function warnOnce(message: string): void {
  if (warnedSystemRoots.has(message)) return;
  warnedSystemRoots.add(message);
  process.stderr.write(`super-shell-mcp: warning: ${message}\n`);
}

/**
 * The Windows directory, `%SystemRoot%`. Only a local drive path with one plain
 * component is used; anything else (unset, UNC, device path, `..`, a component ending in a
 * dot or a space) falls back to `C:\\Windows`, with a warning.
 */
export function windowsSystemRoot(
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = warnOnce
): string {
  const root = env.SystemRoot || env.SYSTEMROOT;
  // Windows strips trailing dots and spaces from a path component (`C:\\.. ` is `C:\\..`,
  // `C:\\Windows.` is `C:\\Windows`), so a component ending in either is refused outright,
  // before the check for a component made only of dots.
  if (
    root &&
    WINDOWS_SYSTEM_ROOT.test(root) &&
    !/[. ]$/.test(root) &&
    !/^[A-Za-z]:\\\.+$/.test(root)
  ) {
    return root;
  }
  warn(
    `SystemRoot ${root === undefined ? 'is unset' : `${JSON.stringify(root)} is not a local drive path`}; ` +
      'using C:\\Windows.'
  );
  return 'C:\\Windows';
}

/**
 * Directories programs are resolved from on this platform.
 * Fixed at startup; never derived from PATH or from a request.
 */
export function defaultTrustedDirs(): readonly string[] {
  if (detectPlatform() === PlatformType.WINDOWS) {
    return Object.freeze([path.win32.join(windowsSystemRoot(), 'System32')]);
  }
  return POSIX_TRUSTED_DIRS;
}
