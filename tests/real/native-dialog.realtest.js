/**
 * REAL native dialog test. Shows an actual macOS dialog for about one second.
 *
 * Never part of `npm test`: the default jest config only matches *.test.js and ignores
 * tests/real/. Run it with `npm run test:real-dialog` (macOS, logged-in GUI session),
 * whenever src/native-approval.ts or the approval chain changes. Do not click the
 * dialog: the test proves spawn, parse and timeout-to-deny with no answer.
 */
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
});
