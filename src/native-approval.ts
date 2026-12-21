/**
 * Native OS approval dialog, for clients that cannot ask the human through MCP form
 * elicitation (Claude Desktop declares no form elicitation for local servers).
 *
 * The dialog belongs to the operating system, not to the MCP connection, so nothing the
 * model sends can answer it. The prompt is always passed as data, in an environment
 * variable (never argv, which `ps` shows), to a constant script, and the helper is
 * started from a fixed absolute path, never from PATH.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { randomBytes } from 'crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  APPROVAL_TIMEOUT_MS,
  PromptTooLargeError,
  escapeForPrompt,
  formatApprovalMessage,
} from './approval.js';
import { assertTrustedPosixExecutable } from './program-resolver.js';
import {
  buildChildEnv,
  stopChild,
  track,
  type ApprovalOptions,
  type ApprovalRequest,
  type Approver,
} from './services/command-service.js';
import { POSIX_TRUSTED_DIRS, windowsSystemRoot } from './utils/platform-utils.js';

/**
 * Largest message a dialog shows. A macOS dialog cannot scroll, so text past what fits
 * could hide arguments; a longer message is refused, never truncated. Lines are counted
 * as they word-wrap at DIALOG_WRAP_CHARS characters, a pessimistic width for escaped ASCII
 * in the dialog's proportional font (wide glyphs such as W and M fit fewer than 60).
 */
export const MAX_DIALOG_CHARS = 1500;
export const MAX_DIALOG_LINES = 30;
export const DIALOG_WRAP_CHARS = 45;

/** Longest single argument the dialog shows, measured escaped, as the human sees it. */
export const MAX_DIALOG_ARG_CHARS = 300;

/** Extra time, past the dialog's own timeout, before the server kills the helper. */
export const HELPER_GRACE_MS = 5000;

/** Largest stdout or stderr accepted from a helper; past it the helper is stopped. */
const MAX_HELPER_OUTPUT = 64 * 1024;

const DIALOG_TITLE = 'super-shell-mcp approval';

/** The only setting that changes anything about the dialog: it can turn it off. */
const OPT_OUT_VAR = 'SUPER_SHELL_NATIVE_APPROVAL';

export const MAC_HELPER = '/usr/bin/osascript';

/**
 * Environment variable carrying the message to the dialog script, on both platforms.
 * An environment variable, not argv, so other users cannot read the prompt with `ps`.
 */
export const PROMPT_VAR = 'SUPER_SHELL_APPROVAL_PROMPT';

/** The same variable, under its earlier Windows-only name. */
export const WINDOWS_PROMPT_VAR = PROMPT_VAR;

/**
 * AppleScript run by osascript. Constant: the message is read from PROMPT_VAR with
 * `system attribute`, the title is `item 1 of argv` and the timeout in seconds is
 * `item 2 of argv`. Deny is both the default button (Return) and the cancel button
 * (Escape); cancel makes osascript exit non-zero with error -128.
 */
export const MAC_DIALOG_SCRIPT = [
  'on run argv',
  `display dialog (system attribute "${PROMPT_VAR}") with title (item 1 of argv) ` +
    'buttons {"Deny", "Approve"} default button "Deny" cancel button "Deny" ' +
    'with icon caution giving up after ((item 2 of argv) as integer)',
  'end run',
].join('\n');

/** What osascript prints, and the only thing it may print, when Approve was clicked. */
const MAC_APPROVED = 'button returned:Approve, gave up:false';

/** Environment variable carrying the dialog title to the Windows script. */
export const TITLE_VAR = 'SUPER_SHELL_APPROVAL_TITLE';

/**
 * PowerShell run on Windows. Constant: the message is read from PROMPT_VAR and the title
 * from TITLE_VAR. The second button (No) is the default. Prints APPROVE only when Yes
 * was clicked.
 * UNVERIFIED: this has not been run on Windows; see SECURITY.md.
 */
export const WINDOWS_DIALOG_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$answer = [System.Windows.Forms.MessageBox]::Show(' +
    `$env:${PROMPT_VAR}, $env:${TITLE_VAR}, ` +
    '[System.Windows.Forms.MessageBoxButtons]::YesNo, ' +
    '[System.Windows.Forms.MessageBoxIcon]::Warning, ' +
    '[System.Windows.Forms.MessageBoxDefaultButton]::Button2)',
  'if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) ' +
    "{ [Console]::Out.Write('APPROVE') } else { [Console]::Out.Write('DENY') }",
].join('\n');

const WINDOWS_APPROVED = 'APPROVE';

/** Thrown when a message is too large to show in full in a dialog. */
export class DialogTooLargeError extends PromptTooLargeError {}

/**
 * Lines a message takes on screen, simulating word wrap pessimistically at
 * DIALOG_WRAP_CHARS: words are broken at spaces and placed greedily, a word longer than
 * the width takes ceil(length / width) lines of its own, and an empty line takes one.
 */
