/**
 * Native OS approval dialog (macOS osascript, Windows PowerShell MessageBox).
 *
 * The default suite never shows a dialog: every test injects the helper runner, or runs
 * a harmless stand-in program (/bin/sleep) through the real runner. The one real dialog
 * test lives in tests/real/ and runs only via `npm run test:real-dialog`.
 */
import { execFileSync, spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APPROVAL_TIMEOUT_MS, PromptTooLargeError, formatApprovalMessage } from '../build/approval.js';
import {
  APPROVAL_BACKOFF,
  DIALOG_SETTLE_MS,
  DIALOG_WRAP_CHARS,
  DialogTooLargeError,
  HELPER_GRACE_MS,
  MAX_DIALOG_ARG_CHARS,
  MAC_DIALOG_SCRIPT,
  MAX_DIALOG_CHARS,
  MAX_DIALOG_LINES,
  PROMPT_VAR,
  TITLE_VAR,
  WINDOWS_DIALOG_SCRIPT,
  WINDOWS_PROMPT_VAR,
  assertDialogFits,
  createDialogLock,
  MAX_LOCK_HOLD_MS,
  createNativeApprover,
  defaultDialogLockDir,
  dialogTitle,
  dialogVisualLines,
  isHelperApproval,
  macDialogInvocation,
  nativeApprovalDisabled,
  runHelper,
  sanitizeClientName,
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

/** No settle delay and no cross-process lock: tests that are not about them stay fast. */
const quiet = { settleMs: 0, lock: null };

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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
    const arg = Array(8).fill('w'.repeat(31)).join(' ');
    expect(arg.length).toBeLessThanOrEqual(MAX_DIALOG_ARG_CHARS);
    const req = { ...request, args: [arg, arg, arg, arg] };
    expect(formatApprovalMessage(req).length).toBeLessThan(MAX_DIALOG_CHARS);
    await expect(approve(req)).rejects.toThrow(DialogTooLargeError);
    expect(run.calls).toHaveLength(0);
  });

  test('a normal approval still fits', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
    const req = { command: 'cat', program: '/bin/cat', args: ['/Users/x/project/file.txt'], cwd: '/Users/x/project' };
    expect(() => assertDialogFits(formatApprovalMessage(req))).not.toThrow();
    await expect(approve(req)).resolves.toBe(true);
  });

  test('one argument over 300 escaped characters is refused in the dialog', async () => {
    expect(MAX_DIALOG_ARG_CHARS).toBe(300);
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: (i) => i.program });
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
      expect(createNativeApprover({ ...quiet, platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: value } })).toBeNull();
    }
  );

  test.each([undefined, '', '   ', 'on', '1', 'true', 'yes', 'offf', 'o ff', 'disabled'])(
    'SUPER_SHELL_NATIVE_APPROVAL=%j leaves the dialog on',
    (value) => {
      expect(nativeApprovalDisabled({ SUPER_SHELL_NATIVE_APPROVAL: value })).toBe(false);
      expect(createNativeApprover({ ...quiet, platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: value } })).toEqual(
        expect.any(Function)
      );
    }
  );

  test('an unrecognized value warns once at startup and leaves the dialog on', () => {
    const lines = [];
    const approve = createNativeApprover({
      ...quiet,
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
      createNativeApprover({ ...quiet, platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: value }, log: (m) => lines.push(m) });
      expect(lines).toEqual([]);
    }
  });

  test('a dialog exists on darwin and win32, never on linux or when opted out', () => {
    expect(createNativeApprover({ ...quiet, platform: 'darwin', env: {} })).toEqual(expect.any(Function));
    expect(createNativeApprover({ ...quiet, platform: 'win32', env: {} })).toEqual(expect.any(Function));
    expect(createNativeApprover({ ...quiet, platform: 'linux', env: {} })).toBeNull();
    expect(createNativeApprover({ ...quiet, platform: 'freebsd', env: {} })).toBeNull();
    const off = { SUPER_SHELL_NATIVE_APPROVAL: 'off' };
    expect(createNativeApprover({ ...quiet, platform: 'darwin', env: off })).toBeNull();
    expect(createNativeApprover({ ...quiet, platform: 'win32', env: off })).toBeNull();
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
      [TITLE_VAR]: 'super-shell-mcp approval',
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
    // Windows strips trailing dots and spaces from a component, so these name `C:\` or
    // `C:\Windows` in disguise.
    ['dot-dot component with a trailing space', 'C:\\.. '],
    ['dot component with a trailing space', 'C:\\. '],
    ['dot-dot component with a trailing dot', 'C:\\...'],
    ['dot-dot then spaces and dots', 'C:\\.. . '],
    ['nested dot-dot with a trailing space', 'C:\\Windows\\.. '],
    ['component with a trailing dot', 'C:\\Windows.'],
    ['component with a trailing space', 'C:\\Windows '],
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

  test('the script reads the prompt and title from env vars and prints APPROVE only for Yes', () => {
    expect(WINDOWS_PROMPT_VAR).toBe('SUPER_SHELL_APPROVAL_PROMPT');
    expect(WINDOWS_DIALOG_SCRIPT).toContain('Add-Type -AssemblyName System.Windows.Forms');
    expect(WINDOWS_DIALOG_SCRIPT).toContain(
      '[System.Windows.Forms.MessageBox]::Show($env:SUPER_SHELL_APPROVAL_PROMPT, $env:SUPER_SHELL_APPROVAL_TITLE, ' +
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
    await expect(createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run: yes, verifyHelper })(request)).resolves.toBe(true);
    const no = fakeRunner(ok('button returned:, gave up:true'));
    await expect(createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run: no, verifyHelper })(request)).resolves.toBe(false);
    const winYes = fakeRunner(ok('APPROVE'));
    await expect(createNativeApprover({ ...quiet, platform: 'win32', env: {}, run: winYes, verifyHelper })(request)).resolves.toBe(true);
  });

  test('shows the formatted, escaped approval message, and kills after timeout plus grace', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper, timeoutMs: 4000 });
    await approve({ ...request, args: ['a\u202eb'] });
    const [{ invocation, killAfterMs }] = run.calls;
    expect(invocation.env[PROMPT_VAR]).toContain('Approve only if you intended this exact command.');
    expect(invocation.env[PROMPT_VAR]).toContain('"a\\u202eb"');
    expect(invocation.args[4]).toBe('4');
    expect(killAfterMs).toBe(4000 + HELPER_GRACE_MS);
  });

  test('defaults to the 10-minute approval timeout', async () => {
    const run = fakeRunner(ok(MAC_YES));
    await createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper })(request);
    expect(run.calls[0].invocation.args[4]).toBe(String(APPROVAL_TIMEOUT_MS / 1000));
  });

  test('a runner that throws denies; it never approves', async () => {
    const run = async () => {
      throw new Error('boom');
    };
    await expect(createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper })(request)).resolves.toBe(false);
  });

  test('a helper that fails its trust check refuses without running', async () => {
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({
      ...quiet,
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
    await createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: () => '/real/osascript' })(request);
    expect(run.calls[0].invocation.program).toBe('/real/osascript');
  });

  ptest('by default the macOS helper is checked as root-controlled', async () => {
    const run = fakeRunner(ok(MAC_YES));
    // The real /usr/bin/osascript on macOS; on Linux it is missing and refuses.
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run });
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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper });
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
      ...quiet,
      platform: 'darwin',
      env: {},
      run,
      verifyHelper: (inv) => {
        n += 1;
        if (n === 1) throw new Error('first helper check fails');
        return inv.program;
      },
    });
    const first = approve({ ...request, args: ['first'] });
    const second = approve({ ...request, args: ['second'] });
    await expect(first).rejects.toThrow(/first helper check fails/);
    await expect(second).resolves.toBe(true);
  });

  test('logs the outcome, and never logs approval for a denial', async () => {
    const lines = [];
    const run = fakeRunner({ code: 1, signal: null, stdout: '', stderr: 'User canceled. (-128)', timedOut: false });
    await createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper, log: (m) => lines.push(m) })(request);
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
      approver: createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper }),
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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper });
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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper });
    const controller = new AbortController();
    const answer = approve(request, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    pending[0](ok(MAC_YES));
    await expect(answer).resolves.toBe(false);
  });

  test('a queued dialog cancelled before its turn is never shown, and is answered at once', async () => {
    const run = heldRunner();
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper });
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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper });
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
      ...quiet,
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
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper });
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

  test('the helper pid is reported once it is spawned', async () => {
    const child = fakeChild();
    child.pid = 4321;
    const spawned = [];
    const spawn = () => {
      setImmediate(() => child.emit('close', 1, null));
      return child;
    };
    await runHelper(inv('darwin'), 5000, { spawn, track: () => {}, stop: () => {} }, undefined, (pid) =>
      spawned.push(pid)
    );
    expect(spawned).toEqual([4321]);
  });

  test('a helper whose pid cannot be recorded is stopped, and its outcome is never an approval', async () => {
    const child = fakeChild();
    child.pid = 4322;
    const stopped = [];
    const spawn = () => {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(MAC_YES));
        child.emit('close', 0, null);
      });
      return child;
    };
    const outcome = await runHelper(
      inv('darwin'),
      5000,
      { spawn, track: () => {}, stop: (c) => stopped.push(c) },
      undefined,
      () => {
        throw new Error('disk full');
      }
    );
    expect(stopped).toEqual([child]);
    expect(outcome.error).toMatch(/disk full/);
    expect(isHelperApproval('darwin', outcome)).toBe(false);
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

