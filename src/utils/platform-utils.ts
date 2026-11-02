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
 * The Windows system directory, `%SystemRoot%\System32`.
 * Falls back to `C:\Windows` when SystemRoot is unset or not an absolute path.
 */
export function windowsSystemRoot(env: Record<string, string | undefined> = process.env): string {
  const root = env.SystemRoot || env.SYSTEMROOT;
  return root && path.win32.isAbsolute(root) ? root : 'C:\\Windows';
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
