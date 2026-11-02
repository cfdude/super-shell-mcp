import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandService, CommandSecurityLevel } from '../build/services/command-service.js';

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
});