/** A fake clock, and a sleep that advances it at once unless the signal aborts first. */
function fakeTime(start = new Date(2026, 10, 2, 14, 0, 0).getTime()) {
  const time = { now: start, sleeps: [] };
  time.clock = () => time.now;
  time.sleep = async (ms, signal) => {
    time.sleeps.push(ms);
    if (signal?.aborted) return false;
    time.now += ms;
    return true;
  };
  return time;
}

/** A runner whose dialogs stay up until answered by hand (or aborted). */
function manualRunner() {
  const shown = [];
  const run = (invocation, _killAfterMs, options) =>
    new Promise((resolve) => {
      const entry = { invocation, resolve };
      options?.signal?.addEventListener('abort', () =>
        resolve({ code: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: false, aborted: true })
      );
      shown.push(entry);
    });
  run.shown = shown;
  return run;
}

const tick = () => new Promise((r) => setTimeout(r, 20));
const DENY = { code: 1, signal: null, stdout: '', stderr: 'execution error: User canceled. (-128)', timedOut: false };
const GAVE_UP = ok('button returned:, gave up:true');
const verify = (inv) => inv.program;

describe('approval fatigue: settle delay', () => {
  test('the default settle delay is 1500 ms', () => {
    expect(DIALOG_SETTLE_MS).toBe(1500);
  });

  test('the next dialog waits 1500 ms after the previous one closed; the first does not wait', async () => {
    const time = fakeTime();
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({
      platform: 'darwin', env: {}, run, verifyHelper: verify, lock: null, now: time.clock, sleep: time.sleep,
    });
    await approve({ ...request, args: ['one'] });
    expect(time.sleeps).toEqual([]);
    time.now += 400;
    await approve({ ...request, args: ['two'] });
    expect(time.sleeps).toEqual([1100]);
    expect(run.calls).toHaveLength(2);
    // Long after the last dialog closed, nothing waits.
    time.now += 60000;
    await approve({ ...request, args: ['three'] });
    expect(time.sleeps).toEqual([1100]);
  });

  test('a call cancelled during the settle delay is denied and never shown', async () => {
    const run = fakeRunner(ok(MAC_YES));
    let release;
    const sleep = (ms, signal) =>
      new Promise((resolve) => {
        release = () => resolve(true);
        signal?.addEventListener('abort', () => resolve(false));
      });
    const approve = createNativeApprover({
      platform: 'darwin', env: {}, run, verifyHelper: verify, lock: null, settleMs: 1500, sleep,
    });
    await approve({ ...request, args: ['one'] });
    const controller = new AbortController();
    const second = approve({ ...request, args: ['two'] }, { signal: controller.signal });
    await tick();
    expect(release).toEqual(expect.any(Function));
    controller.abort();
    await expect(second).resolves.toBe(false);
    await tick();
    expect(run.calls).toHaveLength(1);
  });
});

