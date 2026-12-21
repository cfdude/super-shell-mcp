/**
 * Approval channels: which client capabilities count as form elicitation.
 * Pure logic over fake servers; nothing here spawns a process.
 */
import { ApprovalUnavailableError } from '../build/services/command-service.js';
import {
  createApprovalChain,
  createElicitationApprover,
  isFormElicitationCapable,
} from '../build/approval.js';
import { createNativeApprover } from '../build/native-approval.js';
import { InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const request = { command: 'cat', program: '/bin/cat', args: ['a.txt'], cwd: '/tmp' };

function fakeServer(capabilities) {
  const asked = [];
  return {
    asked,
    getClientCapabilities: () => capabilities,
    elicitInput: async (params) => {
      asked.push(params);
      return { action: 'accept', content: { approve: true } };
    },
  };
}

describe('form elicitation capability', () => {
  test.each([
    // Raw, as never seen in practice: the SDK rewrites `{}` to `{form: {}}` (below).
    ['un-normalized empty object', { elicitation: {} }, false],
    ['an unknown mode only', { elicitation: { foo: {} } }, false],
    ['form: false', { elicitation: { form: false } }, false],
    ['form only', { elicitation: { form: {} } }, true],
    ['form and url', { elicitation: { form: {}, url: {} } }, true],
    ['url only', { elicitation: { url: {} } }, false],
    ['no elicitation', {}, false],
    ['no capabilities at all', undefined, false],
    ['sampling only', { sampling: {} }, false],
  ])('%s', (_label, capabilities, expected) => {
    expect(isFormElicitationCapable(capabilities)).toBe(expected);
  });

  /** The capabilities the server stores: the initialize params as the SDK parses them. */
  const declared = (capabilities) =>
    InitializeRequestSchema.parse({
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'c', version: '0' } },
    }).params.capabilities;

  test('the SDK normalizes a declared `elicitation: {}` to form mode, so it is form-capable', () => {
    expect(declared({ elicitation: {} }).elicitation).toEqual({ form: {} });
    expect(isFormElicitationCapable(declared({ elicitation: {} }))).toBe(true);
  });

  test('a declared `elicitation: {foo: {}}` is not normalized and is not form-capable', () => {
    expect(declared({ elicitation: { foo: {} } }).elicitation).toEqual({ foo: {} });
    expect(isFormElicitationCapable(declared({ elicitation: { foo: {} } }))).toBe(false);
  });

  test.each([
    ['form only', { elicitation: { form: {} } }],
    ['form and url', { elicitation: { form: {}, url: {} } }],
  ])('a form-capable client (%s) is asked through a form', async (_label, capabilities) => {
    const server = fakeServer(capabilities);
    await expect(createElicitationApprover(server)(request)).resolves.toBe(true);
    expect(server.asked).toHaveLength(1);
    expect(server.asked[0].requestedSchema.properties.approve.type).toBe('boolean');
  });

  test('a url-only client is never sent a form request', async () => {
    const server = fakeServer({ elicitation: { url: {} } });
    await expect(createElicitationApprover(server)(request)).rejects.toThrow(
      ApprovalUnavailableError
    );
    expect(server.asked).toHaveLength(0);
  });
});

