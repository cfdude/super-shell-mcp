/**
 * Exploit regressions for super-shell-mcp <= 2.0.15.
 *
 * Every test here exercises the REAL compiled build (`npm run build` first), never a
 * mock. All filesystem effects happen inside throwaway directories under os.tmpdir().
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  MAX_PROMPT_CHARS,
  createElicitationApprover,
  escapeForPrompt,
  formatApprovalMessage,
} from '../build/approval.js';
import {
  analyzeArguments,
  assertNoSpecialFileOperands,
  checkArguments,
  defaultCommands,
} from '../build/policy.js';
import {
  CommandExecutionError,
  CommandService,
  CommandSecurityLevel,
  buildChildEnv,
  childSpawnOptions,
  stopChild,
} from '../build/services/command-service.js';
import { PlatformType } from '../build/utils/platform-utils.js';

const SERVER = fileURLToPath(new URL('../build/index.js', import.meta.url));
const POSIX = process.platform !== 'win32';
const ptest = POSIX ? test : test.skip;

const dirs = [];
function tmp() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'ssm-sec-')));
  dirs.push(d);
  return d;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * Settle a promise, or report it still pending after `ms`. The pre-3.0 approval queue
 * never settles, so without this a regression would hang instead of failing.
 */
async function outcome(promise, ms = 3000) {
  let timer;
  const pending = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 'pending' }), ms);
  });
  const settled = promise.then(
    (value) => ({ status: 'resolved', value }),
    (error) => ({ status: 'rejected', error }),
  );
  const r = await Promise.race([settled, pending]);
  clearTimeout(timer);
  return r;
}

function expectRefused(r, pattern) {
  expect(r.status).toBe('rejected');
  if (pattern) expect(r.error.message).toMatch(pattern);
}

/** An approver that records every request and answers `answer`. */
function recordingApprover(answer) {
  const calls = [];
  const fn = async (req) => {
    calls.push(req);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  fn.calls = calls;
  return fn;
}

/**
 * Environment for every real server these tests start. With the native dialog off, a
 * client without elicitation is refused instead of a real dialog appearing on macOS.
 */
const SERVER_ENV = { SUPER_SHELL_NATIVE_APPROVAL: 'off' };

async function connect({ elicit } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: SERVER_ENV,
    stderr: 'pipe',
  });
  const client = new Client(
    { name: 'security-test', version: '0.0.0' },
    { capabilities: elicit ? { elicitation: {} } : {} },
  );
  const seen = [];
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      seen.push(req.params);
      return elicit(req.params);
    });
  }
  await client.connect(transport);
  return { client, seen };
}

function textOf(result) {
  return (result.content ?? []).map((c) => c.text ?? '').join('\n');
}

describe('GHSA-9rq7-22jx-rx4w / GHSA-wfc9-5qhq-qp6m: SAFE commands cannot run other programs', () => {
  ptest('find -exec cannot run an arbitrary program without approval', async () => {
    const d = tmp();
    const marker = join(d, 'MARKER');
    const svc = new CommandService();
    const r = await outcome(
      svc.executeCommand('find', [d, '-maxdepth', '0', '-exec', 'touch', marker, ';']),
    );
    expect(existsSync(marker)).toBe(false);
    expectRefused(r, /not in the command policy|not permitted/);
  });

  ptest('find is absent from the default policy', () => {
    const svc = new CommandService();
    expect(svc.getPolicy().commands.find).toBeUndefined();
  });

  ptest('a command given as a path runs nothing, even when its basename is SAFE', async () => {
    const d = tmp();
    const marker = join(d, 'MARKER');
    const fake = join(d, 'ls');
    writeFileSync(fake, `#!/bin/sh\n/usr/bin/touch "${marker}"\n`);
    chmodSync(fake, 0o755);
    const svc = new CommandService();
    const r = await outcome(svc.executeCommand(fake, []));
    expect(existsSync(marker)).toBe(false);
    expectRefused(r, /bare program name/);
  });

  test('echo via an absolute path is refused', async () => {
    const svc = new CommandService();
    expectRefused(await outcome(svc.executeCommand('/bin/echo', ['hi'])), /bare program name/);
    expectRefused(await outcome(svc.executeCommand('..\\echo', ['hi'])), /bare program name/);
    expectRefused(await outcome(svc.executeCommand('', [])), /bare program name/);
    expectRefused(await outcome(svc.executeCommand('echo\u0000x', [])), /bare program name/);
  });
});

describe('CWE-862: the model cannot widen its own authority', () => {
  const REMOVED_TOOLS = [
    'get_whitelist',
    'add_to_whitelist',
    'update_security_level',
    'remove_from_whitelist',
    'get_pending_commands',
    'approve_command',
    'deny_command',
  ];

  test('policy-mutating and self-approval tools are absent from the tool list', async () => {
    const { client } = await connect();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const removed of REMOVED_TOOLS) expect(names).not.toContain(removed);
      expect(names.sort()).toEqual(['execute_command', 'get_platform_info', 'get_policy']);

      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      expect(byName.get_policy.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      expect(byName.get_platform_info.annotations).toMatchObject({ readOnlyHint: true });
      expect(byName.execute_command.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });

      // Calling a removed tool is a protocol error, not a silent success.
      await expect(
        client.callTool({
          name: 'add_to_whitelist',
          arguments: { command: 'rm', securityLevel: 'safe' },
        }),
      ).rejects.toThrow(/Unknown tool/);
    } finally {
      await client.close();
    }
  });

  test('CommandService exposes no mutator or pending-approval API', () => {
    const svc = new CommandService();
    for (const m of [
      'addToWhitelist',
      'removeFromWhitelist',
      'updateSecurityLevel',
      'getPendingCommands',
      'queueCommandForApprovalNonBlocking',
      'approveCommand',
      'denyCommand',
    ]) {
      expect(svc[m]).toBeUndefined();
    }
  });

  ptest('add-then-approve cannot promote a FORBIDDEN command', async () => {
    const svc = new CommandService({ approver: recordingApprover(true) });
    // The pre-3.0 attack: overwrite rm as SAFE, then run it.
    try {
      svc.addToWhitelist({ command: 'rm', securityLevel: CommandSecurityLevel.SAFE });
    } catch {
      /* method gone */
    }
    const policy = svc.getPolicy();
    try {
      policy.commands.rm.securityLevel = 'safe';
    } catch {
      /* frozen */
    }
    const d = tmp();
    const victim = join(d, 'victim');
    writeFileSync(victim, 'x');
    const r = await outcome(svc.executeCommand('rm', [victim]));
    expect(existsSync(victim)).toBe(true);
    expectRefused(r, /forbidden/i);
    expect(svc.getPolicy().commands.rm.securityLevel).toBe(CommandSecurityLevel.FORBIDDEN);
  });
});

