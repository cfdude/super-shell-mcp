// Tests import the real compiled ESM build (`npm run build` first) and need
// `node --experimental-vm-modules`; `npm test` does both on every OS.
module.exports = {
  transform: {},
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.js'],
  verbose: true,
  testRunner: 'jest-circus/runner',
  testTimeout: 20000,
};
