import { execFile } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import { getPlatformSpecificCommands } from '../utils/command-whitelist-utils.js';

const execFileAsync = promisify(execFile);

/**
 * Command security level classification
 */
export enum CommandSecurityLevel {
  /** Safe commands that can be executed without approval */
  SAFE = 'safe',
  /** Commands that run only after a human approves them through MCP elicitation */
  REQUIRES_APPROVAL = 'requires_approval',
  /** Commands that are explicitly forbidden */
  FORBIDDEN = 'forbidden'
}

/**
 * Command whitelist entry
 */
export interface CommandWhitelistEntry {
  /** The command name */
  command: string;
  /** Security level of the command */
  securityLevel: CommandSecurityLevel;
  /** Allowed arguments (string for exact match, RegExp for pattern match) */
  allowedArgs?: Array<string | RegExp>;
  /** Description of the command for documentation */
  description?: string;
}

/**
 * Result of command execution
 */
export interface CommandResult {
  /** Standard output from the command */
  stdout: string;
  /** Standard error from the command */
  stderr: string;
}

/** What a human is asked to approve. */
export interface ApprovalRequest {
  /** The command name as requested */
  command: string;
  /** The program that will be executed */
  program: string;
  /** The trusted-directory path the program was found at, when it differs from `program` */
  resolvedFrom?: string;
  /** The exact argument vector */
  args: readonly string[];
  /** Working directory the program will run in */
  cwd: string;
}

/**
 * Asks a human whether a REQUIRES_APPROVAL command may run. Resolves true only on an
 * explicit approval; any other outcome, including a thrown error, refuses.
 */
export type Approver = (request: ApprovalRequest) => Promise<boolean>;

/** Thrown when no human approval channel exists, so approval cannot be requested. */
export class ApprovalUnavailableError extends Error {}

/**
 * Command service configuration options
 */
export interface CommandServiceOptions {
  /** Default timeout for command execution in milliseconds (default: 30000) */
  defaultTimeout?: number;
  /**
   * Approval channel for REQUIRES_APPROVAL commands. Without one, such commands are
   * refused. The MCP server supplies an approver backed by client elicitation.
   */
  approver?: Approver;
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

/**
 * Service for executing whitelisted commands.
 *
 * The policy is built once, from the built-in defaults, and frozen. Nothing reachable
 * from a request can change it.
 */
export class CommandService {
  private readonly policy: Readonly<Record<string, Readonly<CommandWhitelistEntry>>>;
  private readonly defaultTimeout: number;
  private readonly approver?: Approver;

  constructor(options: CommandServiceOptions = {}) {
    rejectRemovedOptions(options);
    this.defaultTimeout = options.defaultTimeout ?? 30000;
    this.approver = options.approver;

    const policy: Record<string, CommandWhitelistEntry> = Object.create(null);
    for (const entry of getPlatformSpecificCommands()) {
      policy[entry.command] = { ...entry };
    }
    this.policy = deepFreeze(policy);
  }

  /**
   * The effective policy, as a detached copy. Mutating the result changes nothing.
   */
  public getPolicy(): { commands: Record<string, CommandWhitelistEntry> } {
    const commands: Record<string, CommandWhitelistEntry> = {};
    for (const [name, entry] of Object.entries(this.policy)) {
      commands[name] = {
        ...entry,
        allowedArgs: entry.allowedArgs ? [...entry.allowedArgs] : undefined,
      };
    }
    return { commands };
  }

  private lookup(name: string): Readonly<CommandWhitelistEntry> | undefined {
    return Object.prototype.hasOwnProperty.call(this.policy, name) ? this.policy[name] : undefined;
  }

  /**
   * Validate if a command and its arguments are allowed
   * @returns The security level of the command or null if not whitelisted
   */
  private validateCommand(command: string, args: string[]): CommandSecurityLevel | null {
    const baseCommand = path.basename(command);
    const entry = this.lookup(baseCommand);
    if (!entry) {
      return null;
    }

    if (entry.securityLevel === CommandSecurityLevel.FORBIDDEN) {
      return CommandSecurityLevel.FORBIDDEN;
    }

    if (entry.allowedArgs && entry.allowedArgs.length > 0) {
      const allArgsValid = args.every((arg, index) => {
        const pattern = entry.allowedArgs?.[index];
        if (!pattern) {
          return false;
        }
        return typeof pattern === 'string' ? arg === pattern : pattern.test(arg);
      });

      if (!allArgsValid) {
        return CommandSecurityLevel.REQUIRES_APPROVAL;
      }
    }

    return entry.securityLevel;
  }

  /**
   * Ask the approval channel. Anything but an explicit `true` refuses.
   */
  private async requestApproval(request: ApprovalRequest): Promise<void> {
    if (!this.approver) {
      throw new ApprovalUnavailableError(
        `Command '${request.command}' requires approval, but no approval channel is available ` +
          "(the MCP client did not declare the 'elicitation' capability). Refusing."
      );
    }
    let approved = false;
    try {
      approved = (await this.approver(request)) === true;
    } catch (error) {
      if (error instanceof ApprovalUnavailableError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Command '${request.command}' was not approved (${reason}). Refusing.`);
    }
    if (!approved) {
      throw new Error(`Command '${request.command}' was not approved: denied by the user.`);
    }
  }

  /**
   * Execute a command
   * @param command The command to execute
   * @param args Command arguments
   * @param options Additional options
   * @returns Promise resolving to command output
   */
  public async executeCommand(
    command: string,
    args: string[] = [],
    options: { timeout?: number } = {}
  ): Promise<CommandResult> {
    const securityLevel = this.validateCommand(command, args);

    if (securityLevel === null) {
      throw new Error(`Command '${command}' is not in the command policy.`);
    }

    if (securityLevel === CommandSecurityLevel.FORBIDDEN) {
      throw new Error(`Command '${command}' is forbidden by policy.`);
    }

    if (securityLevel === CommandSecurityLevel.REQUIRES_APPROVAL) {
      await this.requestApproval({ command, program: command, args: [...args], cwd: process.cwd() });
    }

    try {
      const timeout = options.timeout || this.defaultTimeout;
      const { stdout, stderr } = await execFileAsync(command, args, { timeout });
      return { stdout, stderr };
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Command execution failed: ${error.message}`);
      }
      throw error;
    }
  }
}
