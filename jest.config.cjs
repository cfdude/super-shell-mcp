// Tests import the real compiled ESM build (`npm run build` first) and need
// `NODE_OPTIONS=--experimental-vm-modules`; `npm test` sets both.
module.exports = {
  transform: {},
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.js'],
  verbose: true,
  testRunner: 'jest-circus/runner',
  testTimeout: 20000,
};