describe('approval fatigue: duplicate requests', () => {
  test('the same command, args and cwd while one is showing is refused at once, never shown', async () => {
    const run = manualRunner();
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: verify });
    const first = approve(request);
    await tick();
    await expect(approve({ ...request, args: [...request.args] })).rejects.toThrow(
      /already waiting for approval or on screen/
    );
    await tick();
    expect(run.shown).toHaveLength(1);
    run.shown[0].resolve(ok(MAC_YES));
    await expect(first).resolves.toBe(true);
    // Once answered, the same request may be asked again.
    const again = approve(request);
    await tick();
    expect(run.shown).toHaveLength(2);
    run.shown[1].resolve(DENY);
    await expect(again).resolves.toBe(false);
  });

  test('a duplicate of a queued request is refused too; a different one is queued', async () => {
    const run = manualRunner();
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: verify });
    const first = approve({ ...request, args: ['first'] });
    const queued = approve({ ...request, args: ['queued'] });
    await expect(approve({ ...request, args: ['queued'] })).rejects.toThrow(/already waiting/);
    const otherCwd = approve({ ...request, args: ['queued'], cwd: '/var' });
    run.shown[0].resolve(ok(MAC_YES));
    await first;
    await tick();
    run.shown[1].resolve(ok(MAC_YES));
    await expect(queued).resolves.toBe(true);
    await tick();
    run.shown[2].resolve(ok(MAC_YES));
    await expect(otherCwd).resolves.toBe(true);
  });

  test('arguments are compared exactly, not joined: ["a b"] and ["a", "b"] differ', async () => {
    const run = manualRunner();
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: verify });
    const one = approve({ ...request, args: ['a b'] });
    const two = approve({ ...request, args: ['a', 'b'] });
    await tick();
    run.shown[0].resolve(DENY);
    await one;
    await tick();
    expect(run.shown).toHaveLength(2);
    run.shown[1].resolve(DENY);
    await two;
  });

  test('a cancelled request no longer counts as a duplicate', async () => {
    const run = manualRunner();
    const approve = createNativeApprover({ ...quiet, platform: 'darwin', env: {}, run, verifyHelper: verify });
    const controller = new AbortController();
    const cancelled = approve(request, { signal: controller.signal });
    await tick();
    controller.abort();
    await expect(cancelled).resolves.toBe(false);
    const again = approve(request);
    await tick();
    expect(run.shown).toHaveLength(2);
    run.shown[1].resolve(ok(MAC_YES));
    await expect(again).resolves.toBe(true);
  });
});

