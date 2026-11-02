/**
 * Approval channels: which client capabilities count as form elicitation.
 * Pure logic over fake servers; nothing here spawns a process.
 */
import { ApprovalUnavailableError } from '../build/services/command-service.js';
import { createElicitationApprover, isFormElicitationCapable } from '../build/approval.js';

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
    ['legacy empty object', { elicitation: {} }, true],
    ['form only', { elicitation: { form: {} } }, true],
    ['form and url', { elicitation: { form: {}, url: {} } }, true],
    ['url only', { elicitation: { url: {} } }, false],
    ['no elicitation', {}, false],
    ['no capabilities at all', undefined, false],
    ['sampling only', { sampling: {} }, false],
  ])('%s', (_label, capabilities, expected) => {
    expect(isFormElicitationCapable(capabilities)).toBe(expected);
  });

  test.each([
    ['legacy empty object', { elicitation: {} }],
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