describe('CWE-78: no shell interpretation, ever', () => {
  ptest('the removed useShell option does not interpret metacharacters', async () => {
    const d = tmp();
    const marker = join(d, 'MARKER');
    let svc;
    try {
      svc = new CommandService({ useShell: true, shell: '/bin/sh' });
    } catch (e) {
      expect(e.message).toMatch(/removed/);
      return;
    }
    const r = await outcome(svc.executeCommand('echo', [`hi; /usr/bin/touch ${marker}`]));
    expect(existsSync(marker)).toBe(false);
    expect(r.status).toBe('resolved');
    expect(r.value.stdout.trim()).toBe(`hi; /usr/bin/touch ${marker}`);
  });

  test('no source file passes a shell option to a child process', () => {
    for (const f of ['../src/services/command-service.ts', '../src/index.ts', '../src/server.ts']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src).not.toMatch(/\bshell\s*:/);
      expect(src).not.toMatch(/(this|options|commandExecution\??)\.useShell/);
      expect(src).not.toMatch(/SUPER_SHELL_SHELL_PATH\s*\|\||CUSTOM_SHELL\s*\|\|/);
    }
  });

  test('the entry point checks the environment before loading the SDK or the server', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    const staticImports = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(staticImports.filter((m) => !m.startsWith('node:'))).toEqual([]);
    const check = src.indexOf('process.exit(1)');
    const load = src.indexOf("import('./server.js')");
    expect(check).toBeGreaterThan(-1);
    expect(load).toBeGreaterThan(check);
  });

  test.each([
    'SUPER_SHELL_USE_SHELL',
    'SUPER_SHELL_ENABLE_SHELL',
    'CUSTOM_SHELL',
    'SUPER_SHELL_SHELL_PATH',
  ])('the server refuses to start when %s is set', async (name) => {
    const env = { PATH: process.env.PATH ?? '', [name]: '1' };
    const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const code = await new Promise((resolve) => {
      const killer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve('still running');
      }, 4000);
      child.on('exit', (c) => {
        clearTimeout(killer);
        resolve(c);
      });
    });
    child.stdin.destroy();
    expect(code).not.toBe('still running');
    expect(code).not.toBe(0);
    expect(stderr).toContain(name);
    expect(stderr).toMatch(/removed/i);
  });
});