export function dialogVisualLines(message: string): number {
  const width = DIALOG_WRAP_CHARS;
  let total = 0;
  for (const line of message.split('\n')) {
    let lines = 0;
    let used = -1; // characters on the current line; -1 when no line is open
    for (const word of line.split(' ')) {
      if (word.length > width) {
        if (used >= 0) lines += 1;
        lines += Math.ceil(word.length / width);
        used = -1;
      } else if (used < 0) {
        used = word.length;
      } else if (used + 1 + word.length <= width) {
        used += 1 + word.length;
      } else {
        lines += 1;
        used = word.length;
      }
    }
    if (used >= 0) lines += 1;
    total += Math.max(1, lines);
  }
  return total;
}

/** @throws DialogTooLargeError past MAX_DIALOG_CHARS characters or MAX_DIALOG_LINES visual lines */
export function assertDialogFits(message: string): void {
  const lines = dialogVisualLines(message);
  if (message.length > MAX_DIALOG_CHARS || lines > MAX_DIALOG_LINES) {
    throw new DialogTooLargeError(
      `The approval message is ${message.length} characters and ${lines} visual lines, too ` +
        `large for the approval dialog (limit ${MAX_DIALOG_CHARS} characters or ` +
        `${MAX_DIALOG_LINES} lines wrapped at ${DIALOG_WRAP_CHARS} characters), which cannot ` +
        'scroll. Refusing; split the work into smaller commands.'
    );
  }
}

/** @throws DialogTooLargeError when one argument, escaped as shown, exceeds MAX_DIALOG_ARG_CHARS */
export function assertDialogArgumentsFit(args: readonly string[]): void {
  args.forEach((arg, i) => {
    const shown = escapeForPrompt(arg).length - 2; // without the surrounding quotes
    if (shown > MAX_DIALOG_ARG_CHARS) {
      throw new DialogTooLargeError(
        `Approval argument ${i + 1} is ${shown} characters as shown, too long for the ` +
          `approval dialog (limit ${MAX_DIALOG_ARG_CHARS} per argument), which cannot scroll. ` +
          'Refusing; split the work into smaller commands.'
      );
    }
  });
}

/** Values of SUPER_SHELL_NATIVE_APPROVAL that turn the dialog off, case-insensitive and trimmed. */
const OPT_OUT_VALUES: readonly string[] = ['off', '0', 'false', 'no'];

/** True only when SUPER_SHELL_NATIVE_APPROVAL is an opt-out value. Nothing can turn anything on. */
export function nativeApprovalDisabled(env: Record<string, string | undefined>): boolean {
  return OPT_OUT_VALUES.includes((env[OPT_OUT_VAR] ?? '').trim().toLowerCase());
}

/** A warning when SUPER_SHELL_NATIVE_APPROVAL is set to something that turns nothing off. */
function optOutWarning(env: Record<string, string | undefined>): string | null {
  const value = env[OPT_OUT_VAR];
  if (value === undefined || value.trim() === '' || nativeApprovalDisabled(env)) return null;
  return (
    `warning: ${OPT_OUT_VAR}=${JSON.stringify(value)} is not recognized, so the native ` +
    `approval dialog stays on. To turn it off, use off, 0, false or no.`
  );
}

/** A helper program to run, and the platform whose rules apply to it. */
export interface HelperInvocation {
  program: string;
  args: string[];
  env: Record<string, string>;
  platform: string;
}

/** How a helper ended. */
export interface HelperOutcome {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the helper could not start or misbehaved (for example, too much output). */
  error?: string;
  /** Set when the call was cancelled: the helper was killed, or never started. */
  aborted?: true;
}

/**
 * osascript with the constant script. The message goes in PROMPT_VAR; the title and the
 * timeout are data after `--`. The environment is PATH, well-formed locale names and
 * PROMPT_VAR, nothing else.
 */
export function macDialogInvocation(
  message: string,
  timeoutMs: number,
  parentEnv: Record<string, string | undefined> = process.env,
  title: string = DIALOG_TITLE
): HelperInvocation {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return {
    program: MAC_HELPER,
    args: ['-e', MAC_DIALOG_SCRIPT, '--', title, String(seconds)],
    env: { ...buildChildEnv(POSIX_TRUSTED_DIRS, 'darwin', parentEnv), [PROMPT_VAR]: message },
    platform: 'darwin',
  };
}

/** Windows PowerShell with the constant script encoded; the message and title are in env vars. */
export function windowsDialogInvocation(
  message: string,
  parentEnv: Record<string, string | undefined> = process.env,
  title: string = DIALOG_TITLE
): HelperInvocation {
  const root = windowsSystemRoot(parentEnv);
  const system32 = path.win32.join(root, 'System32');
  return {
    program: path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(WINDOWS_DIALOG_SCRIPT, 'utf16le').toString('base64'),
    ],
    env: {
      ...buildChildEnv([system32], 'win32', parentEnv),
      [PROMPT_VAR]: message,
      [TITLE_VAR]: title,
    },
    platform: 'win32',
  };
}

