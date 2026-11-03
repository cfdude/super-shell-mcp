/**
 * Native OS approval dialog (macOS osascript, Windows PowerShell MessageBox).
 *
 * The default suite never shows a dialog: every test injects the helper runner, or runs
 * a harmless stand-in program (/bin/sleep) through the real runner. The one real dialog
 * test lives in tests/real/ and runs only via `npm run test:real-dialog`.
 */
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APPROVAL_TIMEOUT_MS, PromptTooLargeError, formatApprovalMessage } from '../build/approval.js';
import {
  DIALOG_WRAP_CHARS,
  DialogTooLargeError,
  HELPER_GRACE_MS,
  MAX_DIALOG_ARG_CHARS,
  MAC_DIALOG_SCRIPT,
  MAX_DIALOG_CHARS,
  MAX_DIALOG_LINES,
  PROMPT_VAR,
  WINDOWS_DIALOG_SCRIPT,
  WINDOWS_PROMPT_VAR,
  assertDialogFits,
  createNativeApprover,
  dialogVisualLines,
  isHelperApproval,
  macDialogInvocation,
  nativeApprovalDisabled,
  runHelper,
  windowsDialogInvocation,
} from '../build/native-approval.js';
import {
  CommandService,
  stopAllChildren,
  stopChild,
  track,
} from '../build/services/command-service.js';
import { windowsSystemRoot } from '../build/utils/platform-utils.js';

const AbortController = globalThis.AbortController;

const POSIX = process.platform !== 'win32';
const ptest = POSIX ? test : test.skip;

const request = { command: 'cat', program: '/bin/cat', args: ['notes.txt'], cwd: '/tmp' };
const MAC_YES = 'button returned:Approve, gave up:false';
const ok = (stdout) => ({ code: 0, signal: null, stdout, stderr: '', timedOut: false });

/** A runner that records each invocation and answers with `outcome`. */
function fakeRunner(outcome) {
  const calls = [];
  const run = async (invocation, killAfterMs) => {
    calls.push({ invocation, killAfterMs });
    return typeof outcome === 'function' ? outcome(invocation) : outcome;
  };
  run.calls = calls;
  return run;
}

