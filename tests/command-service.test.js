import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CommandExecutionError,
  CommandService,
  CommandSecurityLevel,
  runChild,
} from '../build/services/command-service.js';

const AbortController = globalThis.AbortController;

const POSIX = process.platform !== 'win32';
const ptest = POSIX ? test : test.skip;

describe('CommandService', () => {
  let commandService;
  let work;

  beforeEach(() => {
    commandService = new CommandService();
    work = realpathSync(mkdtempSync(join(tmpdir(), 'ssm-cs-')));
  });

  afterEach(() => rmSync(work, { recursive: true, force: true }));

  ptest('should initialize with the default policy', () => {
    const { commands } = commandService.getPolicy();
    expect(commands.ls.securityLevel).toBe(CommandSecurityLevel.SAFE);
    expect(commands.rm.securityLevel).toBe(CommandSecurityLevel.FORBIDDEN);
  });

  ptest('should return a detached copy of the policy', () => {
    const first = commandService.getPolicy();
    first.commands.rm.securityLevel = CommandSecurityLevel.SAFE;
    delete first.commands.ls;
    first.commands['test-command'] = { command: 'test-command', securityLevel: 'safe' };

    const second = commandService.getPolicy();
    expect(second.commands.rm.securityLevel).toBe(CommandSecurityLevel.FORBIDDEN);
    expect(second.commands.ls).toBeDefined();
    expect(second.commands['test-command']).toBeUndefined();
  });

  test('should expose no way to change the policy', () => {
    for (const m of ['addToWhitelist', 'removeFromWhitelist', 'updateSecurityLevel']) {
      expect(commandService[m]).toBeUndefined();
    }
  });

  test('should refuse the removed shell options', () => {
    expect(() => new CommandService({ useShell: true })).toThrow(/removed in 3\.0\.0/);
    expect(() => new CommandService({ shell: '/bin/sh' })).toThrow(/removed in 3\.0\.0/);
  });

  ptest('should execute safe command', async () => {
    const result = await commandService.executeCommand('echo', ['test']);
    expect(result.stdout.trim()).toBe('test');
  });

  ptest('should treat special characters literally', async () => {
    const payload = 'Hello $(whoami)';
    const result = await commandService.executeCommand('echo', [payload]);
    expect(result.stdout.trim()).toBe(payload);
  });

  ptest('should reject forbidden command', async () => {
    await expect(commandService.executeCommand('rm', ['-rf', 'test'])).rejects.toThrow(
      /forbidden/
    );
  });

  ptest('should reject a command outside the policy', async () => {
    await expect(commandService.executeCommand('bash', ['-c', 'id'])).rejects.toThrow(
      /not in the command policy/
    );
  });

  ptest('should run an approval command once the approver approves', async () => {
    const requests = [];
    const svc = new CommandService({
      approver: async (req) => {
        requests.push(req);
        return true;
      },
    });
    const dir = join(work, 'approved');

    await svc.executeCommand('mkdir', [dir]);

    expect(existsSync(dir)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].args).toEqual([dir]);
  });

  ptest('should refuse an approval command the approver denies', async () => {
    const svc = new CommandService({ approver: async () => false });
    const dir = join(work, 'denied');

    await expect(svc.executeCommand('mkdir', [dir])).rejects.toThrow(/not approved/);
    expect(existsSync(dir)).toBe(false);
  });

  ptest('should refuse an approval command when no approver exists', async () => {
    const dir = join(work, 'no-channel');
    await expect(commandService.executeCommand('mkdir', [dir])).rejects.toThrow(/elicitation/);
    expect(existsSync(dir)).toBe(false);
  });

  describe('cancellation (the client cancelled or timed out the tool call)', () => {
    /** An approver that records its calls and answers with `answer(request, options)`. */
    function recordingApprover(answer) {
      const calls = [];
      const approver = async (request, options) => {
        calls.push({ request, options });
        return answer(request, options);
      };
      approver.calls = calls;
      return approver;
    }

    ptest('the approver receives the call\'s abort signal', async () => {
      const controller = new AbortController();
      const approver = recordingApprover(() => true);
      const svc = new CommandService({ approver });
      await svc.executeCommand('mkdir', [join(work, 'signalled')], { signal: controller.signal });
      expect(approver.calls).toHaveLength(1);
      expect(approver.calls[0].options.signal).toBe(controller.signal);
    });

    ptest('an abort during approval refuses, and the command never runs', async () => {
      const controller = new AbortController();
      const approver = recordingApprover(
        (_req, { signal }) =>
          new Promise((resolve) => signal.addEventListener('abort', () => resolve(false)))
      );
      const svc = new CommandService({ approver });
      const dir = join(work, 'aborted-during');
      const pending = svc.executeCommand('mkdir', [dir], { signal: controller.signal });
      await new Promise((r) => setTimeout(r, 20));
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled/);
      expect(existsSync(dir)).toBe(false);
    });

    ptest('an approval that resolves after the abort still refuses; nothing runs', async () => {
      const controller = new AbortController();
      const approver = recordingApprover(() => {
        controller.abort();
        return true;
      });
      const svc = new CommandService({ approver });
      const dir = join(work, 'aborted-then-approved');
      await expect(
        svc.executeCommand('mkdir', [dir], { signal: controller.signal })
      ).rejects.toThrow(/cancelled.*not run/);
      expect(existsSync(dir)).toBe(false);
    });

    ptest('an already-cancelled call is refused before anyone is asked', async () => {
      const controller = new AbortController();
      controller.abort();
      const approver = recordingApprover(() => true);
      const svc = new CommandService({ approver });
      const dir = join(work, 'pre-aborted');
      await expect(
        svc.executeCommand('mkdir', [dir], { signal: controller.signal })
      ).rejects.toThrow(/cancelled/);
      expect(approver.calls).toHaveLength(0);
      expect(existsSync(dir)).toBe(false);
    });

    ptest('a cancelled call frees its concurrency slot', async () => {
      const controller = new AbortController();
      const approver = recordingApprover(
        (_req, { signal }) =>
          new Promise((resolve) => signal?.addEventListener('abort', () => resolve(false)))
      );
      const svc = new CommandService({ approver, maxConcurrent: 1 });
      const pending = svc.executeCommand('mkdir', [join(work, 'slot')], { signal: controller.signal });
      await new Promise((r) => setTimeout(r, 20));
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled/);
      await expect(svc.executeCommand('echo', ['free'])).resolves.toMatchObject({ exitCode: 0 });
    });

    ptest('without a signal, approval and execution are unchanged', async () => {
      const approver = recordingApprover(() => true);
      const svc = new CommandService({ approver });
      const dir = join(work, 'no-signal');
      await svc.executeCommand('mkdir', [dir]);
      expect(existsSync(dir)).toBe(true);
      expect(approver.calls[0].options.signal).toBeUndefined();
    });

    ptest('an abort while the program runs kills it', async () => {
      // /bin/sleep stands in for a long-running command; runChild is the runner every
      // command uses once its checks and approval are done.
      const controller = new AbortController();
      const started = Date.now();
      const pending = runChild({
        command: 'sleep',
        program: '/bin/sleep',
        args: ['30'],
        cwd: '/',
        env: { PATH: '/bin' },
        timeout: 60000,
        maxBuffer: 1024,
        signal: controller.signal,
      });
      await new Promise((r) => setTimeout(r, 100));
      controller.abort();
      const error = await pending.catch((e) => e);
      expect(error).toBeInstanceOf(CommandExecutionError);
      expect(error.message).toMatch(/cancelled by the client/);
      expect(error.signal).toBe('SIGKILL');
      expect(Date.now() - started).toBeLessThan(5000);
    });

    ptest('a program whose call was already cancelled is never started', async () => {
      const controller = new AbortController();
      controller.abort();
      const error = await runChild({
        command: 'sleep',
        program: '/bin/sleep',
        args: ['30'],
        cwd: '/',
        env: { PATH: '/bin' },
        timeout: 60000,
        maxBuffer: 1024,
        signal: controller.signal,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(CommandExecutionError);
      expect(error.message).toMatch(/cancelled/);
      expect(error.exitCode).toBeNull();
      expect(error.signal).toBeNull();
    });
  });
});
