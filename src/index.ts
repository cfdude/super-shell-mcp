#!/usr/bin/env node
/**
 * Entry point. Shell execution was removed in 3.0.0, and a host still configured for it
 * is refused at startup rather than silently run without it, so nobody believes a shell
 * is in use.
 *
 * This file deliberately has no static imports: ES module imports are evaluated before
 * any code in the importing module, so a check placed after them would only run once the
 * SDK and the rest of the server had loaded. The server is imported dynamically, after
 * the check passes.
 */
const REMOVED_SHELL_ENV = [
  'SUPER_SHELL_USE_SHELL',
  'SUPER_SHELL_ENABLE_SHELL',
  'CUSTOM_SHELL',
  'SUPER_SHELL_SHELL_PATH',
] as const;
const removedShellEnvSet = REMOVED_SHELL_ENV.filter((name) => process.env[name] !== undefined);
if (removedShellEnvSet.length > 0) {
  console.error(
    `super-shell-mcp: refusing to start. ${removedShellEnvSet.join(', ')} ` +
      `${removedShellEnvSet.length === 1 ? 'is' : 'are'} set, but shell execution was removed in 3.0.0. ` +
      'Commands now always run directly, with no shell interpretation of arguments. ' +
      `Remove ${REMOVED_SHELL_ENV.join(', ')} from this server's environment and restart.`
  );
  process.exit(1);
}

await import('./server.js');

// Marks this file as an ES module, which top-level await requires.
export {};
