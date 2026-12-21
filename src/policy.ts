import { statSync } from 'fs';
import * as path from 'path';
import { PlatformType, detectPlatform } from './utils/platform-utils.js';

/**
 * Command security level classification
 */
export enum CommandSecurityLevel {
  /** Runs without approval, provided every argument is permitted */
  SAFE = 'safe',
  /** Runs only after a human approves it through MCP elicitation */
  REQUIRES_APPROVAL = 'requires_approval',
  /** Always refused */
  FORBIDDEN = 'forbidden',
}

/**
 * The arguments a command accepts. Anything this does not allow is refused outright;
 * it is never escalated to approval.
 */
export interface ArgPolicy {
  /** Argument syntax: POSIX getopt (`-l`, `--long`, `--`) or Windows (`/X`, `-X`). */
  readonly syntax: 'posix' | 'windows';
  /** Flags accepted as written. Short POSIX flags may also be combined (`-la`). */
  readonly flags: readonly string[];
  /**
   * Flags that take a value, each with the pattern the value must match.
   * POSIX: `-n 5`, `-n5`, `-in5`, `--name=value`. Windows keys end in `:` (`/C:value`).
   */
  readonly valueFlags?: Readonly<Record<string, RegExp>>;
  /** How many non-flag operands are accepted. */
  readonly maxOperands: number | 'unlimited';
  /** Windows only: further characters that introduce a flag (attrib uses `+`). */
  readonly extraFlagPrefixes?: readonly string[];
  /**
   * POSIX only: refuse operands starting with `+`. head and tail implementations accept
   * an obsolete `+N...` option syntax (including follow) that has no leading `-`.
   */
  readonly refusePlusOperands?: boolean;
  /**
   * Operands are text, never opened as paths (echo). Otherwise every operand that
   * exists must be a regular file, directory or link to one.
   */
  readonly operandsAreText?: boolean;
}

export interface CommandPolicyEntry {
  /** Bare command name; resolved against the trusted program directories. */
  readonly command: string;
  readonly securityLevel: CommandSecurityLevel;
  readonly description: string;
  /** Accepted arguments. Absent means the command accepts no arguments at all. */
  readonly args?: ArgPolicy;
}

export class ArgumentNotPermittedError extends Error {}

const NUMBER = /^\d+$/;
const TAIL_NUMBER = /^\+?\d+$/;
const ANY = /^[\s\S]*$/;

const posix = (
  flags: string[],
  maxOperands: number | 'unlimited' = 'unlimited',
  valueFlags?: Record<string, RegExp>
): ArgPolicy => ({ syntax: 'posix', flags, maxOperands, valueFlags });

const windows = (
  flags: string[],
  maxOperands: number | 'unlimited' = 'unlimited',
  valueFlags?: Record<string, RegExp>,
  extraFlagPrefixes?: string[]
): ArgPolicy => ({ syntax: 'windows', flags, maxOperands, valueFlags, extraFlagPrefixes });

/*
 * Admission rule for the defaults: no command may execute another program, evaluate
 * code, read a second input it was not given as an operand, or recurse. That is why
 * `find`, `xargs`, interpreters and shells are absent, why grep has no -f/--file, -r,
 * -R or -d, and why recursion flags are excluded from ls, cp, chmod and chown.
 *
 * Readers that can print any file the user can read (cat, head, tail, grep) require
 * approval, because there is no path confinement yet.
 */
