/**
 * The MCP server. Loaded by src/index.ts only after the startup environment check, so
 * nothing here (the SDK, zod, the logger) runs for a host that must be refused.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createApprovalChain } from './approval.js';
import { createNativeApprover } from './native-approval.js';
import {
  CommandExecutionError,
  CommandService,
  stopAllChildren,
} from './services/command-service.js';
import { detectPlatform } from './utils/platform-utils.js';
import { getLogger } from './utils/logger.js';

const VERSION = '3.0.1';

// In ESM, __dirname is not available directly, so we create it
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(__dirname, '../logs/super-shell-mcp.log');
console.error(`Log file path: ${LOG_FILE}`);
const logger = getLogger(LOG_FILE, true);

const ExecuteSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).optional(),
});

interface SuperShellMcpServerOptions {
  defaultTimeout?: number;
}

/**
 * SuperShellMcpServer - MCP server for executing allowlisted commands across platforms.
 *
 * The command policy is fixed at startup. No tool can change it, and no tool can approve
 * a command: approval is asked of the human through MCP form elicitation or, when the
 * client cannot ask, a native OS dialog the model has no way to answer.
 */
class SuperShellMcpServer {
  private readonly server: Server;
  private readonly commandService: CommandService;

  constructor(options: SuperShellMcpServerOptions = {}) {
    this.server = new Server(
      { name: 'super-shell-mcp', version: VERSION },
      { capabilities: { tools: {} } }
    );

    const log = (message: string) => logger.info(message);
    // The client's name is read per dialog: it is known only after initialize.
    const native = createNativeApprover({
      log,
      clientName: () => this.server.getClientVersion()?.name,
    });
    logger.info(
      native
        ? `Approval: MCP form elicitation, else a native dialog (${process.platform})`
        : 'Approval: MCP form elicitation only (no native dialog on this platform, or ' +
            'SUPER_SHELL_NATIVE_APPROVAL turned it off)'
    );
    this.commandService = new CommandService({
      defaultTimeout: options.defaultTimeout,
      approver: createApprovalChain({ server: this.server, native, log }),
    });

    this.setupRequestHandlers();

    this.server.onerror = (error) => {
      logger.error(`[MCP Error] ${error}`);
      console.error('[MCP Error]', error);
    };

    this.installShutdownHandlers();
  }

  /**
   * However the server stops, running children are killed first. They run in their own
   * process groups, so without this they would outlive the server and its timeouts.
   */
  private installShutdownHandlers(): void {
    let stopping = false;
    const shutdown = (reason: string, code: number) => {
      if (stopping) return;
      stopping = true;
      stopAllChildren();
      logger.info(`Shutting down: ${reason}`);
      logger.close();
      process.exit(code);
    };

    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(signal, () => shutdown(`received ${signal}`, 128 + os.constants.signals[signal]));
    }
    this.server.onclose = () => shutdown('transport closed', 0);
    process.stdin.on('end', () => shutdown('stdin closed', 0));
    process.stdin.on('close', () => shutdown('stdin closed', 0));
  }

  private tools() {
    return [
      {
        name: 'get_platform_info',
        description: 'Get information about the current platform and how commands are executed',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      {
        name: 'execute_command',
        description:
          'Run an allowlisted program directly, without a shell. Arguments must match the ' +
          "command's argument policy (see get_policy). Commands marked requires_approval run " +
          "only after the human approves them, through the client's approval prompt or, where " +
          'the client has none (for example Claude Desktop), a native system dialog on macOS ' +
          'and Windows. Without either they are refused. You cannot answer the approval ' +
          'yourself; wait for the human.',
        inputSchema: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'A bare command name from get_policy, for example "ls". Paths are refused.',
            },
            args: {
              type: 'array',
              items: { type: 'string' },
              description: 'Arguments, passed to the program exactly as given. No shell expansion.',
            },
          },
          required: ['command'],
        },
        annotations: {
          readOnlyHint: false,
          // Approval-gated commands (mv, cp, chmod...) can overwrite or alter files.
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      {
        name: 'get_policy',
        description:
          'Report the effective, read-only command policy: each command, its security level, ' +
          'the arguments it accepts, and how requires_approval commands are approved.',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    ];
  }

  private setupRequestHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.tools() }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case 'get_platform_info':
            return this.handleGetPlatformInfo();
          case 'execute_command':
            // Aborted on notifications/cancelled (also sent on a client-side request
            // timeout) and on disconnect: withdraws approval and kills the command.
            return await this.handleExecuteCommand(args, extra.signal);
          case 'get_policy':
            return this.json(this.commandService.getPolicy());
          default:
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
        }
      } catch (error) {
        if (error instanceof McpError) {
          throw error;
        }
        // A refusal is a result the model must act on, not a protocol error.
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
      }
    });
  }

  private async handleExecuteCommand(args: unknown, signal: AbortSignal) {
    const { command, args: commandArgs = [] } = ExecuteSchema.parse(args);
    logger.debug(`[execute_command] ${JSON.stringify({ command, args: commandArgs })}`);

    try {
      const result = await this.commandService.executeCommand(command, commandArgs, { signal });
      return {
        content: [
          { type: 'text', text: result.stdout },
          { type: 'text', text: result.stderr ? `Error output: ${result.stderr}` : '' },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error occurred';
      logger.info(`[execute_command refused or failed] ${message}`);
      const content = [{ type: 'text', text: message }];
      // A command that ran but failed keeps its exit status and whatever it printed.
      if (error instanceof CommandExecutionError) {
        content.push({
          type: 'text',
          text: JSON.stringify({ exitCode: error.exitCode, signal: error.signal }),
        });
        if (error.stdout) content.push({ type: 'text', text: error.stdout });
      }
      return { content, isError: true };
    }
  }

  private handleGetPlatformInfo() {
    const platform = detectPlatform();
    return this.json({
      platform,
      shellExecution: false,
      helpMessage:
        `Super Shell MCP is running on ${platform}. Commands run directly, never through a shell, so ` +
        'pipes, redirection, globbing, variables and command substitution are never interpreted.',
    });
  }

  private json(value: unknown) {
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
  }

  async run() {
    logger.info('Starting Super Shell MCP server');
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    logger.info('Super Shell MCP server running on stdio');
    console.error(`Super Shell MCP ${VERSION} server running on stdio`);
    console.error(`Log file: ${LOG_FILE}`);
  }
}

const serverOptions: SuperShellMcpServerOptions = {};
const commandTimeoutEnv = process.env.SUPER_SHELL_COMMAND_TIMEOUT;
if (commandTimeoutEnv !== undefined) {
  const parsedTimeout = Number(commandTimeoutEnv);
  if (!Number.isNaN(parsedTimeout) && parsedTimeout > 0) {
    serverOptions.defaultTimeout = parsedTimeout;
  }
}

const server = new SuperShellMcpServer(serverOptions);
server.run().catch((error) => {
  console.error(error);
  process.exit(1);
});