const dirs = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('dialog size cap', () => {
  test('a full dialog fits; the character cap still applies on its own', () => {
    // 30 lines of 45 characters is the most the dialog holds, under 1500 characters.
    expect(() => assertDialogFits(Array(MAX_DIALOG_LINES).fill('x'.repeat(45)).join('\n'))).not.toThrow();
    expect(() => assertDialogFits('x'.repeat(MAX_DIALOG_CHARS + 1))).toThrow(/1501 characters/);
  });

  test('a message at the line cap fits; one line more is refused', () => {
    expect(() => assertDialogFits(Array(MAX_DIALOG_LINES).fill('a').join('\n'))).not.toThrow();
    expect(() => assertDialogFits(Array(MAX_DIALOG_LINES + 1).fill('a').join('\n'))).toThrow(
      /too large for the approval dialog/
    );
  });

  test('a line counts as the lines it wraps to at 45 characters', () => {
    expect(DIALOG_WRAP_CHARS).toBe(45);
    // 29 short lines plus one word of 46 characters: 31 visual lines.
    const wrapped = [...Array(29).fill('a'), 'b'.repeat(46)].join('\n');
    expect(wrapped.length).toBeLessThan(MAX_DIALOG_CHARS);
    expect(() => assertDialogFits(wrapped)).toThrow(/31 visual lines/);
    // 29 short lines plus one of exactly 45: 30 visual lines, which fits.
    expect(() => assertDialogFits([...Array(29).fill('a'), 'b'.repeat(45)].join('\n'))).not.toThrow();
    // An empty line still takes a line.
    expect(() => assertDialogFits(Array(MAX_DIALOG_LINES + 1).fill('').join('\n'))).toThrow(DialogTooLargeError);
  });

  test('word wrap is simulated: words that do not share a line each take their own', () => {
    expect(dialogVisualLines('aaa bbb ccc')).toBe(1);
    // Two 31-character words cannot share a 45-character line.
    const w = 'w'.repeat(31);
    expect(dialogVisualLines(`${w} ${w}`)).toBe(2);
    // A word longer than the width takes ceil(length / width) lines of its own.
    expect(dialogVisualLines(`a ${'x'.repeat(91)} b`)).toBe(5);
    expect(dialogVisualLines('')).toBe(1);
  });

  test('1500 characters of 31-character words is refused: it wraps to one word a line', () => {
    const line = Array(46).fill('w'.repeat(31)).join(' ');
    expect(line.length).toBeLessThanOrEqual(MAX_DIALOG_CHARS);
    // Counted as ceil(length / 60) this was 25 lines and fitted.
    expect(Math.ceil(line.length / 60)).toBeLessThanOrEqual(MAX_DIALOG_LINES);
    expect(dialogVisualLines(line)).toBe(46);
    expect(() => assertDialogFits(line)).toThrow(DialogTooLargeError);
  });

  test('arguments of 31-character words, each under the argument cap, are refused together', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
    const arg = Array(8).fill('w'.repeat(31)).join(' ');
    expect(arg.length).toBeLessThanOrEqual(MAX_DIALOG_ARG_CHARS);
    const req = { ...request, args: [arg, arg, arg, arg] };
    expect(formatApprovalMessage(req).length).toBeLessThan(MAX_DIALOG_CHARS);
    await expect(approve(req)).rejects.toThrow(DialogTooLargeError);
    expect(run.calls).toHaveLength(0);
  });

  test('a normal approval still fits', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
    const req = { command: 'cat', program: '/bin/cat', args: ['/Users/x/project/file.txt'], cwd: '/Users/x/project' };
    expect(() => assertDialogFits(formatApprovalMessage(req))).not.toThrow();
    await expect(approve(req)).resolves.toBe(true);
  });

  test('one argument over 300 escaped characters is refused in the dialog', async () => {
    expect(MAX_DIALOG_ARG_CHARS).toBe(300);
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
    await expect(approve({ ...request, args: ['a'.repeat(300)] })).resolves.toBe(true);
    await expect(approve({ ...request, args: ['a'.repeat(301)] })).rejects.toThrow(
      /argument 1 is 301 characters as shown.*limit 300/
    );
    // Measured as shown: 51 characters escaped six-fold are 306.
    await expect(approve({ ...request, args: ['ok', '<'.repeat(51)] })).rejects.toThrow(
      /argument 2 is 306 characters/
    );
    expect(run.calls).toHaveLength(1);
    expect(new DialogTooLargeError('x')).toBeInstanceOf(PromptTooLargeError);
  });

  test('a short prompt with one long padded argument no longer fits', () => {
    const msg = formatApprovalMessage({
      command: 'cp',
      program: '/bin/cp',
      args: [`/tmp/notes.txt${' '.repeat(170)}/etc/x`, '/tmp/y'],
      cwd: '/',
    });
    expect(msg.length).toBeLessThan(MAX_DIALOG_CHARS);
    expect(() => assertDialogFits(msg)).toThrow(DialogTooLargeError);
  });

  test('the cap refusal is a PromptTooLargeError, so the user is told why', () => {
    expect(new DialogTooLargeError('x')).toBeInstanceOf(PromptTooLargeError);
    expect(MAX_DIALOG_CHARS).toBe(1500);
    expect(MAX_DIALOG_LINES).toBe(30);
  });

  test('an oversized request never reaches the helper', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
    const many = { ...request, args: Array.from({ length: 25 }, (_, i) => `f${i}`) };
    await expect(approve(many)).rejects.toThrow(DialogTooLargeError);
    expect(run.calls).toHaveLength(0);
  });
});

describe('opt-out and platform support', () => {
  test.each(['off', '0', 'false', 'no', 'OFF', 'Off', ' off ', 'FALSE', 'No', '\tno\n'])(
    'SUPER_SHELL_NATIVE_APPROVAL=%j turns the dialog off',
    (value) => {
      expect(nativeApprovalDisabled({ SUPER_SHELL_NATIVE_APPROVAL: value })).toBe(true);
      expect(createNativeApprover({ platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: value } })).toBeNull();
    }
  );

  test.each([undefined, '', '   ', 'on', '1', 'true', 'yes', 'offf', 'o ff', 'disabled'])(
    'SUPER_SHELL_NATIVE_APPROVAL=%j leaves the dialog on',
    (value) => {
      expect(nativeApprovalDisabled({ SUPER_SHELL_NATIVE_APPROVAL: value })).toBe(false);
      expect(createNativeApprover({ platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: value } })).toEqual(
        expect.any(Function)
      );
    }
  );

  test('an unrecognized value warns once at startup and leaves the dialog on', () => {
    const lines = [];
    const approve = createNativeApprover({
      platform: 'darwin',
      env: { SUPER_SHELL_NATIVE_APPROVAL: 'disabled' },
      log: (m) => lines.push(m),
    });
    expect(approve).toEqual(expect.any(Function));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/warning.*SUPER_SHELL_NATIVE_APPROVAL.*"disabled".*off, 0, false or no/);
  });

  test('an unset, empty or recognized value logs no warning', () => {
    for (const value of [undefined, '', '  ', 'off', 'NO']) {
      const lines = [];
      createNativeApprover({ platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: value }, log: (m) => lines.push(m) });
      expect(lines).toEqual([]);
    }
  });

  test('a dialog exists on darwin and win32, never on linux or when opted out', () => {
    expect(createNativeApprover({ platform: 'darwin', env: {} })).toEqual(expect.any(Function));
    expect(createNativeApprover({ platform: 'win32', env: {} })).toEqual(expect.any(Function));
    expect(createNativeApprover({ platform: 'linux', env: {} })).toBeNull();
    expect(createNativeApprover({ platform: 'freebsd', env: {} })).toBeNull();
    const off = { SUPER_SHELL_NATIVE_APPROVAL: 'off' };
    expect(createNativeApprover({ platform: 'darwin', env: off })).toBeNull();
    expect(createNativeApprover({ platform: 'win32', env: off })).toBeNull();
  });
});