/** Longest client name shown in a dialog title. */
const MAX_CLIENT_NAME = 40;

/**
 * A client's self-reported name, made safe for a dialog title: printable ASCII only,
 * without quotes or backslashes, trimmed, at most 40 characters. Anything else is ''.
 */
export function sanitizeClientName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name
    .replace(/[^\x20-\x7e]|["'\\]/g, '')
    .trim()
    .slice(0, MAX_CLIENT_NAME)
    .trim();
}

/**
 * The dialog title: which client asked, and this server's sequence number for the
 * dialog, so dialogs from several servers or clients can be told apart. The name is the
 * client's own claim, shown as a hint, never as proof.
 */
export function dialogTitle(sequence: number, clientName: unknown): string {
  return `${DIALOG_TITLE} #${sequence} - ${sanitizeClientName(clientName) || 'unknown client'}`;
}

/**
 * Whether a helper's outcome is an explicit approval: it exited 0 on its own, with no
 * error, and printed exactly the approval token. Everything else is a denial.
 */
export function isHelperApproval(platform: string, outcome: HelperOutcome): boolean {
  if (outcome.error !== undefined || outcome.timedOut || outcome.aborted) return false;
  if (outcome.code !== 0 || outcome.signal !== null) return false;
  const expected =
    platform === 'darwin' ? MAC_APPROVED : platform === 'win32' ? WINDOWS_APPROVED : null;
  return expected !== null && outcome.stdout.trim() === expected;
}

/** Process operations, injectable for tests. */
export interface HelperDeps {
  spawn: (program: string, args: string[], options: SpawnOptions) => ChildProcess;
  track: (child: ChildProcess) => void;
  stop: (child: ChildProcess) => void;
}

const defaultDeps: HelperDeps = {
  // Runs without a shell. `program` is a fixed system path (osascript, or powershell.exe in System32).
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process
  spawn: (program, args, options) => nodeSpawn(program, args, options),
  track,
  stop: (child) => stopChild(child),
};

/**
 * Run a helper and collect how it ended. Never rejects: a failure to start is an outcome
 * with `error` set. The helper is registered with the same child tracking as commands, so
 * every server shutdown path kills it, and it is killed after `killAfterMs`, or as soon
 * as `signal` aborts (an outcome with `aborted` set). An already-aborted signal never
 * starts it. `onSpawn` is told the helper's pid once it has started; if it throws, the
 * helper is stopped and the outcome carries the error.
 *
 * No shell; stdin closed; on POSIX it leads its own process group. windowsHide is false
 * on purpose: Windows applies a hidden-window start flag to the first window a process
 * shows, which for this helper could be the MessageBox itself (unverified on Windows).
 */
export function runHelper(
  invocation: HelperInvocation,
  killAfterMs: number,
  deps: HelperDeps = defaultDeps,
  signal?: AbortSignal,
  onSpawn?: (pid: number) => void
): Promise<HelperOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }
    const isWindows = invocation.platform === 'win32';
    let child: ChildProcess;
    try {
      child = deps.spawn(invocation.program, [...invocation.args], {
        cwd: isWindows ? windowsSystemRoot(invocation.env) : '/',
        env: invocation.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWindows,
        windowsHide: false,
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    deps.track(child);

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = false;
    let failure: string | undefined;
    let done = false;

    const stop = () => {
      try {
        deps.stop(child);
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, killAfterMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number | null, exitSignal: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const outcome: HelperOutcome = {
        code,
        signal: exitSignal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
      };
      if (failure !== undefined) outcome.error = failure;
      if (aborted) outcome.aborted = true;
      resolve(outcome);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_HELPER_OUTPUT) {
        failure ??= 'helper output exceeded the limit';
        return stop();
      }
      out.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes > MAX_HELPER_OUTPUT) {
        failure ??= 'helper error output exceeded the limit';
        return stop();
      }
      err.push(chunk);
    });
    child.on('error', (error: Error) => {
      failure ??= error.message;
      finish(null, null);
    });
    child.on('close', (code: number | null, signal: string | null) => finish(code, signal));

    if (child.pid !== undefined && onSpawn) {
      try {
        onSpawn(child.pid);
      } catch (error) {
        // Fail closed: a dialog whose pid could not be recorded is stopped, and the outcome
        // (resolved once it has exited) carries the error, so it is never an approval.
        failure ??= error instanceof Error ? error.message : String(error);
        stop();
      }
    }
  });
}

/**
 * Check the helper before each use and return the path to start. On POSIX the helper and
 * every directory above it must be root-controlled, exactly as for user commands.
 */
