import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ApprovalUnavailableError,
  type ApprovalRequest,
  type Approver,
} from './services/command-service.js';

/** How long a human has to answer an approval prompt before it counts as refused. */
export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Render a value for the approval prompt with every character outside printable ASCII
 * escaped, so an argument cannot hide text, reorder the prompt with bidirectional
 * controls, or fake extra lines.
 */
export function escapeForPrompt(value: string): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/** The exact text a human sees when asked to approve a command. */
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
  lines.push(
    `Arguments:  [${request.args.map(escapeForPrompt).join(', ')}]`,
    `Directory:  ${escapeForPrompt(request.cwd)}`,
    '',
    'No shell is involved: each argument is passed to the program exactly as shown.',
    'Approve only if you intended this exact command.'
  );
  return lines.join('\n');
}

/**
 * An approver that asks the human through MCP elicitation.
 *
 * Only the `elicitation` capability counts: it is the one capability meaning a human is
 * asked. `sampling` would route the decision to a model and is never treated as approval.
 * The capability is checked on every request, after the client has connected.
 */
export function createElicitationApprover(server: Server): Approver {
  return async (request: ApprovalRequest): Promise<boolean> => {
    if (!server.getClientCapabilities()?.elicitation) {
      throw new ApprovalUnavailableError(
        `Command '${request.command}' requires approval, and this MCP client did not declare ` +
          "the 'elicitation' capability, so a human cannot be asked. Refusing. " +
          'Use a client that supports elicitation to run approval-gated commands.'
      );
    }

    const result = await server.elicitInput(
      {
        message: formatApprovalMessage(request),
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
      { timeout: APPROVAL_TIMEOUT_MS }
    );

    return result.action === 'accept' && result.content?.approve === true;
  };
}