describe('macOS invocation: the prompt is data, never code', () => {
  const hostile = 'x" & (do shell script "touch /tmp/pwned") & "\nend run';

  test('fixed helper path, constant script, prompt only in an env var, never in argv', () => {
    const inv = macDialogInvocation(hostile, APPROVAL_TIMEOUT_MS, {});
    expect(inv.program).toBe('/usr/bin/osascript');
    expect(inv.args).toEqual(['-e', MAC_DIALOG_SCRIPT, '--', 'super-shell-mcp approval', '600']);
    expect(macDialogInvocation('other', 1000, {}).args[1]).toBe(MAC_DIALOG_SCRIPT);
    expect(MAC_DIALOG_SCRIPT).not.toContain('pwned');
    // Visible to `ps` as argv; the prompt must not be.
    expect(inv.args.join('\n')).not.toContain('pwned');
    expect(inv.env[PROMPT_VAR]).toBe(hostile);
  });

  test('the script shows a caution dialog whose default and cancel button are Deny', () => {
    expect(PROMPT_VAR).toBe('SUPER_SHELL_APPROVAL_PROMPT');
    expect(MAC_DIALOG_SCRIPT).toMatch(/^on run argv\n/);
    expect(MAC_DIALOG_SCRIPT).toContain('display dialog (system attribute "SUPER_SHELL_APPROVAL_PROMPT")');
    expect(MAC_DIALOG_SCRIPT).toContain('with title (item 1 of argv)');
    expect(MAC_DIALOG_SCRIPT).toContain('buttons {"Deny", "Approve"}');
    expect(MAC_DIALOG_SCRIPT).toContain('default button "Deny"');
    expect(MAC_DIALOG_SCRIPT).toContain('cancel button "Deny"');
    expect(MAC_DIALOG_SCRIPT).toContain('with icon caution');
    expect(MAC_DIALOG_SCRIPT).toContain('giving up after ((item 2 of argv) as integer)');
    expect(MAC_DIALOG_SCRIPT).toMatch(/\nend run$/);
  });

  test('giving-up seconds round the timeout up, never to zero', () => {
    expect(macDialogInvocation('m', 1000, {}).args[4]).toBe('1');
    expect(macDialogInvocation('m', 1500, {}).args[4]).toBe('2');
    expect(macDialogInvocation('m', 1, {}).args[4]).toBe('1');
  });

  test('the helper environment is constructed, not inherited', () => {
    const inv = macDialogInvocation('m', 1000, {
      PATH: '/attacker/bin',
      DYLD_INSERT_LIBRARIES: '/attacker/x.dylib',
      OSA_LIBRARY_PATH: '/attacker/osa',
      LANG: 'en_US.UTF-8',
    });
    expect(inv.env).toEqual({
      PATH: '/bin:/usr/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      [PROMPT_VAR]: 'm',
    });
  });

  const mtest = process.platform === 'darwin' ? test : test.skip;
  mtest('osascript reads the prompt back exactly through system attribute (no UI)', () => {
    // Same argv shape and env as the dialog, but the script only returns the attribute.
    const unit = 'q"uote\\back\\\\slash \\u0020\\u202e end\nline "two"\n';
    const message = unit.repeat(Math.ceil(9000 / unit.length));
    const inv = macDialogInvocation(message, 1000, { LANG: 'en_US.UTF-8' });
    const script = 'on run argv\nreturn system attribute "SUPER_SHELL_APPROVAL_PROMPT"\nend run';
    const out = execFileSync('/usr/bin/osascript', ['-e', script, ...inv.args.slice(2)], {
      env: inv.env,
      encoding: 'utf8',
    });
    expect(out.slice(0, -1)).toBe(message);
  });
});

