import { accessSync, constants, realpathSync, statSync } from 'fs';
import * as path from 'path';

export class ProgramResolutionError extends Error {}

export interface ResolvedProgram {
  /** The real path of the program, which is what gets executed. */
  program: string;
  /** Where the program was found inside a trusted directory. */
  resolvedFrom: string;
}

/**
 * A command must be a bare program name: never a path, never empty, never a NUL.
 * Drive-relative names (`C:foo`) and `.`/`..` are refused as well.
 */
export function assertBareName(command: string): void {
  if (
    command.length === 0 ||
    command.includes('/') ||
    command.includes('\\') ||
    command.includes('\0') ||
    command.includes(':') ||
    command === '.' ||
    command === '..'
  ) {
    throw new ProgramResolutionError(
      `Command ${JSON.stringify(command)} is refused: give a bare program name such as "ls", ` +
        'not a path. Programs are only ever taken from the trusted system directories.'
    );
  }
}

/**
 * POSIX only. `p` and every ancestor up to `/` must be owned by root, must not be
 * world-writable, and must not be group-writable unless the group is root's. Otherwise
 * someone other than root could replace what runs.
 */
export function assertRootControlled(p: string, what: string): void {
  let current = p;
  for (;;) {
    const st = statSync(current);
    if (st.uid !== 0) {
      throw new ProgramResolutionError(
        `Refusing ${what}: ${current} is not owned by root (uid ${st.uid}).`
      );
    }
    if ((st.mode & 0o002) !== 0) {
      throw new ProgramResolutionError(`Refusing ${what}: ${current} is world-writable.`);
    }
    if ((st.mode & 0o020) !== 0 && st.gid !== 0) {
      throw new ProgramResolutionError(
        `Refusing ${what}: ${current} is group-writable by a non-root group (gid ${st.gid}).`
      );
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/**
 * POSIX only. The real path of `candidate`, a file inside `dir`, once both `dir` and
 * that real file pass assertRootControlled and the file is executable. realpath resolves
 * each link from its real parent, so the checks apply to the file that will actually
 * run, not to the link that pointed at it.
 */
export function assertTrustedPosixExecutable(candidate: string, dir: string): string {
  const real = realpathSync.native(candidate);
  assertRootControlled(realpathSync.native(dir), `trusted directory ${dir}`);
  assertRootControlled(real, `program ${real} (found at ${candidate})`);
  try {
    accessSync(real, constants.X_OK);
  } catch {
    throw new ProgramResolutionError(`Refusing ${real}: it is not executable.`);
  }
  return real;
}

/**
 * Resolve a bare name against fixed trusted directories, in order. PATH is never used.
 * Checked on every call, not once at startup: the result must still be root-controlled
 * at the moment it is about to run.
 */
export function resolveProgram(
  name: string,
  trustedDirs: readonly string[],
  platform: string = process.platform
): ResolvedProgram {
  assertBareName(name);
  const isWindows = platform === 'win32';
  const join = isWindows ? path.win32.join : path.posix.join;

  for (const dir of trustedDirs) {
    const candidate = join(dir, isWindows ? `${name}.exe` : name);
    let st;
    try {
      st = statSync(candidate);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    if (isWindows) {
      const real = realpathSync.native(candidate);
      if (!real.toLowerCase().endsWith('.exe')) {
        throw new ProgramResolutionError(`Refusing ${candidate}: it does not resolve to an .exe.`);
      }
      // Ownership and mode checks are POSIX-only; see SECURITY.md.
      return { program: real, resolvedFrom: candidate };
    }
    return { program: assertTrustedPosixExecutable(candidate, dir), resolvedFrom: candidate };
  }

  throw new ProgramResolutionError(
    `Program '${name}' was not found in the trusted directories (${trustedDirs.join(', ')}).`
  );
}
