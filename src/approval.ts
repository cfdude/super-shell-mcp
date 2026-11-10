import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ApprovalUnavailableError,
  type ApprovalOptions,
  type ApprovalRequest,
  type Approver,
} from './services/command-service.js';

/** How long a human has to answer an approval prompt before it counts as refused. */
export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Largest approval prompt, in characters. A longer one is refused, never truncated: a
 * human cannot meaningfully review it, and a client might cut it off.
 */
export const MAX_PROMPT_CHARS = 8000;

/** Thrown when a command's approval prompt would exceed MAX_PROMPT_CHARS. */
export class PromptTooLargeError extends Error {}

/**
 * Characters escaped in the approval prompt: everything outside printable ASCII, the
 * double quote that delimits each value, and every character Markdown or HTML would
 * interpret (`< > & \` * _ [ ] |`), since clients may render the prompt. Backslashes are
 * handled by PROMPT_BACKSLASH.
 */
const PROMPT_ESCAPE = /[^\x20-\x7e]|["<>&`*_[\]|]/g;

/**
 * Backslashes that must be escaped: every one not followed by a letter or digit, and every
 * one followed by a lowercase `u`. A backslash before any other letter or digit is shown as
 * it is, so Windows paths stay readable: Markdown shows it literally there, and it can't
 * start a `\uXXXX` escape, so every `\u` in the prompt is an escape.
 */
const PROMPT_BACKSLASH = /\\(?![A-Za-tv-z0-9])/g;

/**
 * Spaces that could hide or pad text: each space of a run of two or more, and a space at
 * the start or end of a value. A single space between words stays readable as it is.
 */
const PROMPT_SPACES = / {2,}|^ | $/g;

/**
 * Render a value for the approval prompt, quoted, with PROMPT_ESCAPE characters and
 * PROMPT_SPACES shown as visible `\uXXXX` escapes. An argument then cannot hide text,
 * reorder the prompt with bidirectional controls, fake extra lines, pad itself out of
 * view, or change how a client renders the prompt.
 */
export function escapeForPrompt(value: string): string {
  // Backslashes first, judged against the original text; the escapes this inserts contain
  // no character the next two passes touch.
  const escaped = value
    .replace(PROMPT_BACKSLASH, '\\u005c')
    .replace(PROMPT_ESCAPE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(PROMPT_SPACES, (run) => '\\u0020'.repeat(run.length));
  return `"${escaped}"`;
}

/**
 * The exact text a human sees when asked to approve a command. Each argument gets its own
 * numbered line with its length, so padding or look-alike arguments stand out.
 * @throws PromptTooLargeError when the prompt would exceed MAX_PROMPT_CHARS
 */
export function formatApprovalMessage(request: ApprovalRequest): string {
  const lines = [
    'super-shell-mcp is asking to run a command that requires your approval.',
    '',
    `Command:    ${escapeForPrompt(request.command)}`,
    `Program:    ${escapeForPrompt(request.program)}`,
  ];
  if (request.resolvedFrom && request.resolvedFrom !== request.program) {
    lines.push(`Found at:   ${escapeForPrompt(request.resolvedFrom)}`);
  }
  lines.push(`Directory:  ${escapeForPrompt(request.cwd)}`, '');
  if (request.args.length === 0) {
    lines.push('Arguments (0): none');
  } else {
    lines.push(`Arguments (${request.args.length}):`);
    request.args.forEach((arg, i) => {
      lines.push(`  ${i + 1}. length ${arg.length}: ${escapeForPrompt(arg)}`);
    });
  }
  lines.push(
    '',
    'No shell is involved: each argument is passed to the program exactly as shown.',
    'Approve only if you intended this exact command.'
  );
  const message = lines.join('\n');
  if (message.length > MAX_PROMPT_CHARS) {
    throw new PromptTooLargeError(
      `The approval prompt for '${request.command}' would be ${message.length} characters, ` +
        `over the ${MAX_PROMPT_CHARS}-character limit, too large to review. Refusing; ` +
        'split the work into smaller commands.'
    );
  }
  return message;
}

/**
 * Whether the client can be sent a form elicitation request: only when its declared
 * capability names `elicitation.form`. The SDK, parsing initialize, already rewrites the
 * pre-mode spelling `elicitation: {}` to `{form: {}}`, so nothing else needs guessing. An
 * `elicitation` naming only `url` or an unknown mode is never sent a form.
 */
export function isFormElicitationCapable(
  capabilities: { elicitation?: { form?: unknown } } | undefined
): boolean {
  return Boolean(capabilities?.elicitation?.form);
}

/**
 * An approver that asks the human through MCP form elicitation.
 *
 * Only the `elicitation` capability counts, and only in form mode: it is the one
 * capability meaning a human is asked to answer this server. `sampling` would route the
 * decision to a model and is never treated as approval. The capability is checked on
 * every request, after the client has connected. The request's signal is passed to the
 * SDK, which on abort sends the client notifications/cancelled and rejects.
 */
export function createElicitationApprover(
  server: Pick<Server, 'getClientCapabilities' | 'elicitInput'>
): Approver {
  return async (request: ApprovalRequest, approval: ApprovalOptions = {}): Promise<boolean> => {
    if (!isFormElicitationCapable(server.getClientCapabilities())) {
      throw new ApprovalUnavailableError(
        `Command '${request.command}' requires approval, and this MCP client did not declare ` +
          "form-mode 'elicitation', so a human cannot be asked. Refusing. " +
          'Use a client that supports form elicitation to run approval-gated commands.'
      );
    }

    // Built before asking: an oversized prompt refuses without reaching the human.
    const message = formatApprovalMessage(request);
    const result = await server.elicitInput(
      {
        message,
        requestedSchema: {
          type: 'object',
          properties: {
            // Deliberately no `default`: a client applying defaults must not approve.
            approve: {
              type: 'boolean',
              title: 'Run this command',
              description: 'Check to run exactly the command shown above.',
            },
          },
          required: ['approve'],
        },
      },
      { timeout: APPROVAL_TIMEOUT_MS, signal: approval.signal }
    );

    return result.action === 'accept' && result.content?.approve === true;
  };
}

/** The channels an approval chain tries, and where it logs which one answered. */
export interface ApprovalChainOptions {
  server: Pick<Server, 'getClientCapabilities' | 'elicitInput'>;
  /** Native OS dialog approver, or null/undefined when this platform has none. */
  native?: Approver | null;
  log?: (message: string) => void;
}

/**
 * The server's approver. Per request, in order: MCP form elicitation when the client is
 * form-capable; otherwise the native OS dialog when one exists; otherwise refuse with
 * ApprovalUnavailableError. The channel is chosen before anyone is asked. Once a channel
 * is asked, its answer stands: a declined, failed or timed-out elicitation never falls
 * through to the dialog, and a failed dialog never falls through to anything. The
 * request's signal goes to whichever channel is asked, so a cancelled call withdraws it.
 */
export function createApprovalChain(options: ApprovalChainOptions): Approver {
  const elicit = createElicitationApprover(options.server);
  const native = options.native ?? null;
  const log = options.log ?? (() => {});

  const ask = async (
    channel: string,
    approver: Approver,
    request: ApprovalRequest,
    approval: ApprovalOptions
  ) => {
    let approved: boolean;
    try {
      approved = (await approver(request, approval)) === true;
    } catch (error) {
      log(
        `[approval] '${request.command}' via ${channel}: error, refused ` +
          `(${error instanceof Error ? error.message : String(error)})`
      );
      throw error;
    }
    log(`[approval] '${request.command}' via ${channel}: ${approved ? 'approved' : 'denied'}`);
    return approved;
  };

  return async (request: ApprovalRequest, approval: ApprovalOptions = {}): Promise<boolean> => {
    if (isFormElicitationCapable(options.server.getClientCapabilities())) {
      return ask('MCP elicitation', elicit, request, approval);
    }
    if (native) {
      return ask('native dialog', native, request, approval);
    }
    log(`[approval] '${request.command}': no approval channel, refused`);
    throw new ApprovalUnavailableError(
      `Command '${request.command}' requires approval, and no approval channel is available: ` +
        "this MCP client did not declare form-mode 'elicitation', and no native approval " +
        'dialog is available (only on macOS and Windows, and not when ' +
        'SUPER_SHELL_NATIVE_APPROVAL is off, 0, false or no). Refusing.'
    );
  };
}