function defaultVerifyHelper(invocation: HelperInvocation): string {
  if (invocation.platform === 'win32') {
    const real = realpathSync.native(invocation.program);
    if (!statSync(real).isFile() || !real.toLowerCase().endsWith('.exe')) {
      throw new Error(`Refusing approval helper ${invocation.program}: not an .exe file.`);
    }
    return real;
  }
  return assertTrustedPosixExecutable(invocation.program, path.dirname(invocation.program));
}

/** After any dialog closes, how long before the next one may appear. */
export const DIALOG_SETTLE_MS = 1500;

/** Denials (or unanswered dialogs) within `windowMs` that pause the dialog for `durationMs`. */
export interface ApprovalBackoff {
  maxDenials: number;
  windowMs: number;
  durationMs: number;
}

export const APPROVAL_BACKOFF: Readonly<ApprovalBackoff> = Object.freeze({
  maxDenials: 3,
  windowMs: 5 * 60 * 1000,
  durationMs: 5 * 60 * 1000,
});

/** Sleep `ms`; resolves false at once if `signal` aborts first. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<boolean>;

const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Refuses a request while native approval is paused after repeated denials. */
export class ApprovalBackoffError extends Error {}

/** Refuses a request identical to one already waiting or on screen. */
export class DuplicateApprovalError extends Error {}

/** Refuses when the lock directory or file cannot be trusted, or another dialog stays up too long. */
export class DialogLockError extends Error {}

/** A held lock. `waited` is true when another process held it first. */
export interface DialogLockHandle {
  waited: boolean;
  release(): void;
  /**
   * Record the pid of the dialog helper in the lock, so the lock is not taken over while
   * that dialog may still be on screen, even if this server dies.
   * @throws DialogLockError when it cannot be recorded; the lock is then left as it was
   */
  setHelper?(helperPid: number): void;
  /**
   * When the last dialog of any server sharing this lock closed, as recorded by
   * recordClose; undefined if none was recorded or it cannot be read.
   */
  lastClosedAt?: number;
  /** Record, for every server sharing the lock, when this holder's dialog closed. */
  recordClose?(at: number): void;
}

/** One super-shell approval dialog per user on screen at a time, across processes. */
export interface DialogLock {
  /**
   * Wait for the lock, polling. Resolves null when `signal` aborts first.
   * @throws DialogLockError when the lock cannot be trusted, or still held after timeoutMs
   */
  acquire(options: { signal?: AbortSignal; timeoutMs: number }): Promise<DialogLockHandle | null>;
}

export interface DialogLockOptions {
  /** Directory holding the lock (default: defaultDialogLockDir()). */
  dir?: string;
  /** How often to look again while another process holds it (default: 250 ms). */
  pollMs?: number;
  /** pid written into the lock (default: this process). */
  pid?: number;
  /** Whether a pid is alive (default: process.kill(pid, 0), false only on ESRCH). */
  isAlive?: (pid: number) => boolean;
  /** Current uid (default: process.getuid); not checked on Windows. */
  getuid?: () => number;
  platform?: string;
  now?: () => number;
  sleep?: Sleep;
  /** Test seam: runs just before a stale lock is moved aside. */
  beforeStaleRemove?: () => void;
}

const LOCK_FILE = 'dialog.lock';
/** Beside the lock: when the last dialog closed, so the settle delay holds across servers. */
const CLOSED_FILE = 'last-dialog-closed';
/** A lock file whose pid cannot be read yet is held for this long before it counts as stale. */
const UNREADABLE_LOCK_STALE_MS = 5000;
/**
 * No dialog can hold the lock longer than this: the approval timeout, the helper's grace,
 * and a minute of margin. An older lock is stale even if its pid looks alive, because
 * after a crash the pid may now belong to an unrelated process.
 */
export const MAX_LOCK_HOLD_MS = APPROVAL_TIMEOUT_MS + HELPER_GRACE_MS + 60_000;

/** The per-user lock directory under the temp directory. */
export function defaultDialogLockDir(platform: string = process.platform): string {
  const who =
    platform === 'win32' || typeof process.getuid !== 'function'
      ? os.userInfo().username.replace(/[^A-Za-z0-9_.-]/g, '_')
      : String(process.getuid());
  return path.join(os.tmpdir(), `super-shell-mcp-${who}`);
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}

/** Lock files still held by this process, released if it exits without releasing them. */
const heldLocks = new Map<
  string,
  { token: string; helper: number | null; isAlive: (pid: number) => boolean }
>();
let lockExitHookInstalled = false;

/**
 * On ordinary exit, remove each lock this process still holds, unless it recorded a
 * dialog helper that cannot be confirmed gone: the helper was only just told to stop, and
 * its dialog may still be on screen. That lock is left, with the helper's pid, for the
 * next server, which takes it over once the helper is gone (or the lock is too old).
 */
function releaseHeldLocksOnExit(): void {
  for (const [f, held] of heldLocks) {
    try {
      if (held.helper !== null && held.isAlive(held.helper)) continue;
      if (lockHasToken(f, held.token)) unlinkSync(f);
    } catch {
      /* already gone */
    }
  }
}