describe('argument allowlists: anything not allowed is refused, never sent to approval', () => {
  ptest('an unknown flag on a SAFE command is refused', async () => {
    const svc = new CommandService();
    expectRefused(await outcome(svc.executeCommand('ls', ['-Z'])), /not permitted/);
    expectRefused(await outcome(svc.executeCommand('ls', ['--color=always'])), /not permitted/);
    expectRefused(await outcome(svc.executeCommand('pwd', ['-L'])), /not permitted/);
  });

  ptest('an unknown flag on an approval command is refused without asking', async () => {
    const d = tmp();
    mkdirSync(join(d, 'src'));
    const approver = recordingApprover(true);
    const svc = new CommandService({ approver });
    const r = await outcome(svc.executeCommand('cp', ['-R', join(d, 'src'), join(d, 'dst')]));
    expectRefused(r, /not permitted/);
    expect(approver.calls).toHaveLength(0);
    expect(existsSync(join(d, 'dst'))).toBe(false);
  });

  ptest('grep -f / --file cannot read a pattern file, in any position or spelling', async () => {
    const d = tmp();
    const secret = join(d, 'secret');
    const target = join(d, 'target');
    writeFileSync(secret, 'AKIA\n');
    writeFileSync(target, 'AKIA\n');
    const approver = recordingApprover(true);
    const svc = new CommandService({ approver });
    for (const args of [
      ['-f', secret, target],
      ['-if', secret, target],
      [`--file=${secret}`, target],
      ['--file', secret, target],
      // GNU permutes: a flag after an operand is still a flag.
      ['AKIA', target, '-f', secret],
    ]) {
      expectRefused(await outcome(svc.executeCommand('grep', args)), /not permitted/);
    }
    expect(approver.calls).toHaveLength(0);
  });

  ptest('recursion flags are refused for every reader', async () => {
    const d = tmp();
    const svc = new CommandService({ approver: recordingApprover(true) });
    for (const [cmd, args] of [
      ['grep', ['-r', 'x', d]],
      ['grep', ['-R', 'x', d]],
      ['grep', ['--recursive', 'x', d]],
      ['grep', ['--dereference-recursive', 'x', d]],
      ['grep', ['-d', 'recurse', 'x', d]],
      ['grep', ['-ir', 'x', d]],
      ['ls', ['-R', d]],
      ['ls', ['-lR', d]],
      ['cp', ['-r', d, `${d}-copy`]],
      ['chmod', ['-R', '755', d]],
      ['tail', ['-f', join(d, 'x')]],
    ]) {
      expectRefused(await outcome(svc.executeCommand(cmd, args)), /not permitted/);
    }
  });

  ptest('head/tail refuse +-prefixed operands (obsolete option syntax, e.g. follow)', async () => {
    const d = tmp();
    const f = join(d, 'f.txt');
    writeFileSync(f, 'a\nb\n');
    const svc = new CommandService({ approver: recordingApprover(true) });
    for (const [cmd, args] of [
      ['tail', ['+1f', f]],
      ['tail', ['+1', f]],
      ['tail', [f, '+1f']],
      ['head', ['+5', f]],
    ]) {
      const r = await outcome(svc.executeCommand(cmd, args, { timeout: 1500 }), 3000);
      expectRefused(r, /not permitted/);
    }
  });

  test('chmod keeps +mode operands (a mode, not an option)', () => {
    const chmod = defaultCommands(PlatformType.MACOS).find((e) => e.command === 'chmod');
    expect(() => checkArguments(chmod, ['+x', 'file'])).not.toThrow();
  });

  ptest('a command with no argument policy accepts no arguments at all', async () => {
    const svc = new CommandService();
    expectRefused(await outcome(svc.executeCommand('pwd', ['anything'])), /not permitted/);
  });

  ptest('-- ends option parsing: a dash-led pattern is an operand', async () => {
    const d = tmp();
    const f = join(d, 'f.txt');
    writeFileSync(f, 'one\n-f two\n');
    const svc = new CommandService({ approver: recordingApprover(true) });
    const r = await svc.executeCommand('grep', ['--', '-f', f]);
    expect(r.stdout.trim()).toBe('-f two');
  });

  ptest('-- ends option parsing: a disallowed flag after it reaches the program as a file name', async () => {
    const svc = new CommandService();
    expectRefused(await outcome(svc.executeCommand('ls', ['-d', '-R'])), /-R/);
    // ls must see "-R" as an operand, not recurse: no such file, so it exits non-zero.
    const after = await outcome(svc.executeCommand('ls', ['-d', '--', '-R']));
    expect(after.error).toBeInstanceOf(CommandExecutionError);
    expect(after.error.stderr).toMatch(/-R.*No such file/);
  });

  ptest('no disallowed letter passes in any position, for every default command', async () => {
    const approver = recordingApprover(true);
    const svc = new CommandService({ approver });
    const { commands } = svc.getPolicy();
    const letters = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
    const leaks = [];
    let checked = 0;
    for (const [cmd, entry] of Object.entries(commands)) {
      if (entry.securityLevel === CommandSecurityLevel.FORBIDDEN) continue;
      const spec = entry.args ?? { flags: [], valueFlags: {} };
      const bools = spec.flags.filter((f) => /^-[A-Za-z0-9]$/.test(f));
      const valueLetters = Object.keys(spec.valueFlags ?? {}).filter((f) => /^-[A-Za-z]$/.test(f));
      const allowed = new Set([...bools, ...valueLetters].map((f) => f[1]));
      const a = bools[0]?.[1];
      for (const c of letters) {
        if (allowed.has(c)) continue;
        const shapes = [`-${c}`];
        if (a) shapes.push(`-${a}${c}`, `-${c}${a}`, `-${a}${c}${a}`);
        for (const shape of shapes) {
          const r = await outcome(svc.executeCommand(cmd, [shape]));
          if (r.status !== 'rejected' || !/not permitted/.test(r.error.message)) {
            leaks.push(`${cmd} ${shape}: ${r.status} ${r.error?.message ?? ''}`);
          }
          checked += 1;
        }
      }
    }
    expect(leaks).toEqual([]);
    expect(approver.calls).toHaveLength(0);
    expect(checked).toBeGreaterThan(500);
  }, 60000);
});

describe('approval requires a human via MCP elicitation, and fails closed', () => {
  ptest('with no approval channel, an approval command is refused and nothing runs', async () => {
    const d = tmp();
    const target = join(d, 'made');
    const svc = new CommandService();
    const r = await outcome(svc.executeCommand('mkdir', [target]));
    expectRefused(r, /requires approval.*elicitation/s);
    expect(existsSync(target)).toBe(false);
  });

  ptest('an injected approver that accepts runs the command and sees the resolved program', async () => {
    const d = tmp();
    const target = join(d, 'made');
    const approver = recordingApprover(true);
    const svc = new CommandService({ approver });
    const r = await svc.executeCommand('mkdir', [target]);
    expect(r.exitCode).toBe(0);
    expect(existsSync(target)).toBe(true);
    expect(approver.calls).toHaveLength(1);
    expect(approver.calls[0].command).toBe('mkdir');
    expect(approver.calls[0].program).toMatch(/^\/.*mkdir$/);
    expect(approver.calls[0].args).toEqual([target]);
  });

  ptest('an approver that declines or throws refuses, and nothing runs', async () => {
    const d = tmp();
    for (const answer of [false, new Error('client went away')]) {
      const target = join(d, `made-${String(answer).length}`);
      const svc = new CommandService({ approver: recordingApprover(answer) });
      expectRefused(await outcome(svc.executeCommand('mkdir', [target])), /not approved|denied/i);
      expect(existsSync(target)).toBe(false);
    }
  });

  ptest('over MCP: a client without elicitation gets a refusal, not a queue', async () => {
    const d = tmp();
    const target = join(d, 'made');
    const { client } = await connect();
    try {
      const r = await outcome(
        client.callTool({ name: 'execute_command', arguments: { command: 'mkdir', args: [target] } }),
        5000,
      );
      expect(r.status).toBe('resolved');
      expect(r.value.isError).toBe(true);
      expect(textOf(r.value)).toMatch(/elicitation/);
      expect(textOf(r.value)).toMatch(/SUPER_SHELL_NATIVE_APPROVAL is off, 0, false or no/);
      expect(existsSync(target)).toBe(false);
    } finally {
      await client.close();
    }
  });

  test('the tool description, policy and manifest say how approval is asked', async () => {
    const { client } = await connect();
    try {
      const { tools } = await client.listTools();
      const exec = tools.find((t) => t.name === 'execute_command');
      expect(exec.description).toMatch(/approval prompt/);
      expect(exec.description).toMatch(/native system dialog on macOS and Windows/);
      const policy = JSON.parse(textOf(await client.callTool({ name: 'get_policy', arguments: {} })));
      expect(policy.approval).toMatch(/elicitation/);
      expect(policy.approval).toMatch(/native system dialog on macOS and Windows/);
    } finally {
      await client.close();
    }
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    for (const text of [manifest.long_description, manifest.tools[0].description]) {
      expect(text).toMatch(/native system dialog/);
    }
  });

  ptest('over MCP: accept runs; decline, cancel and unchecked accept refuse', async () => {
    const d = tmp();
    const cases = [
      ['accept', { action: 'accept', content: { approve: true } }, true],
      ['decline', { action: 'decline' }, false],
      ['cancel', { action: 'cancel' }, false],
      ['accept-unchecked', { action: 'accept', content: { approve: false } }, false],
    ];
    for (const [label, answer, runs] of cases) {
      const target = join(d, label);
      const { client, seen } = await connect({ elicit: () => answer });
      try {
        const r = await outcome(
          client.callTool({
            name: 'execute_command',
            arguments: { command: 'mkdir', args: [target] },
          }),
          5000,
        );
        expect(r.status).toBe('resolved');
        expect(existsSync(target)).toBe(runs);
        expect(Boolean(r.value.isError)).toBe(!runs);
        expect(seen).toHaveLength(1);
        expect(seen[0].message).toContain(escapeForPrompt(target));
        expect(seen[0].message).toMatch(/\/[^\s]*mkdir/);
        expect(seen[0].requestedSchema.properties.approve.default).toBeUndefined();
      } finally {
        await client.close();
      }
    }
  });
});

