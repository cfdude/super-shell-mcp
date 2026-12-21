/**
 * REAL native dialog tests. Each shows an actual macOS dialog for about one second: one
 * through the approver directly, one through the real server over MCP, closed by
 * disconnecting the client.
 *
 * Never part of `npm test`: the default jest config only matches *.test.js and ignores
 * tests/real/. Run it with `npm run test:real-dialog` (macOS, logged-in GUI session),
 * whenever src/native-approval.ts or the approval chain changes. Do not click the
 * dialog: the test proves spawn, parse and timeout-to-deny with no answer.
 */
import { execFileSync } from 'node:child_process';
import { URL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  HELPER_GRACE_MS,
  createNativeApprover,
  isHelperApproval,
  runHelper,
} from '../../build/native-approval.js';

const REAL = process.env.SUPER_SHELL_REAL_DIALOG === '1' && process.platform === 'darwin';
const rtest = REAL ? test : test.skip;

const request = {
  command: 'cat',
  program: '/bin/cat',
  args: ['real-dialog-test.txt'],
  cwd: '/tmp',
};

describe('real macOS approval dialog', () => {
  rtest('appears, gives up after 1 second with no click, and denies', async () => {
    const lines = [];
    let outcome;
    const approve = createNativeApprover({
      timeoutMs: 1000,
      log: (m) => lines.push(m),
      // The real runner; wrapped only to record the raw helper result.
      run: async (invocation, killAfterMs) => {
        outcome = await runHelper(invocation, killAfterMs);
        return outcome;
      },
    });
    expect(approve).not.toBeNull();

    const started = Date.now();
    const approved = await approve(request);
    const elapsed = Date.now() - started;
    console.log(JSON.stringify({ approved, elapsed, outcome, log: lines }, null, 2));

    // A dialog that never appeared (-1713, no window server) exits non-zero, so these
    // assertions fail rather than pass vacuously.
    expect(outcome.stdout.trim()).toBe('button returned:, gave up:true');
    expect(outcome.code).toBe(0);
    expect(outcome.signal).toBeNull();
    expect(outcome.timedOut).toBe(false);
    expect(isHelperApproval('darwin', outcome)).toBe(false);
    expect(approved).toBe(false);
    // osascript's own giving-up fired, well before the server-side kill timer.
    expect(elapsed).toBeLessThan(1000 + HELPER_GRACE_MS);
  });

  rtest('over MCP, a client without elicitation gets the dialog, and closing the connection kills it', async () => {
    const server = fileURLToPath(new URL('../../build/index.js', import.meta.url));
    const dialogPids = () =>
      execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.includes('/usr/bin/osascript') && l.includes('super-shell-mcp approval'))
        .map((l) => Number(l.trim().split(/\s+/)[0]));
    const until = async (fn, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return fn();
    };
    // Waits rather than asserting at once: one run saw a matching osascript in ps right
    // after the previous test's helper had closed. The cause is not yet established.
    expect(await until(() => dialogPids().length === 0, 5000)).toBe(true);

    const transport = new StdioClientTransport({ command: process.execPath, args: [server], stderr: 'pipe' });
    const client = new Client({ name: 'real-dialog', version: '0' }, { capabilities: {} });
    await client.connect(transport);
    const call = new globalThis.AbortController();
    const result = client
      .callTool(
        { name: 'execute_command', arguments: { command: 'cat', args: ['/etc/hosts'] } },
        undefined,
        { signal: call.signal }
      )
      .catch((e) => e);
    try {
      expect(await until(() => dialogPids().length === 1, 5000)).toBe(true);
      await client.close();
      expect(await until(() => dialogPids().length === 0, 5000)).toBe(true);
    } finally {
      // Closed here too, so a failed assertion still closes the client. A second close is
      // harmless, and a close that throws does not skip the cleanup after it.
      await client.close().catch(() => {});
      for (const pid of dialogPids()) process.kill(pid, 'SIGKILL');
      call.abort();
      await result;
    }
  });
});