/** A fresh, unguessable token for one acquisition: `t` and 32 hex digits. */
function newLockToken(): string {
  return `t${randomBytes(16).toString('hex')}`;
}

/**
 * Parse a lock file: `pid token`, then optionally a space and the dialog helper's pid.
 * The token, unique to one acquisition, is what proves a lock is ours: an inode number
 * proves nothing, because Linux reuses a freed inode number at once. The earlier format,
 * `pid` or `pid helperPid`, parses with a null token, so it is never ours, though its
 * pids still count for staleness. Anything else parses as all null.
 */
function parseLock(raw: string): { pid: number | null; token: string | null; helper: number | null } {
  const text = raw.trim();
  const m = /^(\d+) (t[0-9a-f]{32})(?: (\d+))?$/.exec(text);
  if (m) return { pid: Number(m[1]), token: m[2], helper: m[3] === undefined ? null : Number(m[3]) };
  const old = /^(\d+)(?: (\d+))?$/.exec(text);
  if (old) return { pid: Number(old[1]), token: null, helper: old[2] === undefined ? null : Number(old[2]) };
  return { pid: null, token: null, helper: null };
}

/** Whether the lock file holds this token (a regular file, read without following links). */
function lockHasToken(file: string, token: string): boolean {
  try {
    return lstatSync(file).isFile() && parseLock(readFileSync(file, 'utf8')).token === token;
  } catch {
    return false;
  }
}