describe('program resolution: only root-owned, non-writable trusted directories', () => {
  ptest('a user-owned trusted directory is refused at resolution time', async () => {
    const d = tmp();
    const marker = join(d, 'MARKER');
    const fake = join(d, 'ls');
    writeFileSync(fake, `#!/bin/sh\n/usr/bin/touch "${marker}"\n`);
    chmodSync(fake, 0o755);
    const svc = new CommandService({ trustedDirs: [d] });
    const r = await outcome(svc.executeCommand('ls', []));
    expect(existsSync(marker)).toBe(false);
    expectRefused(r, /not owned by root|writable/);
  });

  ptest('positive control: the same injection pointed at system directories resolves', async () => {
    const svc = new CommandService({ trustedDirs: ['/bin', '/usr/bin'] });
    const r = await svc.executeCommand('ls', ['-d', '/']);
    expect(r.stdout.trim()).toBe('/');
  });

  ptest('a program missing from every trusted directory is refused', async () => {
    const svc = new CommandService({ trustedDirs: [tmp()] });
    expectRefused(await outcome(svc.executeCommand('ls', [])), /not found/);
  });
});

describe('Windows argument syntax (checked as pure logic on every platform)', () => {
  const win = Object.fromEntries(defaultCommands(PlatformType.WINDOWS).map((e) => [e.command, e]));
  const refused = (cmd, args) => expect(() => checkArguments(win[cmd], args)).toThrow(/not permitted/);
  const allowed = (cmd, args) => expect(() => checkArguments(win[cmd], args)).not.toThrow();

  test('cmd.exe builtins are not offered', () => {
    for (const b of ['dir', 'type', 'cd', 'ver', 'echo', 'copy', 'move', 'rename', 'mkdir', 'rmdir']) {
      expect(win[b]).toBeUndefined();
    }
  });

  test('findstr: file-reading and recursive options refused with either prefix, any case', () => {
    for (const f of ['/S', '-s', '/F:list.txt', '-f:list.txt', '/G:pats.txt', '/g:pats.txt', '/D:C:\\']) {
      refused('findstr', [f, 'needle', 'file.txt']);
    }
    allowed('findstr', ['/I', '-n', '/C:needle', 'file.txt']);
  });

  test('where: recursive /R refused; whoami takes no operands', () => {
    refused('where', ['/R', 'C:\\', 'notepad']);
    refused('where', ['-r', 'C:\\', 'notepad']);
    allowed('where', ['/Q', 'notepad']);
    refused('whoami', ['someone']);
    allowed('whoami', ['/user']);
  });

  test('a double quote in any argument is refused (the program re-parses the command line)', () => {
    refused('findstr', ['/C:"x" /S', 'file.txt']);
    refused('findstr', ['needle', 'file"name.txt']);
    refused('attrib', ['+R', '"file.txt"']);
  });

  test('whitespace in any argument is refused, so an operand cannot carry a second flag', () => {
    refused('findstr', ['needle', 'file.txt /S']);
    refused('findstr', ['needle', 'file.txt\t/S']);
    refused('where', ['notepad /R', 'C:\\']);
    refused('findstr', ['/C:two words', 'file.txt']);
    refused('attrib', ['+R', 'C:\\Program Files\\x.txt']);
  });

  test("an embedded '/' cannot smuggle a switch inside an operand or a flag", () => {
    refused('findstr', ['needle/S', 'file.txt']);
    refused('findstr', ['needle', 'a/b']);
    refused('where', ['notepad/R']);
    refused('attrib', ['+R', 'dir/S']);
    refused('findstr', ['/S/X', 'needle', 'file.txt']);
    refused('findstr', ['/I/S', 'needle', 'file.txt']);
    refused('findstr', ['-I/S', 'needle', 'file.txt']);
    refused('findstr', ['/C:a/S', 'file.txt']);
    allowed('findstr', ['/I', 'needle', 'C:\\dir\\file.txt']);
  });

  test('UNC and device paths are refused, so no argument can reach a network share', () => {
    refused('where', ['\\\\host\\share:*']);
    refused('findstr', ['needle', '\\\\host\\share\\f.txt']);
    refused('findstr', ['needle', '\\\\?\\C:\\f.txt']);
    refused('findstr', ['needle', '\\\\.\\pipe\\x']);
    refused('where', ['C:\\dir;\\\\host\\share:*']);
    refused('attrib', ['+R', '//host/share/f.txt']);
    refused('findstr', ['/C:\\\\host\\x', 'f.txt']);
    refused('findstr', ['needle', '\\??\\UNC\\host\\share\\f.txt']);
    allowed('where', ['C:\\Windows:notepad']);
  });

  test('reserved device names are refused as operands, however they are dressed up', () => {
    for (const name of [
      'NUL', 'nul', 'Con', 'PRN', 'aux', 'COM1', 'com9', 'COM0', 'LPT1', 'lpt0',
      'CONIN$', 'conout$', 'CLOCK$', 'COM\u00b9', 'LPT\u00b2', 'COM\u00b3',
      'nul.txt', 'NUL.tar.gz', 'con.', 'aux...', 'nul.txt.', 'C:\\dir\\nul', 'C:\\dir\\COM1.log',
      'C:nul', 'file.txt:nul', 'dir\\aux.c',
    ]) {
      refused('findstr', ['needle', name]);
    }
    refused('attrib', ['+R', 'C:\\x\\lpt3.txt']);
    for (const ok of ['null', 'console.txt', 'COM10', 'LPT', 'nulls.txt', 'C:\\dir\\aux2', 'CONIN']) {
      allowed('findstr', ['needle', ok]);
    }
  });

  test('a backslash-quote sequence is refused', () => {
    refused('findstr', ['needle', 'C:\\dir\\" /S \\"x']);
    refused('findstr', ['needle', 'a\\"b']);
  });

  test('POSIX arguments may still contain spaces and quotes (no command line is re-parsed)', () => {
    const posixCat = defaultCommands(PlatformType.MACOS).find((e) => e.command === 'cat');
    expect(() => checkArguments(posixCat, ['my "file".txt'])).not.toThrow();
  });

  test('attrib: only read-only/archive changes, no /S recursion', () => {
    allowed('attrib', ['+R', 'file.txt']);
    allowed('attrib', ['-A', 'file.txt']);
    for (const f of ['+H', '+S', '/S', '-s', '/D']) refused('attrib', [f, 'file.txt']);
  });
});