describe('approval fatigue: back off after denials', () => {
  const hhmm = (ms) => {
    const d = new Date(Math.ceil(ms / 60000) * 60000);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const approverAt = (time, run, extra = {}) =>
    createNativeApprover({
      ...quiet, platform: 'darwin', env: {}, run, verifyHelper: verify, now: time.clock, sleep: time.sleep, ...extra,
    });

  test('the defaults: 3 denials within 5 minutes pause the dialog for 5 minutes', () => {
    expect(APPROVAL_BACKOFF).toEqual({ maxDenials: 3, windowMs: 5 * 60 * 1000, durationMs: 5 * 60 * 1000 });
  });

  test('after 3 denials or timeouts, the next request is refused without a dialog, until the pause ends', async () => {
    const time = fakeTime();
    const answers = [DENY, GAVE_UP, { ...ok(''), timedOut: true }];
    const run = fakeRunner(() => answers.shift() ?? ok(MAC_YES));
    const lines = [];
    const approve = approverAt(time, run, { log: (m) => lines.push(m) });
    for (const arg of ['a', 'b', 'c']) {
      await expect(approve({ ...request, args: [arg] })).resolves.toBe(false);
      time.now += 30000;
    }
    const until = time.now - 30000 + 5 * 60 * 1000;
    await expect(approve({ ...request, args: ['d'] })).rejects.toThrow(
      new RegExp(`too many denied approvals; try again after ${hhmm(until)}`)
    );
    expect(run.calls).toHaveLength(3);
    expect(lines.join('\n')).toMatch(/paused/);
    // Still paused a moment before the end, open again after it.
    time.now = until - 1;
    await expect(approve({ ...request, args: ['e'] })).rejects.toThrow(/too many denied approvals/);
    time.now = until;
    await expect(approve({ ...request, args: ['f'] })).resolves.toBe(true);
    expect(run.calls).toHaveLength(4);
  });

  test('the HH:MM is rounded up, so the pause has really ended by then', async () => {
    const time = fakeTime(new Date(2026, 10, 2, 9, 3, 20).getTime());
    const run = fakeRunner(DENY);
    const approve = approverAt(time, run);
    for (const arg of ['a', 'b', 'c']) await approve({ ...request, args: [arg] });
    // 09:03:20 + 5 minutes is 09:08:20: try again after 09:09.
    await expect(approve({ ...request, args: ['d'] })).rejects.toThrow(/try again after 09:09/);
  });

  test('denials spread over more than 5 minutes do not pause the dialog', async () => {
    const time = fakeTime();
    const run = fakeRunner(DENY);
    const approve = approverAt(time, run);
    for (const arg of ['a', 'b', 'c', 'd']) {
      await expect(approve({ ...request, args: [arg] })).resolves.toBe(false);
      time.now += 2.6 * 60 * 1000;
    }
    expect(run.calls).toHaveLength(4);
  });

  test('approvals, cancelled calls and helper failures do not count as denials', async () => {
    const time = fakeTime();
    const outcomes = [
      ok(MAC_YES),
      { ...DENY, aborted: true },
      { ...DENY, error: 'spawn EACCES' },
      ok(MAC_YES),
      DENY,
      DENY,
      ok(MAC_YES),
    ];
    const run = fakeRunner(() => outcomes.shift());
    const approve = approverAt(time, run);
    const results = [];
    for (let i = 0; i < 7; i++) results.push(await approve({ ...request, args: [`x${i}`] }));
    expect(results).toEqual([true, false, false, true, false, false, true]);
  });

  test('a request queued behind the third denial is refused when its turn comes, never shown', async () => {
    const time = fakeTime();
    const run = manualRunner();
    const approve = approverAt(time, run);
    const asks = ['a', 'b', 'c', 'd'].map((arg) =>
      approve({ ...request, args: [arg] }).then(
        (v) => v,
        (e) => e
      )
    );
    for (let i = 0; i < 3; i++) {
      await tick();
      run.shown[i].resolve(DENY);
    }
    const results = await Promise.all(asks);
    expect(results.slice(0, 3)).toEqual([false, false, false]);
    expect(results[3]).toBeInstanceOf(Error);
    expect(results[3].message).toMatch(/too many denied approvals/);
    expect(run.shown).toHaveLength(3);
  });

  test('the limits are injectable', async () => {
    const time = fakeTime();
    const run = fakeRunner(DENY);
    const approve = approverAt(time, run, { backoff: { maxDenials: 1, windowMs: 1000, durationMs: 2000 } });
    await approve({ ...request, args: ['a'] });
    await expect(approve({ ...request, args: ['b'] })).rejects.toThrow(/too many denied/);
    time.now += 2000;
    await expect(approve({ ...request, args: ['c'] })).resolves.toBe(false);
  });
});

describe('dialog title: client name and sequence number', () => {
  test.each([
    ['Claude Desktop', 'Claude Desktop'],
    ['  padded  ', 'padded'],
    ['quo"te\'s\\back', 'quotesback'],
    ['caf\u00e9 \u202eevil\u200b', 'caf evil'],
    ['line\nbreak\ttab', 'linebreaktab'],
    ['x'.repeat(100), 'x'.repeat(40)],
    ['', ''],
    [undefined, ''],
    [42, ''],
  ])('sanitizeClientName(%j) is %j', (name, expected) => {
    expect(sanitizeClientName(name)).toBe(expected);
  });

  test('the title carries the sequence number and the client, or says the client is unknown', () => {
    expect(dialogTitle(3, 'Claude Desktop')).toBe('super-shell-mcp approval #3 - Claude Desktop');
    expect(dialogTitle(1, undefined)).toBe('super-shell-mcp approval #1 - unknown client');
    expect(dialogTitle(1, '"\u202e"')).toBe('super-shell-mcp approval #1 - unknown client');
    expect(dialogTitle(7, 'a"b')).toMatch(/^[\x20-\x7e]+$/);
  });

  test('macOS: the title is argv item 1; the client name is read for each dialog; the number counts up', async () => {
    let name = undefined;
    const run = fakeRunner(ok(MAC_YES));
    const approve = createNativeApprover({
      ...quiet, platform: 'darwin', env: {}, run, verifyHelper: verify, clientName: () => name,
    });
    await approve({ ...request, args: ['one'] });
    name = 'Claude "Desktop"';
    await approve({ ...request, args: ['two'] });
    expect(run.calls.map((c) => c.invocation.args[3])).toEqual([
      'super-shell-mcp approval #1 - unknown client',
      'super-shell-mcp approval #2 - Claude Desktop',
    ]);
    expect(run.calls[1].invocation.args[1]).toBe(MAC_DIALOG_SCRIPT);
  });

  test('Windows: the title is in its own env var, read by the constant script', async () => {
    expect(TITLE_VAR).toBe('SUPER_SHELL_APPROVAL_TITLE');
    expect(WINDOWS_DIALOG_SCRIPT).toContain(`$env:${TITLE_VAR}`);
    expect(WINDOWS_DIALOG_SCRIPT).not.toContain("'super-shell-mcp approval'");
    const run = fakeRunner(ok('APPROVE'));
    const approve = createNativeApprover({
      ...quiet, platform: 'win32', env: {}, run, verifyHelper: verify, clientName: () => "x'); calc; ('",
    });
    await approve(request);
    const { invocation } = run.calls[0];
    expect(invocation.env[TITLE_VAR]).toBe('super-shell-mcp approval #1 - x); calc; (');
    expect(Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le')).toBe(WINDOWS_DIALOG_SCRIPT);
  });
});

describe('cross-process dialog lock', () => {
  const lockDir = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'ssm-lock-')));
    dirs.push(d);
    return join(d, 'locks');
  };
  const LOCK_FILE = 'dialog.lock';
  /** Lock content: the pid, this acquisition's token, then the helper pid if recorded. */
  const holds = (pid, helper) => new RegExp(`^${pid} t[0-9a-f]{32}${helper === undefined ? '' : ` ${helper}`}$`);
  const lockAt = (dir, extra = {}) => createDialogLock({ dir, pollMs: 5, ...extra });
  const deadPid = () => {
    const child = spawnSync(process.execPath, ['-e', '0']);
    return child.pid;
  };

  test('the default directory is per user, under the temp directory', () => {
    const dir = defaultDialogLockDir();
    expect(dir.startsWith(tmpdir())).toBe(true);
    if (POSIX) expect(dir).toBe(join(tmpdir(), `super-shell-mcp-${process.getuid()}`));
  });

  ptest('acquire creates a 0700 directory and an exclusive 0600 file holding the pid; release removes it', async () => {
    const dir = lockDir();
    const lock = lockAt(dir, { pid: 4242, isAlive: () => true });
    const handle = await lock.acquire({ timeoutMs: 1000 });
    expect(handle.waited).toBe(false);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const file = join(dir, LOCK_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toMatch(holds(4242));
    handle.release();
    expect(existsSync(file)).toBe(false);
  });

  test('a lock older than any dialog can last is stale even if its pid looks alive (pid reuse)', async () => {
    const dir = lockDir();
    const held = await lockAt(dir, { pid: 7007, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    const old = (Date.now() - MAX_LOCK_HOLD_MS - 1000) / 1000;
    utimesSync(join(dir, LOCK_FILE), old, old);
    const got = await lockAt(dir, { pid: 7008, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    expect(got).not.toBeNull();
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(7008));
    got.release();
    held.release();
  });

  test('a second process waits while the first holds the lock, then gets it', async () => {
    const dir = lockDir();
    const first = await lockAt(dir, { pid: 1001, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    let got;
    const second = lockAt(dir, { pid: 1002, isAlive: () => true })
      .acquire({ timeoutMs: 5000 })
      .then((h) => (got = h));
    await tick();
    expect(got).toBeUndefined();
    first.release();
    await second;
    expect(got.waited).toBe(true);
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(1002));
    got.release();
  });

  test('a lock held by a pid that is no longer alive is stale and taken over', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    const dead = deadPid();
    writeFileSync(join(dir, LOCK_FILE), String(dead), { mode: 0o600 });
    const handle = await lockAt(dir, { pid: 2002 }).acquire({ timeoutMs: 1000 });
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(2002));
    handle.release();
  });

  test('two waiters recovering the same stale lock never both hold it', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    const dead = deadPid();
    writeFileSync(join(dir, LOCK_FILE), String(dead), { mode: 0o600 });
    const isAlive = (p) => p !== dead;
    const lockA = lockAt(dir, { pid: 4001, isAlive });
    let first;
    let raced = false;
    // B has judged the dead holder's lock stale. Just before B removes it, A judges it
    // stale too, recovers it and creates its own lock; all of that runs synchronously.
    const lockB = lockAt(dir, {
      pid: 4002,
      isAlive,
      beforeStaleRemove: () => {
        if (raced) return;
        raced = true;
        first = lockA.acquire({ timeoutMs: 1000 });
      },
    });
    await expect(lockB.acquire({ timeoutMs: 50 })).rejects.toThrow(/another super-shell-mcp approval dialog/);
    expect(raced).toBe(true);
    const handleA = await first;
    expect(handleA).not.toBeNull();
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(4001));
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
    handleA.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  test('a lock whose server is gone but whose dialog helper is still alive is not stale', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, LOCK_FILE);
    // Server 7100 was killed; its dialog helper 7101 may still be on screen.
    writeFileSync(file, '7100 7101', { mode: 0o600 });
    const helperAlive = lockAt(dir, { pid: 7200, isAlive: (p) => p === 7101 });
    await expect(helperAlive.acquire({ timeoutMs: 50 })).rejects.toThrow(/another super-shell-mcp approval dialog/);
    expect(readFileSync(file, 'utf8')).toBe('7100 7101');
    // Once the helper is gone too, the lock is stale.
    const bothGone = lockAt(dir, { pid: 7200, isAlive: () => false });
    const handle = await bothGone.acquire({ timeoutMs: 1000 });
    expect(readFileSync(file, 'utf8')).toMatch(holds(7200));
    handle.release();
    expect(existsSync(file)).toBe(false);
  });

  test('the holder records its dialog helper pid in the lock, and release still removes it', async () => {
    const dir = lockDir();
    const handle = await lockAt(dir, { pid: 7300, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    handle.setHelper(7301);
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(7300, 7301));
    handle.release();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  // POSIX only: a read-only directory is how the write is made to fail; root ignores it.
  (POSIX && process.getuid() !== 0 ? test : test.skip)(
    'a helper pid that cannot be recorded leaves the lock intact and throws',
    async () => {
      const dir = lockDir();
      const handle = await lockAt(dir, { pid: 7350, isAlive: () => true }).acquire({ timeoutMs: 1000 });
      chmodSync(dir, 0o500);
      try {
        expect(() => handle.setHelper(7351)).toThrow(/could not record/);
        expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(7350));
      } finally {
        chmodSync(dir, 0o700);
      }
      handle.release();
      expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    }
  );

  test('a lock rewritten in place with another token is not ours, though its inode and pid are', async () => {
    const dir = lockDir();
    const handle = await lockAt(dir, { pid: 7380, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    const file = join(dir, LOCK_FILE);
    const before = statSync(file).ino;
    const foreign = `7380 t${'0'.repeat(32)}`;
    writeFileSync(file, foreign); // same file, so same inode on every OS
    expect(statSync(file).ino).toBe(before);
    expect(() => handle.setHelper(7381)).toThrow(/could not record/);
    expect(readFileSync(file, 'utf8')).toBe(foreign);
    handle.release();
    expect(readFileSync(file, 'utf8')).toBe(foreign);
  });

  test('a helper pid is not recorded into a lock that is no longer ours', async () => {
    const dir = lockDir();
    const handle = await lockAt(dir, { pid: 7360, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    const file = join(dir, LOCK_FILE);
    rmSync(file);
    writeFileSync(file, '7370', { mode: 0o600 });
    expect(() => handle.setHelper(7361)).toThrow(/could not record/);
    expect(readFileSync(file, 'utf8')).toBe('7370');
    handle.release();
    expect(readFileSync(file, 'utf8')).toBe('7370');
  });

  test('a lock naming this process that this process does not hold is stale (pid reuse)', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    // A dead server's lock, whose pid this new server happens to have.
    writeFileSync(join(dir, LOCK_FILE), '7500', { mode: 0o600 });
    const handle = await lockAt(dir, { pid: 7500, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    expect(handle).not.toBeNull();
    handle.release();
  });

  test('a lock naming this pid with a token this process never issued is stale, even while it holds another', async () => {
    const dir = lockDir();
    const file = join(dir, LOCK_FILE);
    const held = await lockAt(dir, { pid: 7800, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    writeFileSync(file, `7800 t${'1'.repeat(32)}`);
    const handle = await lockAt(dir, { pid: 7800, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    expect(readFileSync(file, 'utf8')).toMatch(holds(7800));
    expect(readFileSync(file, 'utf8')).not.toBe(`7800 t${'1'.repeat(32)}`);
    handle.release();
    held.release();
  });

  test('a lock naming this pid but not held here still waits while its recorded helper is alive', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, LOCK_FILE);
    const foreign = `7900 t${'2'.repeat(32)} 7901`;
    writeFileSync(file, foreign, { mode: 0o600 });
    await expect(
      lockAt(dir, { pid: 7900, isAlive: (p) => p === 7901 }).acquire({ timeoutMs: 50 })
    ).rejects.toThrow(/another super-shell-mcp approval dialog/);
    expect(readFileSync(file, 'utf8')).toBe(foreign);
    const handle = await lockAt(dir, { pid: 7900, isAlive: () => false }).acquire({ timeoutMs: 1000 });
    expect(readFileSync(file, 'utf8')).toMatch(holds(7900));
    handle.release();
  });

  // POSIX only, and not as root: a mode-000 file is how the read is made to fail.
  (POSIX && process.getuid() !== 0 ? test : test.skip)(
    'a lock file that exists but cannot be read is refused at once, not retried in a loop',
    async () => {
      const dir = lockDir();
      mkdirSync(dir, { mode: 0o700 });
      const file = join(dir, LOCK_FILE);
      writeFileSync(file, `1 t${'3'.repeat(32)}`, { mode: 0o000 });
      try {
        const started = Date.now();
        await expect(lockAt(dir, { pid: 7950, isAlive: () => true }).acquire({ timeoutMs: 60000 })).rejects.toThrow(
          /could not be read/
        );
        expect(Date.now() - started).toBeLessThan(2000);
      } finally {
        chmodSync(file, 0o600);
      }
    }
  );

  describe('on ordinary exit', () => {
    const lockModule = new globalThis.URL('../build/native-approval.js', import.meta.url).href;
    /** A child process that takes the lock, maybe records a helper pid, and exits normally. */
    const exitWith = (dir, helper) =>
      spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `const { createDialogLock } = await import(${JSON.stringify(lockModule)});
         const h = await createDialogLock({ dir: ${JSON.stringify(dir)} }).acquire({ timeoutMs: 1000 });
         ${helper === undefined ? '' : `h.setHelper(${helper});`}
         process.exit(0);`,
      ]);

    test('a lock with no helper recorded is removed', () => {
      const dir = lockDir();
      expect(exitWith(dir).status).toBe(0);
      expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    });

    test('a lock whose recorded helper has exited is removed', () => {
      const dir = lockDir();
      expect(exitWith(dir, deadPid()).status).toBe(0);
      expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    });

    test('a lock whose recorded helper may still be on screen is left for the next server', () => {
      const dir = lockDir();
      // This test process stands in for a helper that is still running.
      expect(exitWith(dir, process.pid).status).toBe(0);
      expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(new RegExp(` ${process.pid}$`));
    });
  });

  test('a lock this process does hold is not taken by another approver in the same process', async () => {
    const dir = lockDir();
    const held = await lockAt(dir, { pid: 7600, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    await expect(lockAt(dir, { pid: 7600, isAlive: () => true }).acquire({ timeoutMs: 50 })).rejects.toThrow(
      /another super-shell-mcp approval dialog/
    );
    held.release();
  });

  test('a lock older than any dialog can last is stale even when this process holds it', async () => {
    const dir = lockDir();
    const file = join(dir, LOCK_FILE);
    const held = await lockAt(dir, { pid: 7700, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    held.setHelper(7701);
    const old = (Date.now() - MAX_LOCK_HOLD_MS - 1000) / 1000;
    utimesSync(file, old, old);
    const handle = await lockAt(dir, { pid: 7700, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    expect(readFileSync(file, 'utf8')).toMatch(holds(7700));
    handle.release();
    held.release();
  });

  test('the approver records the helper pid in the lock while the dialog is up', async () => {
    const dir = lockDir();
    const lock = createDialogLock({ dir, pollMs: 5, pid: 7400, isAlive: () => true });
    let during;
    const run = async (_inv, _kill, options) => {
      options.onSpawn(7401);
      during = readFileSync(join(dir, LOCK_FILE), 'utf8');
      return ok(MAC_YES);
    };
    const approve = createNativeApprover({ platform: 'darwin', env: {}, settleMs: 0, lock, run, verifyHelper: verify });
    await expect(approve(request)).resolves.toBe(true);
    expect(during).toMatch(holds(7400, 7401));
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  test('an unreadable pid is held while fresh, stale once a few seconds old', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, LOCK_FILE);
    writeFileSync(file, '', { mode: 0o600 });
    await expect(lockAt(dir, { pid: 3003 }).acquire({ timeoutMs: 50 })).rejects.toThrow(
      /another super-shell-mcp approval dialog/
    );
    const old = new Date(Date.now() - 60000);
    utimesSync(file, old, old);
    const handle = await lockAt(dir, { pid: 3003 }).acquire({ timeoutMs: 1000 });
    expect(readFileSync(file, 'utf8')).toMatch(holds(3003));
    handle.release();
  });

  test('waiting is bounded by the timeout, and abortable', async () => {
    const dir = lockDir();
    const held = await lockAt(dir, { pid: 1, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    const other = lockAt(dir, { pid: 2, isAlive: () => true });
    await expect(other.acquire({ timeoutMs: 40 })).rejects.toThrow(/another super-shell-mcp approval dialog/);
    const controller = new AbortController();
    const waiting = other.acquire({ timeoutMs: 60000, signal: controller.signal });
    await tick();
    controller.abort();
    await expect(waiting).resolves.toBeNull();
    held.release();
  });

  test('release never removes a lock another process now holds', async () => {
    const dir = lockDir();
    const handle = await lockAt(dir, { pid: 5005, isAlive: () => true }).acquire({ timeoutMs: 1000 });
    const file = join(dir, LOCK_FILE);
    rmSync(file);
    writeFileSync(file, '6006', { mode: 0o600 });
    handle.release();
    expect(readFileSync(file, 'utf8')).toBe('6006');
  });

  ptest('a lock directory that is a symlink, not ours, or writable by others is refused', async () => {
    const base = lockDir();
    mkdirSync(base, { mode: 0o700 });
    const real = join(base, 'real');
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, 'link');
    symlinkSync(real, link);
    await expect(lockAt(link).acquire({ timeoutMs: 100 })).rejects.toThrow(/symbolic link|not a directory/);

    await expect(
      lockAt(real, { getuid: () => process.getuid() + 1 }).acquire({ timeoutMs: 100 })
    ).rejects.toThrow(/not owned by the current user/);

    const open = join(base, 'open');
    mkdirSync(open);
    chmodSync(open, 0o777);
    await expect(lockAt(open).acquire({ timeoutMs: 100 })).rejects.toThrow(/writable by other users/);
  });

  // POSIX only: creating a symlink on Windows needs admin rights or Developer Mode.
  ptest('a lock file that is not a regular file is refused, not followed', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    symlinkSync('/etc/hosts', join(dir, LOCK_FILE));
    await expect(lockAt(dir, { pid: 7 }).acquire({ timeoutMs: 100 })).rejects.toThrow(/not a regular file/);
  });

  test('on Windows the ownership check is skipped', async () => {
    const dir = lockDir();
    const lock = lockAt(dir, { platform: 'win32', getuid: () => -1, pid: 8008, isAlive: () => true });
    const handle = await lock.acquire({ timeoutMs: 1000 });
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toMatch(holds(8008));
    handle.release();
  });

  test('two approvers sharing the lock never show at once; the second settles before showing', async () => {
    const dir = lockDir();
    const runA = manualRunner();
    const runB = manualRunner();
    const sleeps = [];
    const sleep = async (ms) => (sleeps.push(ms), true);
    const make = (run, pid) =>
      createNativeApprover({
        platform: 'darwin', env: {}, run, verifyHelper: verify, sleep,
        lock: createDialogLock({ dir, pollMs: 5, pid, isAlive: () => true, sleep: (ms) => new Promise((r) => setTimeout(() => r(true), ms)) }),
      });
    const a = make(runA, 9001)(request);
    await tick();
    const b = make(runB, 9002)(request);
    await tick();
    expect(runA.shown).toHaveLength(1);
    expect(runB.shown).toHaveLength(0);
    runA.shown[0].resolve(ok(MAC_YES));
    await expect(a).resolves.toBe(true);
    await tick();
    expect(runB.shown).toHaveLength(1);
    expect(sleeps).toEqual([1500]);
    runB.shown[0].resolve(DENY);
    await expect(b).resolves.toBe(false);
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  test('the settle delay holds across servers even when the next one never waited for the lock', async () => {
    const dir = lockDir();
    let clock = 10_000;
    const now = () => clock;
    const sleeps = [];
    const sleep = async (ms) => (sleeps.push(ms), true);
    const runA = manualRunner();
    const runB = manualRunner();
    const make = (run, pid) =>
      createNativeApprover({
        platform: 'darwin', env: {}, run, verifyHelper: verify, now, sleep,
        lock: createDialogLock({ dir, pollMs: 5, pid, isAlive: () => true, now }),
      });
    const a = make(runA, 9201)(request);
    await tick();
    clock = 11_000;
    runA.shown[0].resolve(ok(MAC_YES));
    await expect(a).resolves.toBe(true);
    // Server B asks 500 ms after A's dialog closed; the lock is free, so B never waited.
    clock = 11_500;
    const b = make(runB, 9202)(request);
    await tick();
    expect(sleeps).toEqual([1000]);
    expect(runB.shown).toHaveLength(1);
    runB.shown[0].resolve(DENY);
    await expect(b).resolves.toBe(false);
  });

  test('a shared close time in the future or unreadable never stretches the settle delay', async () => {
    const dir = lockDir();
    mkdirSync(dir, { mode: 0o700 });
    const sleeps = [];
    const sleep = async (ms) => (sleeps.push(ms), true);
    const run = async () => ok(MAC_YES);
    const make = () =>
      createNativeApprover({
        platform: 'darwin', env: {}, run, verifyHelper: verify, sleep, now: () => 5_000,
        lock: createDialogLock({ dir, pollMs: 5, pid: 9301, isAlive: () => true }),
      });
    writeFileSync(join(dir, 'last-dialog-closed'), String(5_000 + 1e9), { mode: 0o600 });
    await expect(make()(request)).resolves.toBe(true);
    expect(sleeps).toEqual([1500]);
    sleeps.length = 0;
    writeFileSync(join(dir, 'last-dialog-closed'), 'not a time', { mode: 0o600 });
    await expect(make()(request)).resolves.toBe(true);
    expect(sleeps).toEqual([]);
  });

  test('the lock is released when the helper fails or the call is cancelled', async () => {
    const dir = lockDir();
    const lock = createDialogLock({ dir, pollMs: 5, pid: 9100, isAlive: () => true });
    const failing = createNativeApprover({
      platform: 'darwin', env: {}, settleMs: 0, lock, verifyHelper: verify,
      run: async () => {
        throw new Error('boom');
      },
    });
    await expect(failing(request)).resolves.toBe(false);
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);

    const run = manualRunner();
    const held = createNativeApprover({ platform: 'darwin', env: {}, settleMs: 0, lock, run, verifyHelper: verify });
    const controller = new AbortController();
    const answer = held({ ...request, args: ['c'] }, { signal: controller.signal });
    await tick();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(true);
    controller.abort();
    await expect(answer).resolves.toBe(false);
    await tick();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });
});