describe('Windows invocation (pure logic; Windows itself is unverified)', () => {
  const hostile = "x'); Start-Process calc; ('";
  const decode = (b64) => Buffer.from(b64, 'base64').toString('utf16le');

  test('PowerShell from %SystemRoot%, constant encoded script, prompt only in its env var', () => {
    const inv = windowsDialogInvocation(hostile, { SystemRoot: 'D:\\Win', PSModulePath: 'X:\\evil' });
    expect(inv.program).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(inv.args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(decode(inv.args.at(-1))).toBe(WINDOWS_DIALOG_SCRIPT);
    expect(windowsDialogInvocation('other', {}).args.at(-1)).toBe(inv.args.at(-1));
    expect(inv.args.join(' ')).not.toContain('calc');
    expect(inv.env).toEqual({
      SystemRoot: 'D:\\Win',
      windir: 'D:\\Win',
      PATH: 'D:\\Win\\System32',
      [WINDOWS_PROMPT_VAR]: hostile,
    });
  });

  test('a missing or relative SystemRoot falls back to C:\\Windows', () => {
    expect(windowsDialogInvocation('m', { SystemRoot: 'Windows' }).program).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    );
    expect(windowsDialogInvocation('m', {}).env.SystemRoot).toBe('C:\\Windows');
  });

  test.each([
    ['C:\\Windows', 'C:\\Windows'],
    ['d:\\WINNT', 'd:\\WINNT'],
    ['C:\\My Windows', 'C:\\My Windows'],
  ])('a local drive SystemRoot %s is used', (value, expected) => {
    const warnings = [];
    expect(windowsSystemRoot({ SystemRoot: value }, (m) => warnings.push(m))).toBe(expected);
    expect(warnings).toEqual([]);
  });

  test.each([
    ['UNC share', '\\\\attacker\\share'],
    ['device path', '\\\\?\\C:\\Windows'],
    ['dot device path', '\\\\.\\C:\\Windows'],
    ['drive-relative', 'C:Windows'],
    ['drive root', 'C:\\'],
    ['nested, escaping upwards', 'C:\\Windows\\..\\Users\\x'],
    ['dot-dot component', 'C:\\..'],
    ['dot component', 'C:\\.'],
    ['forward slash', 'C:/Windows'],
    ['trailing separator', 'C:\\Windows\\'],
    ['stream or second colon', 'C:\\Windows:x'],
    ['wildcard', 'C:\\Win*'],
    ['control character', 'C:\\Win\ndows'],
    ['relative', 'Windows'],
    ['empty', ''],
  ])('a SystemRoot that is not a local drive path (%s) falls back to C:\\Windows with a warning', (_l, value) => {
    const warnings = [];
    expect(windowsSystemRoot({ SystemRoot: value }, (m) => warnings.push(m))).toBe('C:\\Windows');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/SystemRoot/);
  });

  test('an unset SystemRoot falls back with a warning; SYSTEMROOT is read too', () => {
    const warnings = [];
    expect(windowsSystemRoot({}, (m) => warnings.push(m))).toBe('C:\\Windows');
    expect(warnings).toHaveLength(1);
    expect(windowsSystemRoot({ SYSTEMROOT: 'E:\\Win' }, () => {})).toBe('E:\\Win');
  });

  test('a UNC SystemRoot never reaches the helper path or its environment', () => {
    const inv = windowsDialogInvocation('m', { SystemRoot: '\\\\attacker\\share' });
    expect(inv.program).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(inv.env.SystemRoot).toBe('C:\\Windows');
    expect(inv.env.windir).toBe('C:\\Windows');
  });

  test('the script reads the prompt from the env var and prints APPROVE only for Yes', () => {
    expect(WINDOWS_PROMPT_VAR).toBe('SUPER_SHELL_APPROVAL_PROMPT');
    expect(WINDOWS_DIALOG_SCRIPT).toContain('Add-Type -AssemblyName System.Windows.Forms');
    expect(WINDOWS_DIALOG_SCRIPT).toContain(
      "[System.Windows.Forms.MessageBox]::Show($env:SUPER_SHELL_APPROVAL_PROMPT, 'super-shell-mcp approval', " +
        '[System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Warning, ' +
        '[System.Windows.Forms.MessageBoxDefaultButton]::Button2)'
    );
    expect(WINDOWS_DIALOG_SCRIPT).toContain(
      "if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) { [Console]::Out.Write('APPROVE') }"
    );
    expect(WINDOWS_DIALOG_SCRIPT).toContain("else { [Console]::Out.Write('DENY') }");
  });
});

