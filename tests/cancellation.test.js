/**
 * A tools/call the client cancels (or times out) must stop asking for approval and must
 * never run its command. Exercised through the real built server over stdio, with form
 * elicitation as the approval channel and the native dialog turned off, so nothing here
 * can show a dialog.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const AbortController = globalThis.AbortController;
const POSIX = process.platform !== 'win32';
const ptest = POSIX ? test : test.skip;
const SERVER = fileURLToPath(new URL('../build/index.js', import.meta.url));

const until = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
};

describe('cancelling a tools/call over MCP', () => {
  let work;
  let client;
  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'ssm-cancel-')));
  });
  afterEach(async () => {
    await client?.close();
    client = undefined;
    rmSync(work, { recursive: true, force: true });
  });

  ptest('the server withdraws its approval request and the command never runs', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { SUPER_SHELL_NATIVE_APPROVAL: 'off' },
      stderr: 'pipe',
    });
    client = new Client({ name: 'cancel-test', version: '0' }, { capabilities: { elicitation: {} } });
    // One entry per elicitation the server sends: answer it by hand, or see it withdrawn.
    const asked = [];
    client.setRequestHandler(
      ElicitRequestSchema,
      (_req, extra) =>
        new Promise((resolve) => {
          const entry = { resolve, withdrawn: false };
          extra.signal.addEventListener('abort', () => {
            entry.withdrawn = true;
          });
          asked.push(entry);
        })
    );
    await client.connect(transport);
    const approve = (i) => asked[i].resolve({ action: 'accept', content: { approve: true } });

    // First an ordinary approved call. It also uses up elicitation request id 0: SDK 1.26
    // clients ignore notifications/cancelled for id 0 (`if (!requestId) return`), which
    // would hide the withdrawal this test looks for.
    const first = join(work, 'first');
    const firstCall = client.callTool({
      name: 'execute_command',
      arguments: { command: 'mkdir', args: [first] },
    });
    expect(await until(() => asked.length === 1, 5000)).toBe(true);
    approve(0);
    expect((await firstCall).isError).toBeFalsy();
    expect(existsSync(first)).toBe(true);

    // Now a call the client cancels while the human is being asked.
    const never = join(work, 'never');
    const call = new AbortController();
    const result = client
      .callTool(
        { name: 'execute_command', arguments: { command: 'mkdir', args: [never] } },
        undefined,
        { signal: call.signal }
      )
      .catch((e) => e);
    expect(await until(() => asked.length === 2, 5000)).toBe(true);
    call.abort();
    await result;
    // The server saw notifications/cancelled and cancelled its elicitation in turn.
    expect(await until(() => asked[1].withdrawn, 5000)).toBe(true);

    // A late Approve from the human, sent anyway, must not run the command.
    approve(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(never)).toBe(false);

    // The server is still healthy: the next call is asked about and runs once approved.
    const after = join(work, 'after');
    const afterCall = client.callTool({
      name: 'execute_command',
      arguments: { command: 'mkdir', args: [after] },
    });
    expect(await until(() => asked.length === 3, 5000)).toBe(true);
    approve(2);
    expect((await afterCall).isError).toBeFalsy();
    expect(existsSync(after)).toBe(true);
  });
});