function posixCommands(): CommandPolicyEntry[] {
  const S = CommandSecurityLevel.SAFE;
  const A = CommandSecurityLevel.REQUIRES_APPROVAL;
  const F = CommandSecurityLevel.FORBIDDEN;
  return [
    {
      command: 'echo',
      securityLevel: S,
      description: 'Print text to standard output',
      args: { ...posix(['-n']), operandsAreText: true },
    },
    {
      command: 'ls',
      securityLevel: S,
      description: 'List directory contents (no recursion)',
      args: posix(['-1', '-A', '-F', '-a', '-d', '-h', '-l', '-r', '-t']),
    },
    { command: 'pwd', securityLevel: S, description: 'Print working directory' },
    {
      command: 'wc',
      securityLevel: S,
      description: 'Print newline, word, and byte counts',
      args: posix(['-l', '-w', '-c', '-m']),
    },
    {
      command: 'cat',
      securityLevel: A,
      description: 'Print files',
      args: posix(['-n', '-b', '-s']),
    },
    {
      command: 'head',
      securityLevel: A,
      description: 'Print the first part of files',
      args: { ...posix([], 'unlimited', { '-n': NUMBER, '-c': NUMBER }), refusePlusOperands: true },
    },
    {
      command: 'tail',
      securityLevel: A,
      description: 'Print the last part of files (no follow mode)',
      args: {
        ...posix([], 'unlimited', { '-n': TAIL_NUMBER, '-c': TAIL_NUMBER }),
        refusePlusOperands: true,
      },
    },
    {
      command: 'grep',
      securityLevel: A,
      description: 'Search files for a pattern (no recursion, no pattern files)',
      args: posix(
        ['-i', '-n', '-v', '-c', '-l', '-L', '-w', '-x', '-E', '-F', '-h', '-H', '-o', '-q', '-s'],
        'unlimited',
        { '-A': NUMBER, '-B': NUMBER, '-C': NUMBER, '-m': NUMBER, '-e': ANY }
      ),
    },
    { command: 'mv', securityLevel: A, description: 'Move (rename) files', args: posix(['-n', '-v']) },
    {
      command: 'cp',
      securityLevel: A,
      description: 'Copy files (no recursion)',
      args: posix(['-n', '-p', '-v']),
    },
    { command: 'mkdir', securityLevel: A, description: 'Create directories', args: posix(['-p', '-v']) },
    {
      command: 'touch',
      securityLevel: A,
      description: 'Change file timestamps or create empty files',
      args: posix(['-c']),
    },
    {
      command: 'chmod',
      securityLevel: A,
      description: 'Change file mode bits (no recursion)',
      args: posix([]),
    },
    {
      command: 'chown',
      securityLevel: A,
      description: 'Change file owner and group (no recursion)',
      args: posix([]),
    },
    { command: 'rm', securityLevel: F, description: 'Remove files or directories' },
    { command: 'sudo', securityLevel: F, description: 'Execute a command as another user' },
  ];
}

/*
 * Windows: only real executables in System32. cmd.exe builtins (dir, type, cd, ver,
 * echo, copy, move, rename, mkdir, rmdir) cannot run without a shell, so they are absent.
 * Windows tools accept `-` as well as `/` and are case-insensitive; both are handled.
 */
function windowsCommands(): CommandPolicyEntry[] {
  const S = CommandSecurityLevel.SAFE;
  const A = CommandSecurityLevel.REQUIRES_APPROVAL;
  const F = CommandSecurityLevel.FORBIDDEN;
  return [
    {
      command: 'where',
      securityLevel: S,
      description: 'Locate programs (no recursive /R search)',
      args: windows(['/Q', '/F', '/T']),
    },
    {
      command: 'whoami',
      securityLevel: S,
      description: 'Display current user',
      args: windows(['/USER', '/GROUPS', '/PRIV', '/ALL', '/UPN', '/FQDN', '/LOGONID'], 0),
    },
    { command: 'hostname', securityLevel: S, description: 'Display computer name' },
    {
      command: 'findstr',
      securityLevel: A,
      description: 'Search files for strings (no /S, /F:, /G: or /D:)',
      args: windows(['/B', '/E', '/L', '/R', '/I', '/X', '/V', '/N', '/M', '/O'], 'unlimited', {
        '/C:': ANY,
      }),
    },
    {
      command: 'attrib',
      securityLevel: A,
      description: 'Change read-only and archive attributes (no /S recursion)',
      args: windows(['+R', '-R', '+A', '-A'], 'unlimited', undefined, ['+']),
    },
    { command: 'del', securityLevel: F, description: 'Delete files' },
    { command: 'erase', securityLevel: F, description: 'Delete files' },
    { command: 'format', securityLevel: F, description: 'Format a disk' },
    { command: 'runas', securityLevel: F, description: 'Execute a program as another user' },
  ];
}

/** The built-in command policy for a platform. */
export function defaultCommands(platform: PlatformType = detectPlatform()): CommandPolicyEntry[] {
  return platform === PlatformType.WINDOWS ? windowsCommands() : posixCommands();
}

function refuse(command: string, arg: string, why: string): never {
  throw new ArgumentNotPermittedError(
    `Argument ${JSON.stringify(arg)} is not permitted for '${command}': ${why}. ` +
      'Call get_policy for the arguments each command accepts.'
  );
}

function checkValue(command: string, flag: string, value: string | undefined, pattern: RegExp): void {
  if (value === undefined) refuse(command, flag, 'it requires a value');
  if (!pattern.test(value)) refuse(command, `${flag} ${value}`, 'the value is not permitted');
}

/** What a permitted argument vector contains. */
export interface ArgumentAnalysis {
  /** The non-flag arguments, in order. */
  operands: string[];
  /**
   * Every argument some implementation of the program could open as a file: all of them
   * except a value consumed by a value-taking flag that comes before the first operand
   * and before `--`, where every getopt agrees it is a flag's value. After the first
   * operand BSD getopt stops, so everything there is a candidate, flags and their values
   * included. Flags and a lone `-` are always candidates.
   */
  pathCandidates: string[];
}

