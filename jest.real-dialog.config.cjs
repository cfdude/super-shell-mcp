// The real native-dialog test only (tests/real/). It shows an actual OS dialog, so it is
// excluded from `npm test`; run it with `npm run test:real-dialog` on macOS.
module.exports = {
  transform: {},
  testEnvironment: 'node',
  testMatch: ['**/tests/real/**/*.realtest.js'],
  verbose: true,
  testRunner: 'jest-circus/runner',
  testTimeout: 30000,
};
