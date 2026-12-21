import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import {
  CommandSecurityLevel,
  analyzeArguments,
  assertNoSpecialFileOperands,
  defaultCommands,
  describeArgs,
  type CommandPolicyEntry,
} from '../policy.js';
import { assertBareName, resolveProgram } from '../program-resolver.js';
import { defaultTrustedDirs, windowsSystemRoot } from '../utils/platform-utils.js';

export { CommandSecurityLevel } from '../policy.js';
export type { ArgPolicy, CommandPolicyEntry } from '../policy.js';

/**
 * Result of a command that exited with status 0
 */
export interface CommandResult {
  /** Standard output from the command */
  stdout: string;
  /** Standard error from the command */
  stderr: string;
  /** Exit status (always 0 for a resolved result) */
  exitCode: number;
}

/** A command that started but did not exit cleanly. Carries what it produced. */
export class CommandExecutionError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
    readonly stdout: string,
    readonly stderr: string
  ) {
    super(message);
  }
}

/** What a human is asked to approve. */
export interface ApprovalRequest {
  /** The command name as requested */
  command: string;
  /** The program that will be executed (its real path) */
  program: string;
  /** The trusted-directory path the program was found at, when it differs from `program` */
  resolvedFrom?: string;
  /** The exact argument vector */
  args: readonly string[];
  /** Working directory the program will run in */
  cwd: string;
}

/** Per-request options passed to an approver. */
export interface ApprovalOptions {
  /**
   * Aborted when the client cancels or times out the tool call. The approver must then
   * withdraw the question (close the dialog, cancel the elicitation) and refuse.
   */
  signal?: AbortSignal;
}

/**
 * Asks a human whether a REQUIRES_APPROVAL command may run. Resolves true only on an
 * explicit approval; any other outcome, including a thrown error, refuses.
 */
export type Approver = (request: ApprovalRequest, options?: ApprovalOptions) => Promise<boolean>;

/** Thrown when no human approval channel exists, so approval cannot be requested. */
export class ApprovalUnavailableError extends Error {}

/**
 * Command service configuration options
 */
export interface CommandServiceOptions {
  /** Default timeout for command execution in milliseconds (default: 30000) */
  defaultTimeout?: number;
  /** Largest stdout or stderr, in bytes, before the command is stopped (default: 1 MiB) */
  maxBuffer?: number;
  /**
   * Most commands in flight at once, counting those awaiting approval (default: 4).
   * Calls beyond the limit are refused, never queued.
   */
  maxConcurrent?: number;
  /**
   * Approval channel for REQUIRES_APPROVAL commands. Without one, such commands are
   * refused. The MCP server supplies an approver backed by client form elicitation, with a
   * native OS dialog as the fallback on macOS and Windows.
   */
  approver?: Approver;
  /**
   * Directories programs are resolved from. Defaults to the fixed system directories;
   * exists for tests. The MCP server never sets it.
   */
  trustedDirs?: readonly string[];
}

/**
 * Options removed in 3.0.0. Commands never run through a shell, so passing one is an
 * error rather than something silently ignored.
 */
const REMOVED_OPTIONS = ['shell', 'useShell'] as const;

