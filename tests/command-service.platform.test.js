import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandService, CommandSecurityLevel } from '../build/services/command-service.js';
import { detectPlatform, PlatformType } from '../build/utils/platform-utils.js';

describe('CommandService platform policy', () => {
  const currentPlatform = detectPlatform();
  const windows = currentPlatform === PlatformType.WINDOWS;
  let work;

  beforeEach(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'ssm-plat-')));
  });

  afterEach(() => rmSync(work, { recursive: true, force: true }));

  test('should initialize with a platform-specific policy', () => {
    const { commands } = new CommandService().getPolicy();

    if (windows) {
      expect(commands.whoami.securityLevel).toBe(CommandSecurityLevel.SAFE);
      expect(commands.findstr.securityLevel).toBe(CommandSecurityLevel.REQUIRES_APPROVAL);
      expect(commands.del.securityLevel).toBe(CommandSecurityLevel.FORBIDDEN);
      // cmd.exe builtins cannot run without a shell, so they are not offered.
      for (const builtin of ['dir', 'type', 'cd', 'ver', 'copy', 'move', 'rename', 'echo']) {
        expect(commands[builtin]).toBeUndefined();
      }
    } else {
      expect(commands.echo.securityLevel).toBe(CommandSecurityLevel.SAFE);
      expect(commands.ls.securityLevel).toBe(CommandSecurityLevel.SAFE);
      expect(commands.rm.securityLevel).toBe(CommandSecurityLevel.FORBIDDEN);
      for (const reader of ['cat', 'head', 'tail', 'grep']) {
        expect(commands[reader].securityLevel).toBe(CommandSecurityLevel.REQUIRES_APPROVAL);
      }
      expect(commands.find).toBeUndefined();
      expect(commands.cd).toBeUndefined();
    }
  });

  test('should execute a platform-specific safe command', async () => {
    const result = windows
      ? await new CommandService().executeCommand('hostname', [])
      : await new CommandService().executeCommand('echo', ['test']);
    expect(result.stdout.trim().length).toBeGreaterThan(0);
  });

  test('should reject a platform-specific forbidden command', async () => {
    const [command, args] = windows ? ['del', ['test.txt']] : ['rm', ['-rf', 'test']];
    await expect(new CommandService().executeCommand(command, args)).rejects.toThrow(/forbidden/);
  });

  test('should ask before running a platform-specific approval command', async () => {
    const requests = [];
    const svc = new CommandService({
      approver: async (req) => {
        requests.push(req);
        return false;
      },
    });
    const [command, args] = windows
      ? // A relative operand without whitespace: an absolute temp path with a space
      // would be refused before the approver is asked.
      ['attrib', ['+R', 'missing.txt']]
      : ['mkdir', [join(work, 'test-dir')]];

    await expect(svc.executeCommand(command, args)).rejects.toThrow(/not approved/);

    expect(requests).toHaveLength(1);
    expect(requests[0].command).toBe(command);
    expect(existsSync(join(work, 'test-dir'))).toBe(false);
  });
});