describe('helper result parsing: only the exact approval string approves', () => {
  const darwinCases = [
    ['exact approval', ok(MAC_YES), true],
    ['exact approval with trailing newline', ok(`${MAC_YES}\n`), true],
    ['gave up (timeout)', ok('button returned:, gave up:true'), false],
    ['Approve but gave up', ok('button returned:Approve, gave up:true'), false],
    ['Deny button', ok('button returned:Deny, gave up:false'), false],
    ['user cancelled (-128)', { code: 1, signal: null, stdout: '', stderr: 'execution error: User canceled. (-128)', timedOut: false }, false],
    ['headless (-1713)', { code: 1, signal: null, stdout: '', stderr: 'execution error: No user interaction allowed. (-1713)', timedOut: false }, false],
    ['stderr only, exit 0', { code: 0, signal: null, stdout: '', stderr: MAC_YES, timedOut: false }, false],
    ['approval text with a non-zero exit', { ...ok(MAC_YES), code: 1 }, false],
    ['approval text but killed by a signal', { ...ok(MAC_YES), code: null, signal: 'SIGKILL' }, false],
    ['approval text after the server timer fired', { ...ok(MAC_YES), timedOut: true }, false],
    ['approval text with a spawn error', { ...ok(MAC_YES), error: 'spawn EACCES' }, false],
    ['approval text after the call was cancelled', { ...ok(MAC_YES), aborted: true }, false],
    ['extra text after', ok(`${MAC_YES} extra`), false],
    ['extra text before', ok(`x ${MAC_YES}`), false],
    ['second line', ok(`${MAC_YES}\nbutton returned:Deny, gave up:false`), false],
    ['lower case', ok(MAC_YES.toLowerCase()), false],
    ['garbage', ok('%%%'), false],
    ['empty', ok(''), false],
  ];
  test.each(darwinCases)('darwin: %s', (_label, outcome, expected) => {
    expect(isHelperApproval('darwin', outcome)).toBe(expected);
  });

  const winCases = [
    ['APPROVE', ok('APPROVE'), true],
    ['APPROVE with CRLF', ok('APPROVE\r\n'), true],
    ['DENY', ok('DENY'), false],
    ['APPROVED', ok('APPROVED'), false],
    ['approve', ok('approve'), false],
    ['APPROVE with a non-zero exit', { ...ok('APPROVE'), code: 1 }, false],
    ['APPROVE after the server timer fired', { ...ok('APPROVE'), timedOut: true }, false],
    ['APPROVE after the call was cancelled', { ...ok('APPROVE'), aborted: true }, false],
    ['the macOS approval string', ok(MAC_YES), false],
  ];
  test.each(winCases)('win32: %s', (_label, outcome, expected) => {
    expect(isHelperApproval('win32', outcome)).toBe(expected);
  });

  test('no other platform can approve', () => {
    expect(isHelperApproval('linux', ok(MAC_YES))).toBe(false);
    expect(isHelperApproval('linux', ok('APPROVE'))).toBe(false);
  });
});