/**
 * Check POSIX arguments the way getopt reads them. GNU tools permute, so a flag after
 * an operand is still a flag: every dash-led argument is checked until `--`.
 */
function checkPosix(command: string, spec: ArgPolicy, args: readonly string[]): ArgumentAnalysis {
  const valueFlags = spec.valueFlags ?? {};
  const hasValueFlag = (f: string) => Object.prototype.hasOwnProperty.call(valueFlags, f);
  const operands: string[] = [];
  const pathCandidates: string[] = [];
  let endOfOptions = false;

  /**
   * The value at args[i], consumed by the flag before it. It is a path candidate unless
   * every getopt reads it as a value: no operand and no `--` came before the flag.
   */
  const takeValue = (i: number): string | undefined => {
    if (i < args.length && (operands.length > 0 || endOfOptions)) pathCandidates.push(args[i]);
    return args[i];
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    pathCandidates.push(arg);
    if (endOfOptions || arg === '-' || !arg.startsWith('-')) {
      if (spec.refusePlusOperands && arg.startsWith('+')) {
        refuse(command, arg, "operands starting with '+' are read as options by this command");
      }
      operands.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (arg.startsWith('--')) {
      if (spec.flags.includes(arg)) continue;
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      if (hasValueFlag(name)) {
        checkValue(command, name, eq >= 0 ? arg.slice(eq + 1) : takeValue(++i), valueFlags[name]);
        continue;
      }
      refuse(command, arg, 'long options must match an allowed option exactly');
    }
    // A short-flag cluster: every letter must be allowed. A value-taking letter consumes
    // the rest of the cluster, or the next argument when the cluster ends with it.
    const letters = arg.slice(1);
    for (let j = 0; j < letters.length; j++) {
      const flag = `-${letters[j]}`;
      if (hasValueFlag(flag)) {
        const rest = letters.slice(j + 1);
        checkValue(command, flag, rest.length > 0 ? rest : takeValue(++i), valueFlags[flag]);
        break;
      }
      if (!spec.flags.includes(flag)) {
        refuse(command, arg, `flag ${flag} is not allowed`);
      }
    }
  }
  return { operands, pathCandidates };
}

/** Windows reserved device names, including the superscript-digit COM/LPT forms. */
const WINDOWS_RESERVED_NAME =
  /^(CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$|CLOCK\$)$/i;

/**
 * True if any path component (split on `\` and `:`, which also covers drive-relative
 * and stream forms) names a reserved device once its extension and trailing dots or
 * spaces are ignored, as Windows does: `nul.txt`, `con.` and `C:\x\COM1.log` all open
 * a device.
 */
export function isWindowsReservedName(operand: string): boolean {
  return operand.split(/[\\:]/).some((segment) => {
    const base = segment.split('.')[0].replace(/[ .]+$/, '');
    return WINDOWS_RESERVED_NAME.test(base);
  });
}

/**
 * Windows tools take `/X` or `-X`, case-insensitively, and `/X:value` for values.
 * Every argument, operand or flag, must be free of double quotes and whitespace.
 */
function checkWindows(command: string, spec: ArgPolicy, args: readonly string[]): string[] {
  const prefixes = ['/', '-', ...(spec.extraFlagPrefixes ?? [])];
  const flags = spec.flags.map((f) => f.toUpperCase());
  const valueFlags = Object.entries(spec.valueFlags ?? {}).map(
    ([k, v]) => [k.toUpperCase(), v] as const
  );
  const operands: string[] = [];

  for (const arg of args) {
    // Windows passes one command line, which each program re-parses with its own rules
    // (not necessarily CommandLineToArgvW). A quote or any whitespace could make the
    // program see different tokens than the ones checked here, so neither is accepted.
    if (/["\s]/.test(arg)) {
      refuse(command, arg, 'on Windows, arguments cannot contain double quotes or whitespace');
    }
    // A doubled backslash (UNC `\\host\share`, `\\?\`, `\\.\`) or an NT `\??\` prefix
    // can make a program open a network share or device. No argument may contain one.
    if (arg.includes('\\\\') || arg.includes('\\??\\')) {
      refuse(command, arg, 'on Windows, UNC, device and NT-namespace paths are not accepted');
    }
    // Windows tools may treat a `/` anywhere in a token as the start of a switch, so a
    // single argument could carry an unchecked one (`needle/S`, `/I/S`). Windows paths
    // use `\`, so no operand needs `/`, and no flag (or flag value) may hold a second one.
    if (!prefixes.some((p) => arg.startsWith(p))) {
      if (arg.includes('/')) {
        refuse(command, arg, "on Windows, operands cannot contain '/' (use '\\' in paths)");
      }
      if (isWindowsReservedName(arg)) {
        refuse(command, arg, 'it names a reserved Windows device (CON, NUL, COM1, ...)');
      }
      operands.push(arg);
      continue;
    }
    if (arg.slice(1).includes('/')) {
      refuse(command, arg, "on Windows, a flag cannot contain another '/'");
    }
    const upper = arg.toUpperCase();
    if (flags.includes(upper)) continue;
    const normalized = upper.startsWith('-') ? `/${upper.slice(1)}` : upper;
    if (flags.includes(normalized)) continue;
    const valueFlag = valueFlags.find(([k]) => normalized.startsWith(k));
    if (valueFlag) {
      checkValue(command, valueFlag[0], arg.slice(valueFlag[0].length), valueFlag[1]);
      continue;
    }
    refuse(command, arg, 'flag is not allowed');
  }
  return operands;
}

/**
 * Refuse unless every argument is permitted by the command's argument policy, and say
 * which arguments are operands and which could be opened as files. A command with no
 * argument policy accepts no arguments.
 */
export function analyzeArguments(
  entry: CommandPolicyEntry,
  args: readonly string[]
): ArgumentAnalysis {
  for (const arg of args) {
    if (arg.includes('\0')) refuse(entry.command, arg, 'arguments cannot contain NUL');
  }
  const spec = entry.args;
  if (!spec) {
    if (args.length > 0) refuse(entry.command, args[0], 'this command accepts no arguments');
    return { operands: [], pathCandidates: [] };
  }
  // Windows has no special-file check; every argument is listed, to fail safe.
  const analysis =
    spec.syntax === 'windows'
      ? { operands: checkWindows(entry.command, spec, args), pathCandidates: [...args] }
      : checkPosix(entry.command, spec, args);
  if (spec.maxOperands !== 'unlimited' && analysis.operands.length > spec.maxOperands) {
    refuse(
      entry.command,
      args[args.length - 1],
      `at most ${spec.maxOperands} operand${spec.maxOperands === 1 ? '' : 's'} accepted`
    );
  }
  return analysis;
}

/**
 * Refuse unless every argument is permitted by the command's argument policy.
 * A command with no argument policy accepts no arguments.
 * @returns The operands (non-flag arguments), in order
 */
export function checkArguments(entry: CommandPolicyEntry, args: readonly string[]): string[] {
  return analyzeArguments(entry, args).operands;
}

/**
 * POSIX only. Refuse any argument that exists and is a character device, block device,
 * FIFO or socket, following links. Such a file can block forever, never end, or be a
 * terminal. A path that does not exist is left for the program to report; one that
 * cannot be checked is refused. Callers pass analyzeArguments' pathCandidates, which
 * include flags: BSD getopt stops at the first operand, so `wc f -l` opens `-l`.
 *
 * The operand is stat'ed exactly as the child will open it: unnormalized, so the kernel
 * resolves `..` after following any link, relative to the child's working directory.
 */
export function assertNoSpecialFileOperands(
  entry: CommandPolicyEntry,
  operands: readonly string[],
  cwd: string
): void {
  if (entry.args?.operandsAreText) return;
  // A lone `-` is checked too: stdin is closed, and BSD head, tail, wc and ls open a
  // file literally named `-`.
  for (const operand of operands) {
    let st;
    try {
      st = statSync(path.isAbsolute(operand) ? operand : `${cwd}/${operand}`);
    } catch (error) {
      // Only a missing entry is left for the program. Any other failure (ENAMETOOLONG
      // when cwd plus the name is too long, EACCES, ELOOP...) refuses: the program,
      // opening the name differently, might still reach a special file.
      const code = (error as { code?: string }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      refuse(entry.command, operand, `it could not be checked for special files (${code ?? 'error'})`);
    }
    const kind = st.isCharacterDevice()
      ? 'a character device'
      : st.isBlockDevice()
        ? 'a block device'
        : st.isFIFO()
          ? 'a FIFO'
          : st.isSocket()
            ? 'a socket'
            : null;
    if (kind) {
      refuse(entry.command, operand, `it is a special file (${kind}), not a regular file or directory`);
    }
  }
}

/** JSON-safe view of an argument policy, for get_policy. */
export function describeArgs(spec: ArgPolicy | undefined): Record<string, unknown> | undefined {
  if (!spec) return undefined;
  return {
    syntax: spec.syntax,
    flags: [...spec.flags],
    valueFlags: Object.fromEntries(
      Object.entries(spec.valueFlags ?? {}).map(([k, v]) => [k, v.source])
    ),
    maxOperands: spec.maxOperands,
    ...(spec.refusePlusOperands ? { refusePlusOperands: true } : {}),
    ...(spec.extraFlagPrefixes ? { extraFlagPrefixes: [...spec.extraFlagPrefixes] } : {}),
  };
}