function releaseFile(file: string, token: string): void {
  if (heldLocks.get(file)?.token === token) heldLocks.delete(file);
  try {
    if (lockHasToken(file, token)) unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * An O_EXCL lock file in a per-user directory under the temp directory. The directory is
 * created 0700 and must be a real directory (not a symbolic link), owned by this user
 * (except on Windows), and not writable by others. The file is created exclusively, mode
 * 0600, and holds the holder's pid and a token unique to this acquisition (which alone
 * proves the lock is ours), then its dialog helper's pid once the helper starts.
 * It is stale once both are gone (ESRCH), or once it is older than MAX_LOCK_HOLD_MS.
 *
 * A stale file is never unlinked by name, because unlink acts on whatever file has the
 * name by then, which may be a fresh lock another waiter just created. It is renamed to
 * a unique tombstone instead (rename is atomic, so only one waiter moves any given
 * file), and the tombstone is deleted only if it is the very file judged stale (same
 * content, which includes that acquisition's token, and modification time). Otherwise it
 * is someone's fresh lock, and is linked back under the lock name, which fails rather than overwrite a lock created in between. One race
 * remains: if a third waiter creates a lock in the instant the name is empty, the moved
 * lock cannot go back, and two holders can each show a dialog.
 */
export function createDialogLock(options: DialogLockOptions = {}): DialogLock {
  const platform = options.platform ?? process.platform;
  const dir = options.dir ?? defaultDialogLockDir(platform);
  const file = path.join(dir, LOCK_FILE);
  const pollMs = options.pollMs ?? 250;
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const getuid = options.getuid ?? (() => (process.getuid ? process.getuid() : -1));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  const refuse = (why: string): never => {
    throw new DialogLockError(`Refusing approval: the dialog lock ${why}.`);
  };

  const checkDir = () => {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') {
        refuse(`directory ${dir} could not be created (${(error as Error).message})`);
      }
    }
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) refuse(`directory ${dir} is a symbolic link`);
    if (!st.isDirectory()) refuse(`directory ${dir} is not a directory`);
    if (platform !== 'win32') {
      if (st.uid !== getuid()) refuse(`directory ${dir} is not owned by the current user`);
      if (st.mode & 0o022) refuse(`directory ${dir} is writable by other users`);
    }
  };

  /** Create the lock file exclusively. Its token on success, null if it already exists. */
  const tryCreate = (): string | null => {
    let fd: number;
    try {
      fd = openSync(file, 'wx', 0o600);
    } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST') return null;
      return refuse(`file ${file} could not be created (${(error as Error).message})`);
    }
    const token = newLockToken();
    try {
      writeSync(fd, `${pid} ${token}`);
      return token;
    } finally {
      closeSync(fd);
    }
  };

  /**
   * One file's age and content, read through a single descriptor so both describe the
   * same file. Null only if `name` does not exist; any other failure refuses, so a lock
   * that exists but can't be read is never retried in a tight loop.
   */
  const snapshot = (name: string): { mtimeMs: number; raw: string } | null => {
    const gone = (error: unknown) => (error as { code?: string }).code === 'ENOENT';
    let fd: number;
    try {
      if (!lstatSync(name).isFile()) refuse(`file ${name} is not a regular file`);
      fd = openSync(name, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (error instanceof DialogLockError) throw error;
      if (gone(error)) return null;
      return refuse(`file ${name} could not be read (${(error as Error).message})`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) refuse(`file ${name} is not a regular file`);
      return { mtimeMs: st.mtimeMs, raw: readFileSync(fd, 'utf8') };
    } catch (error) {
      if (error instanceof DialogLockError) throw error;
      return refuse(`file ${name} could not be read (${(error as Error).message})`);
    } finally {
      closeSync(fd);
    }
  };

  /** Who holds the lock: null if the file vanished meanwhile. */
  const readHolder = () => {
    const snap = snapshot(file);
    return snap ? { ...parseLock(snap.raw), ...snap } : null;
  };

  /** Remove the file judged stale, and only that file; see the doc comment above. */
  const removeStale = (holder: { raw: string; mtimeMs: number }) => {
    const tomb = path.join(dir, `${LOCK_FILE}.stale.${pid}.${randomBytes(6).toString('hex')}`);
    options.beforeStaleRemove?.();
    try {
      renameSync(file, tomb);
    } catch {
      return; // already gone: someone else moved or released it
    }
    let same = false;
    try {
      // Content (with its token) and age, not inode, read as one file; rename keeps both.
      const moved = snapshot(tomb);
      same = moved !== null && moved.raw === holder.raw && moved.mtimeMs === holder.mtimeMs;
    } catch {
      /* unreadable: treat as not the same file */
    }
    if (!same) {
      // A fresh lock was moved: put it back, never over a lock created meanwhile.
      try {
        linkSync(tomb, file);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== 'EEXIST') {
          // No hard links on this file system: rename back only if the name is still free.
          try {
            lstatSync(file);
          } catch {
            try {
              renameSync(tomb, file);
              return;
            } catch {
              /* leave the tombstone */
            }
          }
        }
      }
    }
    try {
      unlinkSync(tomb);
    } catch {
      /* already gone */
    }
  };

  // Stale once the holder is gone and so is its dialog helper, if it recorded one: a
  // helper left behind by a killed server may still have its dialog on screen.
  // The age bound applies whatever the pids look like, since either may have been reused.
  // A lock naming this process's own pid that this process does not hold was left by a
  // dead server whose pid this one now has; it is stale once its helper, if any, is gone.
  const isStale = (holder: {
    pid: number | null;
    token: string | null;
    helper: number | null;
    mtimeMs: number;
  }) => {
    const age = Date.now() - holder.mtimeMs;
    if (holder.pid === null) return age > UNREADABLE_LOCK_STALE_MS;
    if (age > MAX_LOCK_HOLD_MS) return true;
    const helperGone = holder.helper === null || !isAlive(holder.helper);
    if (holder.pid === pid) {
      return (holder.token === null || heldLocks.get(file)?.token !== holder.token) && helperGone;
    }
    return !isAlive(holder.pid) && helperGone;
  };

  const closedFile = path.join(dir, CLOSED_FILE);

  /** The recorded close time, or undefined if there is none or it is not a plain number. */
  const readClosedAt = (): number | undefined => {
    try {
      if (!lstatSync(closedFile).isFile()) return undefined;
      const raw = readFileSync(closedFile, 'utf8').trim();
      return /^\d{1,16}$/.test(raw) ? Number(raw) : undefined;
    } catch {
      return undefined;
    }
  };

  /** Write the close time to a temporary file, then rename it into place (atomic). */
  const writeClosedAt = (at: number) => {
    const tmp = path.join(dir, `${CLOSED_FILE}.${pid}.${randomBytes(6).toString('hex')}`);
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        writeSync(fd, String(Math.floor(at)));
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, closedFile);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        /* never created */
      }
    }
  };

  /**
   * Replace our own lock file (only while it still holds our token) with one holding
   * `pid token helperPid`: written in full to a temporary file, then renamed over the
   * lock, so the lock is never empty or half written.
   */
  const writeHelper = (token: string, helperPid: number): void => {
    const failed = (why: string): never => {
      throw new DialogLockError(`Refusing approval: could not record the dialog helper in the lock (${why}).`);
    };
    const tmp = path.join(dir, `${LOCK_FILE}.new.${pid}.${randomBytes(6).toString('hex')}`);
    let created = false;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      created = true;
      try {
        writeSync(fd, `${pid} ${token} ${helperPid}`);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (created) {
        try {
          unlinkSync(tmp);
        } catch {
          /* already gone */
        }
      }
      return failed((error as Error).message);
    }
    try {
      if (!lockHasToken(file, token)) failed('the lock is no longer held by this server');
      renameSync(tmp, file);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      if (error instanceof DialogLockError) throw error;
      return failed((error as Error).message);
    }
  };

  return {
    async acquire({ signal, timeoutMs }) {
      const deadline = now() + timeoutMs;
      let waited = false;
      for (;;) {
        if (signal?.aborted) return null;
        checkDir();
        const token = tryCreate();
        if (token !== null) {
          const held = { token, helper: null as number | null, isAlive };
          heldLocks.set(file, held);
          if (!lockExitHookInstalled) {
            lockExitHookInstalled = true;
            process.on('exit', releaseHeldLocksOnExit);
          }
          let released = false;
          return {
            waited,
            lastClosedAt: readClosedAt(),
            recordClose: (at: number) => {
              if (!released) writeClosedAt(at);
            },
            release: () => {
              if (released) return;
              released = true;
              releaseFile(file, token);
            },
            setHelper: (helperPid: number) => {
              if (released) return;
              writeHelper(token, helperPid);
              held.helper = helperPid;
            },
          };
        }
        const holder = readHolder();
        if (holder && isStale(holder)) {
          removeStale(holder);
          continue;
        }
        if (holder === null) continue;
        waited = true;
        const left = deadline - now();
        if (left <= 0) {
          throw new DialogLockError(
            `Refusing approval: another super-shell-mcp approval dialog (pid ${holder.pid ?? 'unknown'}) ` +
              `has held the screen for over ${Math.round(timeoutMs / 1000)} seconds.`
          );
        }
        if (!(await sleep(Math.min(pollMs, left), signal))) return null;
      }
    },
  };
}