describe('approval chain: form elicitation, else native dialog, else refuse', () => {
  function fakeNative(answer) {
    const calls = [];
    const fn = async (req) => {
      calls.push(req);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    fn.calls = calls;
    return fn;
  }

  test('a form-capable client is asked through elicitation only; no dialog', async () => {
    const server = fakeServer({ elicitation: { form: {} } });
    const native = fakeNative(true);
    const lines = [];
    const approve = createApprovalChain({ server, native, log: (m) => lines.push(m) });
    await expect(approve(request)).resolves.toBe(true);
    expect(server.asked).toHaveLength(1);
    expect(native.calls).toHaveLength(0);
    expect(lines.join('\n')).toMatch(/elicitation.*approved/);
  });

  test.each([
    ['url-only elicitation', { elicitation: { url: {} } }],
    ['no elicitation', {}],
    ['no capabilities', undefined],
  ])('a client without form elicitation (%s) gets the native dialog', async (_l, caps) => {
    const server = fakeServer(caps);
    const native = fakeNative(true);
    const lines = [];
    const approve = createApprovalChain({ server, native, log: (m) => lines.push(m) });
    await expect(approve(request)).resolves.toBe(true);
    expect(native.calls).toEqual([request]);
    expect(server.asked).toHaveLength(0);
    expect(lines.join('\n')).toMatch(/native dialog.*approved/);
  });

  test('with no native dialog (linux, or opted out), a client without form elicitation is refused', async () => {
    for (const native of [
      createNativeApprover({ platform: 'linux', env: {} }),
      createNativeApprover({ platform: 'darwin', env: { SUPER_SHELL_NATIVE_APPROVAL: 'off' } }),
      null,
      undefined,
    ]) {
      const server = fakeServer({ elicitation: { url: {} } });
      const lines = [];
      const approve = createApprovalChain({ server, native, log: (m) => lines.push(m) });
      const refusal = approve(request);
      await expect(refusal).rejects.toThrow(ApprovalUnavailableError);
      await expect(refusal).rejects.toThrow(/requires approval.*elicitation.*native.*dialog/s);
      expect(server.asked).toHaveLength(0);
      expect(lines.join('\n')).toMatch(/refused/);
    }
  });

  test('a denied or failed elicitation never falls through to the dialog', async () => {
    const answers = [
      async () => ({ action: 'decline' }),
      async () => ({ action: 'cancel' }),
      async () => ({ action: 'accept', content: { approve: false } }),
      async () => {
        throw new Error('Request timed out');
      },
    ];
    for (const elicitInput of answers) {
      const native = fakeNative(true);
      const server = { getClientCapabilities: () => ({ elicitation: { form: {} } }), elicitInput };
      const lines = [];
      const approve = createApprovalChain({ server, native, log: (m) => lines.push(m) });
      const result = await approve(request).then(
        (v) => v,
        () => false
      );
      expect(result).toBe(false);
      expect(native.calls).toHaveLength(0);
      expect(lines.join('\n')).not.toMatch(/\bapproved\b/);
    }
  });

  test('a native denial or error refuses and is logged as such', async () => {
    for (const answer of [false, new Error('helper refused')]) {
      const lines = [];
      const approve = createApprovalChain({
        server: fakeServer({}),
        native: fakeNative(answer),
        log: (m) => lines.push(m),
      });
      const result = await approve(request).then(
        (v) => v,
        () => false
      );
      expect(result).toBe(false);
      expect(lines.join('\n')).toMatch(/native dialog.*(denied|error)/);
      expect(lines.join('\n')).not.toMatch(/\bapproved\b/);
    }
  });

  test('capabilities are read on every request, not once', async () => {
    let caps = {};
    const server = { ...fakeServer(undefined), getClientCapabilities: () => caps };
    const native = fakeNative(false);
    const approve = createApprovalChain({ server, native });
    await approve(request);
    caps = { elicitation: { form: {} } };
    await approve(request);
    expect(native.calls).toHaveLength(1);
    expect(server.asked).toHaveLength(1);
  });
});

describe('approval chain: cancellation', () => {
  const AbortController = globalThis.AbortController;

  test('form elicitation is sent with the call\'s signal and the approval timeout', async () => {
    const options = [];
    const server = {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async (_params, opts) => {
        options.push(opts);
        return { action: 'accept', content: { approve: true } };
      },
    };
    const controller = new AbortController();
    await expect(createElicitationApprover(server)(request, { signal: controller.signal })).resolves.toBe(true);
    expect(options[0].signal).toBe(controller.signal);
    expect(options[0].timeout).toBe(10 * 60 * 1000);
  });

  test('an aborted elicitation refuses (the SDK rejects the request)', async () => {
    const server = {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: (_params, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('AbortError: cancelled')))
        ),
    };
    const controller = new AbortController();
    const approve = createApprovalChain({ server, native: null });
    const pending = approve(request, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
  });

  test('the chain passes the signal to the native dialog', async () => {
    const seen = [];
    const native = async (req, opts) => {
      seen.push(opts);
      return false;
    };
    const controller = new AbortController();
    const approve = createApprovalChain({ server: fakeServer({}), native });
    await approve(request, { signal: controller.signal });
    expect(seen[0].signal).toBe(controller.signal);
  });
});
