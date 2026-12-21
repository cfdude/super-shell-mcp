#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath, URL } from 'node:url';

/**
 * Example client for the Super Shell MCP server.
 *
 * Run `npm run build` first, then `node examples/client-example.js`.
 *
 * The policy is fixed in the server: this client can read it, but nothing can change it.
 * Commands marked requires_approval are asked about through MCP elicitation. This
 * example declares the `elicitation` capability and DECLINES every request, to show
 * that a declined command never runs. A real client shows the prompt to a human.
 */
async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../build/index.js', import.meta.url))],
  });

  const client = new Client(
    { name: 'super-shell-example', version: '1.0.0' },
    { capabilities: { elicitation: {} } }
  );

  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    console.log('\nThe server asked for approval:\n');
    console.log(request.params.message);
    console.log('\n(this example declines)');
    return { action: 'decline' };
  });

  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    console.log('Available tools:');
    for (const tool of tools) console.log(`- ${tool.name}: ${tool.description}`);

    const policy = await client.callTool({ name: 'get_policy', arguments: {} });
    const { commands } = JSON.parse(policy.content[0].text);
    console.log('\nCommands and security levels:');
    for (const [name, entry] of Object.entries(commands)) {
      console.log(`- ${name}: ${entry.securityLevel}`);
    }

    console.log('\nA safe command (ls -la):');
    const ls = await client.callTool({
      name: 'execute_command',
      arguments: { command: 'ls', args: ['-la'] },
    });
    console.log(ls.content[0].text);

    console.log('\nA disallowed flag is refused, not sent for approval (ls -R):');
    const lsR = await client.callTool({
      name: 'execute_command',
      arguments: { command: 'ls', args: ['-R'] },
    });
    console.log(lsR.content[0].text);

    console.log('\nAn approval-gated command (mkdir example-dir):');
    const mkdir = await client.callTool({
      name: 'execute_command',
      arguments: { command: 'mkdir', args: ['example-dir'] },
    });
    console.log(mkdir.content[0].text);

    console.log('\nA forbidden command (rm):');
    const rm = await client.callTool({
      name: 'execute_command',
      arguments: { command: 'rm', args: ['example-dir'] },
    });
    console.log(rm.content[0].text);
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