export interface NativeApproverOptions {
  /** Platform whose dialog to use (default: this one). */
  platform?: string;
  /** Environment read for the opt-out and SystemRoot (default: process.env). */
  env?: Record<string, string | undefined>;
  /** How long the human has to answer (default: APPROVAL_TIMEOUT_MS). */
  timeoutMs?: number;
  /**
   * Runs the helper (default: runHelper), killing it when `options.signal` aborts.
   * Injected by tests so no dialog ever appears.
   */
  run?: (
    invocation: HelperInvocation,
    killAfterMs: number,
    options: { signal?: AbortSignal; onSpawn?: (pid: number) => void }
  ) => Promise<HelperOutcome>;
  /** Checks the helper and returns the path to start (default: root-ownership checks). */
  verifyHelper?: (invocation: HelperInvocation) => string;
  log?: (message: string) => void;
  /** The client's self-reported name, read for each dialog's title. */
  clientName?: () => string | undefined;
  /** Wait after a dialog closes before the next appears (default: DIALOG_SETTLE_MS). */
  settleMs?: number;
  /** Denials that pause the dialog, and for how long (default: APPROVAL_BACKOFF). */
  backoff?: ApprovalBackoff;
  /** Cross-process lock (default: createDialogLock()); null for none, in tests. */
  lock?: DialogLock | null;
  now?: () => number;
  sleep?: Sleep;
}