describe('native approver', () => {
  const verifyHelper = (inv) => inv.program;

  test('approves only on the exact approval outcome', async () => {
    const yes = fakeRunner(ok(MAC_YES));
    await expect(createNativeApprover({ platform: 'darwin', env: {}, run: yes, verifyHelper })(request)).resolves.toBe(true);
    const no = fakeRunner(ok('button returned:, gave up:true'));
    await expect(createNativeApprover({ platform: 'darwin', env: {}, run: no, verifyHelper })(request)).resolves.toBe(false);
    const winYes = fakeRunner(ok('APPROVE'));
    await expect(createNativeApprover({ platform: 'win32', env: {}, run: winYes, verifyHelper })(request)).resolves.toBe(true);
  });

  test('shows the formatted, escaped approval message, and kills after timeout plus grace', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper, timeoutMs: 4000 });
    await approve({ ...request, args: ['a\u202eb'] });
    const [{ invocation, killAfterMs }] = run.calls;
    expect(invocation.env[PROMPT_VAR]).toContain('Approve only if you intended this exact command.');
    expect(invocation.env[PROMPT_VAR]).toContain('"a\\u202eb"');
    expect(invocation.args[4]).toBe('4');
    expect(killAfterMs).toBe(4000 + HELPER_GRACE_MS);
  });

  test('defaults to the 10-minute approval timeout', async () => {
    const run = fakeRunner(ok(MAC_YES));
    await createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper })(request);
    expect(run.calls[0].invocation.args[4]).toBe(String(APPROVAL_TIMEOUT_MS / 1000));
  });

  test('a runner that throws denies; it never approves', async () => {
    const run = async () => {
      throw new Error('boom');
    };
    await expect(createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper })(request)).resolves.toBe(false);
  });

  test('a helper that fails its trust check refuses without running', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({
      platform: 'darwin',
      env: {},
      run,
      verifyHelper: () => {
        throw new Error('Refusing program /usr/bin/osascript: not owned by root');
      },
    });
    await expect(approve(request)).rejects.toThrow(/not owned by root/);
    expect(run.calls).toHaveLength(0);
  });

  test('the helper actually spawned is the verified path', async () => {
    const run = fakeRunner(ok(MAC_YES));
    await createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper: () => '/real/osascript' })(request);
    expect(run.calls[0].invocation.program).toBe('/real/osascript');
  });

  ptest('by default the macOS helper is checked as root-controlled', async () => {
    const run = fakeRunner(ok(MAC_YES));
    // The real /usr/bin/osascript on macOS; on Linux it is missing and refuses.
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run });
    if (process.platform === 'darwin') {
      await expect(approve(request)).resolves.toBe(true);
      expect(run.calls[0].invocation.program).toBe(realpathSync('/usr/bin/osascript'));
    } else {
      await expect(approve(request)).rejects.toThrow();
      expect(run.calls).toHaveLength(0);
    }
  });

  test('one dialog at a time: the second starts only after the first resolves', async () => {
    const pending = [];
    const run = (invocation) =>
      new Promise((resolve) => {
        pending.push({ invocation, resolve });
      });
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper });
    const first = approve({ ...request, args: ['first'] });
    const second = approve({ ...request, args: ['second'] });
    await new Promise((r) => setTimeout(r, 20));
    expect(pending).toHaveLength(1);
    expect(pending[0].invocation.env[PROMPT_VAR]).toContain('"first"');

    pending[0].resolve(ok(MAC_YES));
    await expect(first).resolves.toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(pending).toHaveLength(2);
    expect(pending[1].invocation.env[PROMPT_VAR]).toContain('"second"');
    pending[1].resolve(ok('button returned:, gave up:true'));
    await expect(second).resolves.toBe(false);
  });

  test('a refused request does not block the queue', async () => {
    let n = 0;
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({
      platform: 'darwin',
      env: {},
      run,
      verifyHelper: (inv) => {
        n += 1;
        if (n === 1) throw new Error('first helper check fails');
        return inv.program;
      },
    });
    const first = approve(request);
    const second = approve(request);
    await expect(first).rejects.toThrow(/first helper check fails/);
    await expect(second).resolves.toBe(true);
  });

  test('logs the outcome, and never logs approval for a denial', async () => {
    const lines = [];
    const run = fakeRunner({ code: 1, signal: null, stdout: '', stderr: 'User canceled. (-128)', timedOut: false });
    await createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper, log: (m) => lines.push(m) })(request);
    expect(lines.join('\n')).toMatch(/denied/);
    expect(lines.join('\n')).not.toMatch(/\bapproved\b/);
  });

  ptest('the special-file check still runs after a dialog approval', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'ssm-native-')));
    dirs.push(d);
    const f = join(d, 'swap');
    writeFileSync(f, 'regular\n');
    const run = async () => {
      rmSync(f);
      execFileSync('/usr/bin/mkfifo', [f]);
      return ok(MAC_YES);
    };
    const svc = new CommandService({
      approver: createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper }),
    });
    await expect(svc.executeCommand('cat', [f], { timeout: 1500 })).rejects.toThrow(/special file/);
  });
});