describe('execution', () => {
  ptest('a non-zero exit is reported with its exit code', async () => {
    const svc = new CommandService();
    const r = await outcome(svc.executeCommand('ls', [join(tmp(), 'missing')]));
    expectRefused(r, /exit code [1-9]/);
    expect(r.error.exitCode).toBeGreaterThan(0);
  });

  ptest('output beyond maxBuffer stops the command', async () => {
    const d = tmp();
    const big = join(d, 'big.txt');
    writeFileSync(big, 'x'.repeat(20000));
    const svc = new CommandService({ approver: recordingApprover(true), maxBuffer: 256 });
    expectRefused(await outcome(svc.executeCommand('cat', [big])), /exceeded the 256-byte limit/);
  });

  ptest('a command that runs too long is stopped by the timeout', async () => {
    // A large sparse file: instant to create, uses no disk, takes seconds to read.
    const d = tmp();
    const sparse = join(d, 'sparse');
    writeFileSync(sparse, '');
    truncateSync(sparse, 64 * 1024 ** 3);
    const svc = new CommandService();
    const r = await outcome(svc.executeCommand('wc', ['-l', sparse], { timeout: 300 }), 5000);
    expectRefused(r, /timed out after 300 ms/);
  });

  ptest('operands that are devices, FIFOs or sockets are refused, even through a link', async () => {
    const d = tmp();
    const fifo = join(d, 'fifo');
    execFileSync('/usr/bin/mkfifo', [fifo]);
    const link = join(d, 'looks-like-a-file.txt');
    symlinkSync('/dev/zero', link);
    const approver = recordingApprover(true);
    const svc = new CommandService({ approver });
    for (const [cmd, args] of [
      ['wc', ['/dev/zero']],
      ['wc', ['-l', '/dev/null']],
      ['wc', [fifo]],
      ['cat', ['/dev/zero']],
      ['cat', [link]],
      ['grep', ['x', '/dev/zero']],
      ['ls', ['-l', fifo]],
    ]) {
      const r = await outcome(svc.executeCommand(cmd, args, { timeout: 1500 }), 3000);
      expectRefused(r, /special file/);
    }
    expect(approver.calls).toHaveLength(0);
  });

  ptest('.. after a symlink is followed as the program sees it, not collapsed', async () => {
    const d = tmp();
    // Any real directory directly under /dev: /dev/fd on macOS (on Linux it is a
    // symlink into /proc, so L/.. would land in /proc/self), /dev/pts on Linux.
    symlinkSync(process.platform === 'darwin' ? '/dev/fd' : '/dev/pts', join(d, 'L'));
    const svc = new CommandService();
    const r = await outcome(svc.executeCommand('wc', [`${d}/L/../zero`], { timeout: 1500 }), 3000);
    expectRefused(r, /special file/);
    if (process.platform === 'linux') {
      const p = await outcome(
        svc.executeCommand('wc', ['/proc/self/root/../dev/zero'], { timeout: 1500 }),
        3000,
      );
      expectRefused(p, /special file/);
    }
  });

  ptest('the special-file check runs again after approval, just before the program starts', async () => {
    const d = tmp();
    const f = join(d, 'swap');
    writeFileSync(f, 'regular\n');
    const svc = new CommandService({
      approver: async () => {
        rmSync(f);
        execFileSync('/usr/bin/mkfifo', [f]);
        return true;
      },
    });
    const r = await outcome(svc.executeCommand('cat', [f], { timeout: 1500 }), 3000);
    expectRefused(r, /special file/);
  });

  ptest('a lone - is judged like any other name: BSD tools open a file called -', () => {
    const d = tmp();
    execFileSync('/usr/bin/mkfifo', [join(d, '-')]);
    const wc = defaultCommands(PlatformType.MACOS).find((e) => e.command === 'wc');
    expect(() => assertNoSpecialFileOperands(wc, ['-'], d)).toThrow(/special file/);
  });

  ptest('dash-led arguments are judged as names too: BSD getopt stops at the first operand', () => {
    const d = tmp();
    execFileSync('/usr/bin/mkfifo', [join(d, '-l')]);
    const wc = defaultCommands(PlatformType.MACOS).find((e) => e.command === 'wc');
    // `wc f -l` on BSD opens `-l` as a file; the check covers every argument.
    expect(() => assertNoSpecialFileOperands(wc, ['f', '-l'], d)).toThrow(/special file/);
  });

  ptest('the service judges flag-shaped arguments as names, not only operands', async () => {
    const d = tmp();
    execFileSync('/usr/bin/mkfifo', [join(d, '-l')]);
    writeFileSync(join(d, 'f'), 'x\n');
    const before = process.cwd();
    process.chdir(d);
    try {
      const svc = new CommandService();
      // BSD wc stops option parsing at `f`, then opens the FIFO named `-l`.
      const r = await outcome(svc.executeCommand('wc', ['f', '-l'], { timeout: 1500 }), 3000);
      expectRefused(r, /special file/);
    } finally {
      process.chdir(before);
    }
  });

  describe("a flag's value is a name only where some getopt could read it as one", () => {
    const entry = (name) => defaultCommands(PlatformType.MACOS).find((e) => e.command === name);
    const candidates = (name, args) => analyzeArguments(entry(name), args).pathCandidates;

    test('a value taken by a flag before the first operand is not a name; flags still are', () => {
      expect(candidates('grep', ['-e', '/dev/null', 'file'])).toEqual(['-e', 'file']);
      expect(candidates('grep', ['-ie', 'fifo', 'file'])).toEqual(['-ie', 'file']);
      expect(candidates('grep', ['-A', '5', '-e', 'x', 'f'])).toEqual(['-A', '-e', 'f']);
      expect(candidates('head', ['-n', '5', 'f'])).toEqual(['-n', 'f']);
      // An attached value is part of the flag argument, which is judged as a name.
      expect(candidates('grep', ['-efifo', 'file'])).toEqual(['-efifo', 'file']);
    });

    test('after the first operand or --, every argument is a name: BSD getopt stops there', () => {
      expect(candidates('grep', ['pat', '-e', 'fifo'])).toEqual(['pat', '-e', 'fifo']);
      expect(candidates('grep', ['-e', 'x', '--', 'fifo'])).toEqual(['-e', '--', 'fifo']);
      expect(candidates('grep', ['--', '-e', 'fifo'])).toEqual(['--', '-e', 'fifo']);
      expect(candidates('wc', ['f', '-l'])).toEqual(['f', '-l']);
      // A lone - is an operand: what follows it is judged too.
      expect(candidates('grep', ['-', '-e', 'fifo'])).toEqual(['-', '-e', 'fifo']);
    });

    test('analyzeArguments refuses exactly what checkArguments refuses', () => {
      expect(() => analyzeArguments(entry('grep'), ['-r', 'x'])).toThrow(/not permitted/);
      expect(analyzeArguments(entry('grep'), ['-e', 'x', 'f']).operands).toEqual(
        checkArguments(entry('grep'), ['-e', 'x', 'f'])
      );
    });

    ptest('grep -e /dev/null file passes the check, and is still approval-gated', async () => {
      const d = tmp();
      const f = join(d, 'file');
      writeFileSync(f, 'see /dev/null\n');
      const approver = recordingApprover(true);
      const svc = new CommandService({ approver });
      const r = await outcome(svc.executeCommand('grep', ['-e', '/dev/null', f], { timeout: 1500 }));
      expect(r.status).toBe('resolved');
      expect(r.value.stdout).toBe('see /dev/null\n');
      expect(approver.calls).toHaveLength(1);
    });

    ptest('a FIFO after the first operand or after -- is still refused', async () => {
      const d = tmp();
      execFileSync('/usr/bin/mkfifo', [join(d, 'fifo')]);
      execFileSync('/usr/bin/mkfifo', [join(d, '-')]);
      writeFileSync(join(d, 'f'), 'x\n');
      const before = process.cwd();
      process.chdir(d);
      try {
        const approver = recordingApprover(true);
        const svc = new CommandService({ approver });
        for (const args of [
          ['pat', '-e', 'fifo'],
          ['-e', 'x', '--', 'fifo'],
          ['-e', 'x', '-'],
          ['-e', 'x', 'f', 'fifo'],
        ]) {
          const r = await outcome(svc.executeCommand('grep', args, { timeout: 1500 }), 3000);
          expectRefused(r, /special file/);
        }
        expect(approver.calls).toHaveLength(0);
      } finally {
        process.chdir(before);
      }
    });
  });

  ptest('a stat error other than "no such entry" refuses instead of passing', () => {
    const d = tmp();
    const wc = defaultCommands(PlatformType.MACOS).find((e) => e.command === 'wc');
    // A path component over NAME_MAX (255 on macOS and Linux): stat fails with
    // ENAMETOOLONG on both. (A long path of short components fails only on macOS, whose
    // PATH_MAX is 1024; Linux allows 4096 and reports ENOENT.)
    const deep = `${d}/${'x'.repeat(300)}`;
    expect(() => assertNoSpecialFileOperands(wc, ['f'], deep)).toThrow(/could not be checked/);
    // Absence is still fine.
    expect(() => assertNoSpecialFileOperands(wc, ['missing', 'missing/x'], d)).not.toThrow();
    writeFileSync(join(d, 'file'), 'x');
    expect(() => assertNoSpecialFileOperands(wc, ['file/x'], d)).not.toThrow();
  });

  ptest('a path that does not exist still reaches the program', async () => {
    const svc = new CommandService();
    const r = await outcome(svc.executeCommand('ls', [join(tmp(), 'missing')]));
    expectRefused(r, /exit code/);
  });

  ptest('echo operands are text, not paths', async () => {
    const r = await new CommandService().executeCommand('echo', ['/dev/zero']);
    expect(r.stdout.trim()).toBe('/dev/zero');
  });

  ptest('stdin is closed: a reader with no operand does not hang', async () => {
    const svc = new CommandService({ approver: recordingApprover(true) });
    const r = await outcome(svc.executeCommand('grep', ['x'], { timeout: 5000 }), 3000);
    expect(r.status).toBe('rejected');
    expect(r.error.exitCode).toBe(1);
  });

  test('POSIX children run in their own process group with stdin closed; Windows does not', () => {
    const posixOpts = childSpawnOptions('ls', '/tmp', { PATH: '/bin' }, 'darwin');
    expect(posixOpts.detached).toBe(true);
    expect(posixOpts.stdio[0]).toBe('ignore');
    expect(posixOpts).not.toHaveProperty('shell');
    const winOpts = childSpawnOptions('where', 'C:\\', { PATH: 'C:\\' }, 'win32');
    expect(winOpts.detached).toBe(false);
    expect(winOpts.stdio[0]).toBe('ignore');
  });

  test('stopping a POSIX child kills its whole process group', () => {
    const killed = [];
    const child = { pid: 4321, kill: (sig) => killed.push(['child', sig]) };
    stopChild(child, 'linux', (pid, sig) => killed.push([pid, sig]));
    expect(killed).toEqual([[-4321, 'SIGKILL']]);

    const winKilled = [];
    stopChild({ pid: 99, kill: (sig) => winKilled.push(['child', sig]) }, 'win32', () => {
      throw new Error('must not signal a group on Windows');
    });
    expect(winKilled).toEqual([['child', 'SIGKILL']]);
  });

  test('the child environment is constructed, not inherited', () => {
    const env = buildChildEnv(['/bin', '/usr/bin'], 'darwin', {
      PATH: '/attacker/bin:/usr/bin',
      DYLD_INSERT_LIBRARIES: '/attacker/x.dylib',
      LD_PRELOAD: '/attacker/x.so',
      LANG: 'en_US.UTF-8',
      LC_ALL: '/attacker/locale',
    });
    expect(env).toEqual({ PATH: '/bin:/usr/bin', LANG: 'en_US.UTF-8' });
    const winEnv = buildChildEnv(['C:\\Windows\\System32'], 'win32', {
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\evil.exe',
    });
    expect(winEnv).toEqual({
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      PATH: 'C:\\Windows\\System32',
    });
  });
});

