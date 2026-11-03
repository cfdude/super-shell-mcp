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
import { realpathSync, statSync } from 'fs';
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

/**
 * PowerShell run on Windows. Constant: the message is read from WINDOWS_PROMPT_VAR. The
 * second button (No) is the default. Prints APPROVE only when Yes was clicked.
 * UNVERIFIED: this has not been run on Windows; see SECURITY.md.
 */
export const WINDOWS_DIALOG_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$answer = [System.Windows.Forms.MessageBox]::Show(' +
    `$env:${WINDOWS_PROMPT_VAR}, '${DIALOG_TITLE}', ` +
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

/** Windows PowerShell with the constant script encoded; the message is in an env var. */
export function windowsDialogInvocation(
  message: string,
  parentEnv: Record<string, string | undefined> = process.env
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
    env: { ...buildChildEnv([system32], 'win32', parentEnv), [WINDOWS_PROMPT_VAR]: message },
    platform: 'win32',
  };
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
  spawn: (program, args, options) => nodeSpawn(program, args, options),
  track,
  stop: (child) => stopChild(child),
};

/**
 * Run a helper and collect how it ended. Never rejects: a failure to start is an outcome
 * with `error` set. The helper is registered with the same child tracking as commands, so
 * every server shutdown path kills it, and it is killed after `killAfterMs`, or as soon
 * as `signal` aborts (an outcome with `aborted` set). An already-aborted signal never
 * starts it.
 *
 * No shell; stdin closed; on POSIX it leads its own process group. windowsHide is false
 * on purpose: Windows applies a hidden-window start flag to the first window a process
 * shows, which for this helper could be the MessageBox itself (unverified on Windows).
 */
export function runHelper(
  invocation: HelperInvocation,
  killAfterMs: number,
  deps: HelperDeps = defaultDeps,
  signal?: AbortSignal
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
    options: { signal?: AbortSignal }
  ) => Promise<HelperOutcome>;
  /** Checks the helper and returns the path to start (default: root-ownership checks). */
  verifyHelper?: (invocation: HelperInvocation) => string;
  log?: (message: string) => void;
}

/**
 * An approver that asks through a native dialog, or null when this platform has none
 * (anything but macOS and Windows) or SUPER_SHELL_NATIVE_APPROVAL is off, 0, false or no.
 *
 * Resolves true only on an explicit Approve. Dialogs are shown one at a time; each
 * request's timeout starts when its dialog is shown. An oversized message or a helper
 * that fails its trust check rejects, which refuses the command with that reason.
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
    ((invocation, killAfterMs, { signal }) =>
      runHelper(invocation, killAfterMs, defaultDeps, signal));
  const verifyHelper = options.verifyHelper ?? defaultVerifyHelper;

  const ask = async (message: string, signal?: AbortSignal): Promise<boolean> => {
    // Checked when this request's turn comes: a cancelled request is never shown.
    if (signal?.aborted) {
      log('native dialog: denied (call cancelled before the dialog was shown)');
      return false;
    }
    const invocation =
      platform === 'darwin'
        ? macDialogInvocation(message, timeoutMs, env)
        : windowsDialogInvocation(message, env);
    invocation.program = verifyHelper(invocation);
    const killAfterMs = platform === 'darwin' ? timeoutMs + HELPER_GRACE_MS : timeoutMs;

    let outcome: HelperOutcome;
    try {
      outcome = await run(invocation, killAfterMs, { signal });
    } catch (error) {
      log(`native dialog: denied (helper failed: ${error instanceof Error ? error.message : error})`);
      return false;
    }
    if (isHelperApproval(platform, outcome)) return true;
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
  return async (request: ApprovalRequest, approval: ApprovalOptions = {}): Promise<boolean> => {
    const { signal } = approval;
    // Checked before queueing: an oversized request is refused without showing anything.
    assertDialogArgumentsFit(request.args);
    const message = formatApprovalMessage(request);
    assertDialogFits(message);
    const turn = queue.then(() => ask(message, signal));
    queue = turn.catch(() => undefined);
    if (!signal) return turn;
    if (signal.aborted) return false;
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
}