describe('native approver: cancellation', () => {
  const verifyHelper = (inv) => inv.program;
  const killed = { code: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: false, aborted: true };

  /** A runner whose helpers stay up until resolved by hand or aborted. */
  function heldRunner() {
    const pending = [];
    const run = (invocation, killAfterMs, options) =>
      new Promise((resolve) => {
        const entry = { invocation, options, resolve, aborted: false };
        options?.signal?.addEventListener('abort', () => {
          entry.aborted = true;
          resolve(killed);
        });
        pending.push(entry);
      });
    run.pending = pending;
    return run;
  }

  test('the runner gets the signal; an abort during the dialog kills it and denies', async () => {
    const run = heldRunner();
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper });
    const controller = new AbortController();
    const answer = approve(request, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 20));
    expect(run.pending).toHaveLength(1);
    expect(run.pending[0].options.signal).toBe(controller.signal);
    controller.abort();
    await expect(answer).resolves.toBe(false);
    expect(run.pending[0].aborted).toBe(true);
  });

  test('an Approve that arrives after the abort still denies', async () => {
    const pending = [];
    const run = () => new Promise((resolve) => pending.push(resolve));
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper });
    const controller = new AbortController();
    const answer = approve(request, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    pending[0](ok(MAC_YES));
    await expect(answer).resolves.toBe(false);
  });

  test('a queued dialog cancelled before its turn is never shown, and is answered at once', async () => {
    const run = heldRunner();
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper });
    const first = approve({ ...request, args: ['first'] });
    const controller = new AbortController();
    const second = approve({ ...request, args: ['second'] }, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 20));
    expect(run.pending).toHaveLength(1);

    controller.abort();
    // Denied while the first dialog is still up, not when it closes.
    await expect(second).resolves.toBe(false);
    expect(run.pending).toHaveLength(1);

    run.pending[0].resolve(ok(MAC_YES));
    await expect(first).resolves.toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(run.pending).toHaveLength(1);
  });

  test('the queue keeps working after a cancelled request', async () => {
    const run = heldRunner();
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper });
    const controller = new AbortController();
    const cancelled = approve(request, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    await expect(cancelled).resolves.toBe(false);
    const next = approve({ ...request, args: ['next'] });
    await new Promise((r) => setTimeout(r, 20));
    expect(run.pending).toHaveLength(2);
    expect(run.pending[1].invocation.env[PROMPT_VAR]).toContain('"next"');
    run.pending[1].resolve(ok(MAC_YES));
    await expect(next).resolves.toBe(true);
  });

  test('an already-cancelled request is denied without verifying or running the helper', async () => {
    const run = heldRunner();
    let verified = 0;
    const approve = createNativeApprover({
      platform: 'darwin',
      env: {},
      run,
      verifyHelper: (inv) => {
        verified += 1;
        return inv.program;
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(approve(request, { signal: controller.signal })).resolves.toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(run.pending).toHaveLength(0);
    expect(verified).toBe(0);
  });

  test('an oversized request is still refused with its reason, even when cancelled', async () => {
    const run = heldRunner();
    const approve = createNativeApprover({ platform: 'darwin', env: {}, run, verifyHelper });
    const controller = new AbortController();
    controller.abort();
    const many = { ...request, args: Array.from({ length: 25 }, (_, i) => `f${i}`) };
    await expect(approve(many, { signal: controller.signal })).rejects.toThrow(DialogTooLargeError);
  });
});

describe('helper process hygiene', () => {
  function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = undefined;
    child.killed = [];
    child.kill = (sig) => {
      child.killed.push(sig);
      setImmediate(() => child.emit('close', null, sig));
      return true;
    };
    return child;
  }

  const inv = (platform) => ({ program: '/usr/bin/osascript', args: ['-e', 'x'], env: { PATH: '/bin' }, platform });

  test('spawned without a shell, stdin closed, own process group on POSIX, window not hidden', async () => {
    for (const platform of ['darwin', 'win32']) {
      const seen = [];
      const child = fakeChild();
      const spawn = (program, args, options) => {
        seen.push({ program, args, options });
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from(MAC_YES));
          child.emit('close', 0, null);
        });
        return child;
      };
      const outcome = await runHelper(inv(platform), 5000, { spawn, track: () => {}, stop: () => {} });
      expect(outcome).toEqual({ code: 0, signal: null, stdout: MAC_YES, stderr: '', timedOut: false });
      const { options } = seen[0];
      expect(options).not.toHaveProperty('shell');
      expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
      expect(options.detached).toBe(platform !== 'win32');
      expect(options.windowsHide).toBe(false);
      expect(options.env).toEqual({ PATH: '/bin' });
      expect(seen[0].args).toEqual(['-e', 'x']);
    }
  });

  test('the helper is registered for shutdown before it can be asked anything', async () => {
    const child = fakeChild();
    const tracked = [];
    const spawn = () => {
      setImmediate(() => child.emit('close', 1, null));
      return child;
    };
    await runHelper(inv('darwin'), 5000, { spawn, track: (c) => tracked.push(c), stop: () => {} });
    expect(tracked).toEqual([child]);
  });

  test('the server-side timer stops the helper and the outcome is a timeout', async () => {
    const child = fakeChild();
    const stopped = [];
    const spawn = () => child;
    const outcome = await runHelper(inv('darwin'), 30, {
      spawn,
      track: () => {},
      stop: (c) => {
        stopped.push(c);
        c.kill('SIGKILL');
      },
    });
    expect(stopped).toEqual([child]);
    expect(outcome.timedOut).toBe(true);
    expect(isHelperApproval('darwin', outcome)).toBe(false);
  });

  test('a spawn that throws or emits error is an error outcome, not an approval', async () => {
    const thrown = await runHelper(inv('darwin'), 5000, {
      spawn: () => {
        throw new Error('spawn EACCES');
      },
      track: () => {},
      stop: () => {},
    });
    expect(thrown.error).toMatch(/EACCES/);
    expect(isHelperApproval('darwin', thrown)).toBe(false);

    const child = fakeChild();
    const emitted = await runHelper(inv('darwin'), 5000, {
      spawn: () => {
        setImmediate(() => child.emit('error', new Error('spawn ENOENT')));
        return child;
      },
      track: () => {},
      stop: () => {},
    });
    expect(emitted.error).toMatch(/ENOENT/);
  });

  test('output past the limit stops the helper and denies', async () => {
    const child = fakeChild();
    const spawn = () => {
      setImmediate(() => child.stdout.emit('data', Buffer.alloc(128 * 1024, 'a')));
      return child;
    };
    const outcome = await runHelper(inv('darwin'), 5000, { spawn, track: () => {}, stop: (c) => c.kill('SIGKILL') });
    expect(outcome.error).toMatch(/output/);
    expect(isHelperApproval('darwin', outcome)).toBe(false);
  });

  ptest('a real helper process is in the shared child set: stopAllChildren kills it', async () => {
    // /bin/sleep stands in for the dialog helper: same runner, same tracking, no UI.
    const started = Date.now();
    const pending = runHelper(
      { program: '/bin/sleep', args: ['30'], env: { PATH: '/bin' }, platform: process.platform },
      60000
    );
    await new Promise((r) => setTimeout(r, 100));
    stopAllChildren();
    const outcome = await pending;
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  ptest('a real helper process is killed by the server-side timer', async () => {
    const outcome = await runHelper(
      { program: '/bin/sleep', args: ['30'], env: { PATH: '/bin' }, platform: process.platform },
      200
    );
    expect(outcome.timedOut).toBe(true);
    expect(outcome.signal).toBe('SIGKILL');
  });

  test('an abort stops the helper; the outcome is aborted and never an approval', async () => {
    const child = fakeChild();
    const stopped = [];
    const controller = new AbortController();
    const spawn = () => {
      setImmediate(() => child.stdout.emit('data', Buffer.from(MAC_YES)));
      return child;
    };
    const pending = runHelper(
      inv('darwin'),
      60000,
      {
        spawn,
        track: () => {},
        stop: (c) => {
          stopped.push(c);
          c.kill('SIGKILL');
        },
      },
      controller.signal
    );
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const outcome = await pending;
    expect(stopped).toEqual([child]);
    expect(outcome.aborted).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(isHelperApproval('darwin', outcome)).toBe(false);
  });

  test('an already-aborted signal never spawns the helper', async () => {
    let spawned = 0;
    const controller = new AbortController();
    controller.abort();
    const outcome = await runHelper(
      inv('darwin'),
      60000,
      {
        spawn: () => {
          spawned += 1;
          return fakeChild();
        },
        track: () => {},
        stop: () => {},
      },
      controller.signal
    );
    expect(spawned).toBe(0);
    expect(outcome.aborted).toBe(true);
    expect(isHelperApproval('darwin', outcome)).toBe(false);
  });

  ptest('a real helper process is killed when the call is aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runHelper(
      { program: '/bin/sleep', args: ['30'], env: { PATH: '/bin' }, platform: process.platform },
      60000,
      undefined,
      controller.signal
    );
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    const outcome = await pending;
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

/**
 * The real dialog helper, osascript, run with a script that shows nothing (`delay 30`).
 * Each kill path the server uses must leave no process in the helper's process group.
 */
describe('osascript helper leaves nothing behind (no UI: delay script)', () => {
  const MAC = process.platform === 'darwin';
  const mtest = MAC ? test : test.skip;
  const groupMembers = (pgid) =>
    execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => Number(f[1]) === pgid)
      .map((f) => f.join(' '));

  async function runDelay(killAfterMs, signal, killWhileRunning) {
    let child;
    const deps = {
      spawn: (program, args, options) => {
        child = nodeSpawn(program, args, options);
        return child;
      },
      track,
      stop: (c) => stopChild(c),
    };
    const pending = runHelper(
      { program: '/usr/bin/osascript', args: ['-e', 'delay 30'], env: { PATH: '/usr/bin:/bin' }, platform: 'darwin' },
      killAfterMs,
      deps,
      signal
    );
    await new Promise((r) => setTimeout(r, 300));
    // The check itself must see the helper while it runs, or "nothing left" means nothing.
    const during = groupMembers(child.pid);
    expect(during.some((l) => l.includes('/usr/bin/osascript -e delay 30'))).toBe(true);
    killWhileRunning();
    const outcome = await pending;
    return { outcome, pgid: child.pid };
  }

  mtest('killed on abort: group empty afterwards', async () => {
    const controller = new AbortController();
    const { outcome, pgid } = await runDelay(60000, controller.signal, () => controller.abort());
    expect(outcome.aborted).toBe(true);
    expect(outcome.signal).toBe('SIGKILL');
    expect(groupMembers(pgid)).toEqual([]);
  });

  mtest('killed by the server timer: group empty afterwards', async () => {
    const { outcome, pgid } = await runDelay(600, undefined, () => {});
    expect(outcome.timedOut).toBe(true);
    expect(outcome.signal).toBe('SIGKILL');
    expect(groupMembers(pgid)).toEqual([]);
  });

  mtest('killed by server shutdown (stopAllChildren): group empty afterwards', async () => {
    const { outcome, pgid } = await runDelay(60000, undefined, () => stopAllChildren());
    expect(outcome.signal).toBe('SIGKILL');
    expect(groupMembers(pgid)).toEqual([]);
  });
});