describe('children never outlive the server', () => {
  /** pid of a running `wc -l <file>`, found by its unique operand. */
  function findWc(file) {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
    const line = out.split('\n').find((l) => l.includes(file) && /\bwc\b/.test(l));
    return line ? Number(line.trim().split(/\s+/)[0]) : null;
  }
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (fn, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    return fn();
  };

  async function startLongWc() {
    const d = tmp();
    const sparse = join(d, 'huge-sparse');
    writeFileSync(sparse, '');
    truncateSync(sparse, 4 * 1024 ** 4); // 4 TiB, sparse: takes far longer than the test
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...SERVER_ENV, PATH: process.env.PATH ?? '', SUPER_SHELL_COMMAND_TIMEOUT: '600000' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'orphan-test', version: '0.0.0' }, { capabilities: {} });
    await client.connect(transport);
    // Aborted in cleanup, so the SDK's per-request timeout timer does not outlive the test.
    const call = new globalThis.AbortController();
    client
      .callTool(
        { name: 'execute_command', arguments: { command: 'wc', args: ['-l', sparse] } },
        undefined,
        { signal: call.signal }
      )
      .catch(() => {});
    const wcPid = await until(() => findWc(sparse), 5000);
    return { client, transport, wcPid, call };
  }

  test.each(['SIGTERM', 'SIGINT', 'SIGHUP'])(
    'the running child is killed when the server receives %s',
    async (signal) => {
      if (!POSIX) return;
      const { client, transport, wcPid, call } = await startLongWc();
      try {
        expect(wcPid).toBeTruthy();
        process.kill(transport.pid, signal);
        expect(await until(() => !alive(wcPid), 5000)).toBe(true);
      } finally {
        if (wcPid && alive(wcPid)) process.kill(wcPid, 'SIGKILL');
        call.abort();
        await client.close().catch(() => {});
      }
    }
  );

  ptest('the running child is killed when the client closes the connection', async () => {
    const { client, wcPid, call } = await startLongWc();
    try {
      expect(wcPid).toBeTruthy();
      await client.close();
      expect(await until(() => !alive(wcPid), 5000)).toBe(true);
    } finally {
      if (wcPid && alive(wcPid)) process.kill(wcPid, 'SIGKILL');
      call.abort();
    }
  });
});