/** Local HH:MM of `ms`, rounded up to the next minute, so the time has passed by then. */
function clockTime(ms: number): string {
  const d = new Date(Math.ceil(ms / 60000) * 60000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * An approver that asks through a native dialog, or null when this platform has none
 * (anything but macOS and Windows) or SUPER_SHELL_NATIVE_APPROVAL is off, 0, false or no.
 *
 * Resolves true only on an explicit Approve. Dialogs are shown one at a time, and only one
 * super-shell dialog per user across processes (a lock file); each request's timeout
 * starts when its dialog is shown. Against approval fatigue: after a dialog closes, the
 * next waits DIALOG_SETTLE_MS, whichever server showed it (the close time is recorded
 * beside the lock); a request identical to one waiting or on screen is refused; and
 * after 3 dialogs denied or left unanswered within 5 minutes, native approval is refused
 * for 5 minutes. An oversized message or a helper that fails its trust check rejects, which refuses the
 * command with that reason.
 *
 * When the request's signal aborts (the client cancelled or timed out the call), the
 * answer is deny at once: a dialog on screen is killed, and one still queued is dropped
 * without ever being shown.
 */
export function createNativeApprover(options: NativeApproverOptions = {}): Approver | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== 'darwin' && platform !== 'win32') return null;
  if (nativeApprovalDisabled(env)) return null;
  const log = options.log ?? (() => {});
  // Called once, at startup: an unrecognized opt-out is reported, and turns nothing off.
  const warning = optOutWarning(env);
  if (warning) log(warning);

  const timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  const run =
    options.run ??
    ((invocation, killAfterMs, { signal, onSpawn }) =>
      runHelper(invocation, killAfterMs, defaultDeps, signal, onSpawn));
  const verifyHelper = options.verifyHelper ?? defaultVerifyHelper;
  const clientName = options.clientName ?? (() => undefined);
  const settleMs = options.settleMs ?? DIALOG_SETTLE_MS;
  const backoff = options.backoff ?? APPROVAL_BACKOFF;
  const lock = options.lock === undefined ? createDialogLock({ platform }) : options.lock;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  let sequence = 0;
  let lastClosedAt: number | undefined;
  let denials: number[] = [];
  let pausedUntil = 0;
  const inFlight = new Set<string>();

  const assertNotPaused = () => {
    if (now() < pausedUntil) {
      throw new ApprovalBackoffError(
        `too many denied approvals; try again after ${clockTime(pausedUntil)}. ` +
          `${backoff.maxDenials} approval dialogs were denied or left unanswered within ` +
          `${Math.round(backoff.windowMs / 60000)} minutes, so the approval dialog is paused.`
      );
    }
  };

  const recordDenial = () => {
    const t = now();
    denials = denials.filter((d) => t - d < backoff.windowMs);
    denials.push(t);
    if (denials.length >= backoff.maxDenials) {
      pausedUntil = t + backoff.durationMs;
      denials = [];
      log(`native dialog: paused until ${clockTime(pausedUntil)} after repeated denials`);
    }
  };

  const invocationFor = (message: string, title: string) =>
    platform === 'darwin'
      ? macDialogInvocation(message, timeoutMs, env, title)
      : windowsDialogInvocation(message, env, title);

  const ask = async (message: string, signal?: AbortSignal): Promise<boolean> => {
    // Checked when this request's turn comes: a cancelled request is never shown, and one
    // queued behind the denial that started a pause is refused.
    if (signal?.aborted) {
      log('native dialog: denied (call cancelled before the dialog was shown)');
      return false;
    }
    assertNotPaused();
    const program = verifyHelper(invocationFor(message, DIALOG_TITLE));
    const killAfterMs = platform === 'darwin' ? timeoutMs + HELPER_GRACE_MS : timeoutMs;
    const cancelled = () => {
      log('native dialog: denied (call cancelled before the dialog was shown)');
      return false;
    };

    // Settle: a click or keypress meant for the previous dialog must not land on this one.
    if (lastClosedAt !== undefined && settleMs > 0) {
      const wait = lastClosedAt + settleMs - now();
      if (wait > 0 && !(await sleep(wait, signal))) return cancelled();
    }
    const handle = lock
      ? await lock.acquire({ signal, timeoutMs })
      : { waited: false, release: () => {} };
    if (!handle) return cancelled();
    let outcome: HelperOutcome;
    try {
      // Settle after another server's dialog too: a full delay after waiting for one, and
      // otherwise whatever remains since the last close any server recorded. Clamped to
      // settleMs, so a close time in the future can never stretch it.
      let settle = handle.waited ? settleMs : 0;
      if (handle.lastClosedAt !== undefined) {
        settle = Math.max(settle, Math.min(settleMs, handle.lastClosedAt + settleMs - now()));
      }
      if (settleMs > 0 && settle > 0 && !(await sleep(settle, signal))) return cancelled();
      sequence += 1;
      const invocation = invocationFor(message, dialogTitle(sequence, clientName()));
      invocation.program = program;
      try {
        outcome = await run(invocation, killAfterMs, {
          signal,
          onSpawn: (helperPid) => handle.setHelper?.(helperPid),
        });
      } catch (error) {
        log(`native dialog: denied (helper failed: ${error instanceof Error ? error.message : error})`);
        return false;
      } finally {
        lastClosedAt = now();
        handle.recordClose?.(lastClosedAt);
      }
    } finally {
      handle.release();
    }
    if (isHelperApproval(platform, outcome)) return true;
    if (!outcome.aborted && outcome.error === undefined) recordDenial();
    const detail = outcome.aborted
      ? 'call cancelled, dialog closed'
      : outcome.timedOut
        ? 'timed out'
        : (outcome.error ??
        `exit ${outcome.code ?? outcome.signal}, stdout ${JSON.stringify(outcome.stdout.trim().slice(0, 80))}, ` +
          `stderr ${JSON.stringify(outcome.stderr.trim().slice(0, 160))}`);
    log(`native dialog: denied (${detail})`);
    return false;
  };

  let queue: Promise<unknown> = Promise.resolve();
  const answer = (message: string, signal?: AbortSignal): Promise<boolean> => {
    const turn = queue.then(() => ask(message, signal));
    queue = turn.catch(() => undefined);
    if (!signal) return turn;
    if (signal.aborted) return Promise.resolve(false);
    // Answer deny as soon as the call is cancelled, even while an earlier dialog still
    // holds the queue; an Approve that lands after the abort never counts.
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
      turn.then(
        (approved) => {
          signal.removeEventListener('abort', onAbort);
          resolve(approved && !signal.aborted);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
  };

  return async (request: ApprovalRequest, approval: ApprovalOptions = {}): Promise<boolean> => {
    // Checked before queueing: an oversized, paused or duplicate request is refused
    // without showing anything.
    assertDialogArgumentsFit(request.args);
    const message = formatApprovalMessage(request);
    assertDialogFits(message);
    assertNotPaused();
    const key = JSON.stringify([request.command, request.args, request.cwd]);
    if (inFlight.has(key)) {
      throw new DuplicateApprovalError(
        `An identical '${request.command}' request (same arguments and directory) is ` +
          'already waiting for approval or on screen. Refusing the duplicate; answer that one first.'
      );
    }
    inFlight.add(key);
    try {
      return await answer(message, approval.signal);
    } finally {
      inFlight.delete(key);
    }
  };
}