function rejectRemovedOptions(options: object): void {
  for (const name of REMOVED_OPTIONS) {
    if (Object.prototype.hasOwnProperty.call(options, name)) {
      throw new Error(
        `CommandService option '${name}' was removed in 3.0.0: commands never run through a shell.`
      );
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !(value instanceof RegExp)) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/** Locale values passed through to children: names only, never paths. */
const LOCALE_VARS = ['LANG', 'LC_ALL', 'LC_CTYPE'] as const;
const LOCALE_VALUE = /^[A-Za-z0-9_.@-]{1,64}$/;

/**
 * The environment a child receives. Constructed, never inherited: PATH holds only the
 * trusted directories, and nothing else from the server's environment reaches the child
 * apart from well-formed locale names.
 */
export function buildChildEnv(
  trustedDirs: readonly string[],
  platform: string = process.platform,
  parent: Record<string, string | undefined> = process.env
): Record<string, string> {
  if (platform === 'win32') {
    const root = windowsSystemRoot(parent);
    return { SystemRoot: root, windir: root, PATH: trustedDirs.join(';') };
  }
  const env: Record<string, string> = { PATH: trustedDirs.join(':') };
  for (const name of LOCALE_VARS) {
    const value = parent[name];
    if (value !== undefined && LOCALE_VALUE.test(value)) env[name] = value;
  }
  return env;
}

/**
 * Options for every child. No shell; stdin closed; argv[0] is the bare command name, so
 * a multi-call binary reached through a link behaves as the command that was authorized.
 * On POSIX the child leads its own process group (and session), so a stop reaches
 * anything it started and it has no controlling terminal.
 */
export function childSpawnOptions(
  command: string,
  cwd: string,
  env: Record<string, string>,
  platform: string = process.platform
): SpawnOptions & { stdio: ['ignore', 'pipe', 'pipe']; detached: boolean } {
  return {
    argv0: command,
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: platform !== 'win32',
    windowsHide: true,
  };
}

/** Stop a child immediately: its whole process group on POSIX, the process on Windows. */
export function stopChild(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  platform: string = process.platform,
  killGroup: (pid: number, signal: 'SIGKILL') => void = (pid, signal) => process.kill(pid, signal)
): void {
  if (platform !== 'win32' && child.pid !== undefined) {
    try {
      killGroup(-child.pid, 'SIGKILL');
      return;
    } catch {
      /* group already gone; fall through to the process itself */
    }
  }
  child.kill('SIGKILL');
}

/**
 * Children currently running, across every CommandService in this process. POSIX
 * children lead their own process groups, so they would survive the server; everything
 * here is stopped when the process exits or shuts down.
 */
const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

/** Stop every running child (and, on POSIX, its process group). Safe to call repeatedly. */
export function stopAllChildren(): void {
  for (const child of liveChildren) {
    try {
      stopChild(child);
    } catch {
      /* already gone */
    }
  }
  liveChildren.clear();
}

/**
 * Register a running child so every shutdown path (exit, signals, transport close) stops
 * it. Every process this server starts, approval helpers included, goes through here.
 */
export function track(child: ChildProcess): void {
  if (!exitHookInstalled) {
    // 'exit' handlers run synchronously, and process.kill is synchronous.
    process.on('exit', stopAllChildren);
    exitHookInstalled = true;
  }
  liveChildren.add(child);
  child.once('close', () => liveChildren.delete(child));
}

/** Options for one executeCommand call. */
export interface ExecuteOptions {
  /** Run-time limit in ms (default: the service's defaultTimeout). */
  timeout?: number;
  /** Aborted when the client cancels or times out the tool call. */
  signal?: AbortSignal;
}

/** @throws Error when the call's signal has aborted: the command must not proceed */
function assertNotCancelled(command: string, signal: AbortSignal | undefined, when: string): void {
  if (signal?.aborted) {
    throw new Error(`Command '${command}' was cancelled by the client ${when}; not run.`);
  }
}

/** One program to run, fully resolved and checked. */
export interface RunChildOptions {
  command: string;
  program: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeout: number;
  maxBuffer: number;
  /** Aborting it kills the program (its process group on POSIX). */
  signal?: AbortSignal;
}

/**
 * Run a resolved program with the options from childSpawnOptions, a constructed
 * environment, bounded output and a bounded run time. Callers do every policy check
 * first; this only runs. A signal already aborted means the program is never started.
 */
export function runChild(options: RunChildOptions): Promise<CommandResult> {
  const { command, program, args, cwd, env, timeout, maxBuffer, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new CommandExecutionError(
          `Command '${command}' was cancelled by the client before it started; not run.`,
          null,
          null,
          '',
          ''
        )
      );
      return;
    }
    // Runs without a shell. `program` is an absolute path the resolver verified in a trusted directory.
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process
    const child = spawn(program, [...args], childSpawnOptions(command, cwd, env));
    track(child);

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let failure: string | null = null;

    const stop = (why: string) => {
      if (failure === null) {
        failure = why;
        stopChild(child);
      }
    };
    const timer = setTimeout(() => stop(`timed out after ${timeout} ms`), timeout);
    const onAbort = () => stop('cancelled by the client');
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxBuffer) return stop(`output exceeded the ${maxBuffer}-byte limit`);
      out.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes > maxBuffer) return stop(`error output exceeded the ${maxBuffer}-byte limit`);
      err.push(chunk);
    });

    child.on('error', (error) => {
      cleanup();
      reject(
        new CommandExecutionError(`Failed to start '${command}': ${error.message}`, null, null, '', '')
      );
    });

    child.on('close', (code, signalName) => {
      cleanup();
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (failure === null && code === 0) {
        resolve({ stdout, stderr, exitCode: 0 });
        return;
      }
      const reason =
        failure ?? (code !== null ? `exit code ${code}` : `terminated by signal ${signalName}`);
      reject(
        new CommandExecutionError(
          `Command '${command}' failed (${reason})${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
          code,
          signalName,
          stdout,
          stderr
        )
      );
    });
  });
}

/**
 * Service for executing allowlisted commands.
 *
 * The policy is built once, from the built-in defaults, and frozen. Nothing reachable
 * from a request can change it. Every request is checked in this order, and the first
 * failure refuses: bare name, policy entry, FORBIDDEN, arguments, program resolution,
 * approval. Programs run directly, never through a shell.
 */
export class CommandService {
  private readonly policy: Readonly<Record<string, CommandPolicyEntry>>;
  private readonly defaultTimeout: number;
  private readonly maxBuffer: number;
  private readonly approver?: Approver;
  private readonly trustedDirs: readonly string[];
  private readonly maxConcurrent: number;
  private running = 0;

  constructor(options: CommandServiceOptions = {}) {
    rejectRemovedOptions(options);
    this.defaultTimeout = options.defaultTimeout ?? 30000;
    this.maxBuffer = options.maxBuffer ?? 1024 * 1024;
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.approver = options.approver;
    this.trustedDirs = Object.freeze([...(options.trustedDirs ?? defaultTrustedDirs())]);

    const policy: Record<string, CommandPolicyEntry> = Object.create(null);
    for (const entry of defaultCommands()) {
      policy[entry.command] = entry;
    }
    this.policy = deepFreeze(policy);
  }

  /**
   * The effective policy as a detached, JSON-safe copy. Mutating it changes nothing.
   */
  public getPolicy(): {
    platform: string;
    trustedDirectories: string[];
    approval: string;
    commands: Record<string, Record<string, unknown>>;
  } {
    const commands: Record<string, Record<string, unknown>> = {};
    for (const [name, entry] of Object.entries(this.policy)) {
      commands[name] = {
        command: entry.command,
        securityLevel: entry.securityLevel,
        description: entry.description,
        args: describeArgs(entry.args) ?? null,
      };
    }
    return {
      platform: process.platform,
      trustedDirectories: [...this.trustedDirs],
      approval:
        'requires_approval commands run only after the human approves them, through the ' +
        "client's approval prompt (MCP form elicitation) or, where the client has none (for " +
        'example Claude Desktop), a native system dialog on macOS and Windows. Without either ' +
        'they are refused. Arguments not listed are refused. ' +
        'A command with args null accepts no arguments.',
      commands,
    };
  }

  private lookup(name: string): CommandPolicyEntry | undefined {
    return Object.prototype.hasOwnProperty.call(this.policy, name) ? this.policy[name] : undefined;
  }

  /**
   * Ask the approval channel. Anything but an explicit `true` refuses, and so does any
   * answer once the call has been cancelled.
   */
  private async requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<void> {
    if (!this.approver) {
      throw new ApprovalUnavailableError(
        `Command '${request.command}' requires approval, but no approval channel is available ` +
          "(the MCP client did not declare the 'elicitation' capability). Refusing."
      );
    }
    let approved: boolean;
    try {
      approved = (await this.approver(request, { signal })) === true;
    } catch (error) {
      if (error instanceof ApprovalUnavailableError) throw error;
      assertNotCancelled(request.command, signal, 'during approval');
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Command '${request.command}' was not approved (${reason}). Refusing.`, {
        cause: error,
      });
    }
    assertNotCancelled(request.command, signal, 'during approval');
    if (!approved) {
      throw new Error(`Command '${request.command}' was not approved: denied by the user.`);
    }
  }

  /**
   * Execute a command
   * @param command A bare command name from the policy
   * @param args Command arguments, passed to the program unmodified
   * @param options `timeout` in ms; `signal`, aborted when the client cancels the call,
   *   withdraws a pending approval, refuses to start the program, or kills it
   * @returns Promise resolving to command output when the command exits with status 0
   */
  public async executeCommand(
    command: string,
    args: string[] = [],
    options: ExecuteOptions = {}
  ): Promise<CommandResult> {
    assertBareName(command);
    assertNotCancelled(command, options.signal, 'before it was checked');

    const entry = this.lookup(command);
    if (!entry) {
      throw new Error(
        `Command '${command}' is not in the command policy. Call get_policy for the commands available.`
      );
    }
    if (entry.securityLevel === CommandSecurityLevel.FORBIDDEN) {
      throw new Error(`Command '${command}' is forbidden by policy.`);
    }

    // Arguments are checked before execution AND before approval: a disallowed argument
    // is refused outright, never offered to a human.
    const { pathCandidates } = analyzeArguments(entry, args);
    // The child runs in this exact directory; the special-file check uses the same one.
    const cwd = process.cwd();
    this.checkSpecialFiles(entry, pathCandidates, cwd);

    const resolved = resolveProgram(command, this.trustedDirs);

    if (this.running >= this.maxConcurrent) {
      throw new Error(
        `Too many commands running (limit ${this.maxConcurrent}); refusing '${command}'. ` +
          'Retry once a running command has finished.'
      );
    }
    this.running++;
    try {
      return await this.approveAndRun(entry, command, args, resolved, cwd, options);
    } finally {
      this.running--;
    }
  }

  private async approveAndRun(
    entry: CommandPolicyEntry,
    command: string,
    args: string[],
    resolved: { program: string; resolvedFrom: string },
    cwd: string,
    options: ExecuteOptions
  ): Promise<CommandResult> {
    if (entry.securityLevel === CommandSecurityLevel.REQUIRES_APPROVAL) {
      await this.requestApproval(
        {
          command,
          program: resolved.program,
          resolvedFrom: resolved.resolvedFrom,
          args: [...args],
          cwd,
        },
        options.signal
      );
      // Re-resolve after the human answered: what runs must be what was approved.
      const again = resolveProgram(command, this.trustedDirs);
      if (again.program !== resolved.program) {
        throw new Error(
          `Refusing '${command}': it resolved to ${again.program} after approval of ${resolved.program}.`
        );
      }
    }

    // Approval can take minutes: check again immediately before the program starts.
    const { pathCandidates } = analyzeArguments(entry, args);
    this.checkSpecialFiles(entry, pathCandidates, cwd);
    // Last check before the program starts: an approval that outlived its call never runs.
    assertNotCancelled(command, options.signal, 'after approval');
    return runChild({
      command,
      program: resolved.program,
      args,
      cwd,
      env: buildChildEnv(this.trustedDirs),
      timeout: options.timeout || this.defaultTimeout,
      maxBuffer: this.maxBuffer,
      signal: options.signal,
    });
  }

  /**
   * Judges analyzeArguments' path candidates: flags included, not only operands, since
   * BSD getopt stops at the first operand, so `wc f -l` opens a file named `-l`. Only a
   * value taken by a flag before the first operand (`grep -e /dev/null f`) is skipped.
   */
  private checkSpecialFiles(
    entry: CommandPolicyEntry,
    candidates: readonly string[],
    cwd: string
  ): void {
    if (process.platform !== 'win32') {
      assertNoSpecialFileOperands(entry, candidates, cwd);
    }
  }
}