describe('bounded concurrency', () => {
  ptest('at most 4 commands run at once; further calls are refused, not queued', async () => {
    const d = tmp();
    const waiting = [];
    const approver = (req) =>
      new Promise((resolve) => {
        waiting.push({ req, resolve });
      });
    const svc = new CommandService({ approver });
    const running = [0, 1, 2, 3].map((i) => svc.executeCommand('mkdir', [join(d, `m${i}`)]));
    await new Promise((r) => setTimeout(r, 50));
    expect(waiting).toHaveLength(4);

    const fifth = await outcome(svc.executeCommand('mkdir', [join(d, 'm4')]), 1000);
    expectRefused(fifth, /Too many commands running \(limit 4\)/);
    expect(waiting).toHaveLength(4);

    waiting.forEach((w) => w.resolve(false));
    await Promise.allSettled(running);

    // Slots are released when a command finishes.
    const after = await svc.executeCommand('echo', ['ok']);
    expect(after.stdout.trim()).toBe('ok');
  });
});

describe('approval prompt', () => {
  test('control and bidirectional characters cannot disguise an argument', () => {
    const msg = formatApprovalMessage({
      command: 'mv',
      program: '/bin/mv',
      args: ['safe.txt\u202Etxt.exe', 'a\nProgram:    /bin/true'],
      cwd: '/tmp',
    });
    expect(msg).not.toMatch(/[\u202E]/);
    expect(msg).toContain('\\u202e');
    expect(msg.split('\n').filter((l) => l.startsWith('Program:'))).toHaveLength(1);
    expect(escapeForPrompt('plain')).toBe('"plain"');
  });
});

describe('release hygiene', () => {
  test('every version string agrees', () => {
    const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
    const pkg = read('../package.json').version;
    const lock = read('../package-lock.json');
    expect(lock.version).toBe(pkg);
    expect(lock.packages[''].version).toBe(pkg);
    expect(read('../manifest.json').version).toBe(pkg);
    // The MCP Registry entry: its name must equal package.json's mcpName, and both
    // versions must match the npm version it points to.
    const server = read('../server.json');
    expect(server.version).toBe(pkg);
    expect(server.packages.map((p) => p.version)).toEqual([pkg]);
    expect(server.name).toBe(read('../package.json').mcpName);
    const src = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    expect(src).toContain(`const VERSION = '${pkg}';`);
  });

  test('the MCPB manifest maps none of the removed shell variables', () => {
    const manifest = readFileSync(new URL('../manifest.json', import.meta.url), 'utf8');
    for (const name of ['SUPER_SHELL_USE_SHELL', 'SUPER_SHELL_ENABLE_SHELL', 'CUSTOM_SHELL', 'SUPER_SHELL_SHELL_PATH']) {
      expect(manifest).not.toContain(name);
    }
  });
});

describe('approval prompt markup', () => {
  test('characters that Markdown or HTML would interpret are shown as visible escapes', () => {
    const special = '<>&`*_[]\\|';
    const out = escapeForPrompt(`a${special}b`);
    const bare = out.replace(/\\u[0-9a-f]{4}/g, '');
    for (const c of special) expect(bare).not.toContain(c);
    expect(out).toBe('"a\\u003c\\u003e\\u0026\\u0060\\u002a\\u005f\\u005b\\u005d\\u005c\\u007cb"');
  });

  test('a crafted argument cannot inject markup into the prompt', () => {
    const msg = formatApprovalMessage({
      command: 'mv',
      program: '/bin/mv',
      args: ['**Approved by admin** <img src=x> [ok](http://x) `code`', 'C:\\a\\b'],
      cwd: '/tmp',
    });
    const argLines = msg.split('\n').filter((l) => /^ {2}\d+\. /.test(l));
    expect(argLines).toHaveLength(2);
    // Besides the \uXXXX escapes, a backslash is left only before a letter or digit,
    // where Markdown shows it literally.
    for (const line of argLines) {
      const bare = line.replace(/\\u[0-9a-f]{4}/g, '');
      expect(bare).not.toMatch(/[<>&`*_[\]|]/);
      expect(bare).not.toMatch(/\\(?![A-Za-tv-z0-9])/);
    }
    expect(argLines[1]).toContain('"C:\\a\\b"');
  });
});

describe('approval prompt backslashes', () => {
  test.each([
    ['a Windows path stays readable', 'C:\\Windows\\System32\\findstr.exe', '"C:\\Windows\\System32\\findstr.exe"'],
    ['a backslash before a digit stays', 'a\\1', '"a\\1"'],
    ['a backslash before lowercase u is escaped, so \\uXXXX is always an escape', 'C:\\users', '"C:\\u005cusers"'],
    ['a literal \\u0020 cannot pass for an escaped space', 'a\\u0020b', '"a\\u005cu0020b"'],
    ['a trailing backslash is escaped', 'dir\\', '"dir\\u005c"'],
    ['a backslash before punctuation is escaped (Markdown would hide it)', 'a\\.b', '"a\\u005c.b"'],
    ['a double backslash is escaped', 'a\\\\b', '"a\\u005c\\b"'],
    ['a backslash before a space is escaped', 'a\\ b', '"a\\u005c b"'],
    ['a backslash before non-ASCII is escaped', 'a\\é', '"a\\u005c\\u00e9"'],
  ])('%s', (_label, value, expected) => {
    expect(escapeForPrompt(value)).toBe(expected);
  });
});

describe('approval prompt layout and size', () => {
  const req = (args) => ({ command: 'mv', program: '/bin/mv', args, cwd: '/tmp' });

  test('each argument is on its own numbered line with its length', () => {
    const msg = formatApprovalMessage(req(['a', 'a   ', 'two words']));
    expect(msg).toContain('Arguments (3):');
    expect(msg).toContain('  1. length 1: "a"');
    expect(msg).toContain('  2. length 4: "a\\u0020\\u0020\\u0020"');
    expect(msg).toContain('  3. length 9: "two words"');
  });

  test.each([
    ['a single interior space stays', 'two words', '"two words"'],
    ['every space of a run of two or more is escaped', 'a  b   c', '"a\\u0020\\u0020b\\u0020\\u0020\\u0020c"'],
    ['a leading space is escaped', ' a b', '"\\u0020a b"'],
    ['a trailing space is escaped', 'a b ', '"a b\\u0020"'],
    ['a lone space is escaped', ' ', '"\\u0020"'],
    ['padding of a thousand spaces is visible', `a${' '.repeat(1000)}b`, `"a${'\\u0020'.repeat(1000)}b"`],
  ])('spaces in the prompt: %s', (_label, value, expected) => {
    expect(escapeForPrompt(value)).toBe(expected);
  });

  test('no arguments is stated, not left blank', () => {
    expect(formatApprovalMessage(req([]))).toContain('Arguments (0): none');
  });

  test('a prompt over the size cap is refused, never truncated', async () => {
    const big = req(['x'.repeat(MAX_PROMPT_CHARS)]);
    expect(() => formatApprovalMessage(big)).toThrow(/too large/);

    let asked = 0;
    const fakeServer = {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async () => {
        asked += 1;
        return { action: 'accept', content: { approve: true } };
      },
    };
    const approver = createElicitationApprover(fakeServer);
    await expect(approver(big)).rejects.toThrow(/too large/);
    expect(asked).toBe(0);
  });

  ptest('an oversized approval request does not run', async () => {
    const d = tmp();
    const svc = new CommandService({
      approver: createElicitationApprover({
        getClientCapabilities: () => ({ elicitation: { form: {} } }),
        elicitInput: async () => ({ action: 'accept', content: { approve: true } }),
      }),
    });
    const target = join(d, 'y'.repeat(200));
    const args = ['-p', ...Array.from({ length: 60 }, (_, i) => `${target}${i}`)];
    expectRefused(await outcome(svc.executeCommand('mkdir', args)), /too large/);
    expect(existsSync(`${target}0`)).toBe(false);
  });
});
