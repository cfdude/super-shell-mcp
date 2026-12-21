# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.1] - 2026-12-20

Fixes from the review of the 3.0.0 merge. No change to the command policy.

### Fixed
- Native approval dialogs across several servers:
  - A stale screen lock is now recovered by an atomic rename, so two waiting servers can no longer each remove the other's new lock and show two dialogs at once.
  - The lock stays held while a killed server's dialog helper is still running, so a new dialog doesn't appear beside a dead request's dialog.
  - The 1.5-second pause between dialogs now holds across servers, not only within one.
  - Recording the dialog helper's pid can no longer leave the lock empty, and a dialog whose pid can't be recorded is closed and refused. A lock older than any dialog can last is stale whatever its pids, and a lock naming this server's own pid that it doesn't hold is taken over once its recorded dialog helper, if any, is gone, so a reused pid can't block approvals. Each lock now carries a random token unique to its acquisition, and only that token, never the inode number (which Linux reuses at once), proves a lock is this server's.
  - A lock file that exists but can't be read now refuses dialog approval at once, instead of being retried in a tight loop that hung the server. The lock's age and content are read from one open file. On an ordinary exit, a lock whose dialog helper may still be on screen is left for the next server instead of being removed.
- A Windows `SystemRoot` with a path component ending in a dot or a space (for example `C:\.. `) now falls back to `C:\Windows` instead of being accepted.
- README: `npx -y super-shell-mcp` without a version runs any copy already installed nearby, so the examples now pin `super-shell-mcp@3`.

### Changed
- CI checks run on Node 22, which ESLint 10 requires. When a version is already on npm, the release workflow skips publishing only if the published package matches the release build and carries the `latest` tag.
- Optional additions to the exported native-approval API, for tests and tooling: `beforeStaleRemove` on `DialogLockOptions`; `setHelper`, `lastClosedAt` and `recordClose` on `DialogLockHandle`; and an `onSpawn` hook for `runHelper`. Existing callers are unaffected.

## [3.0.0] - 2026-12-20

This is a breaking security release. Upgrade from any 2.x version.

### Security
- **GHSA-9rq7-22jx-rx4w (high), GHSA-wfc9-5qhq-qp6m and GHSA-q933-xmwg-x5pc (medium).** A SAFE command with no argument list accepted any arguments, so `find` could run arbitrary programs without approval, `rm` included, even though `rm` is forbidden. Any argument mismatch fell back to approval instead of refusing. Commands were matched by basename, so a path to any binary named like a SAFE command ran as SAFE. Fixed by per-command argument allowlists that refuse anything not allowed, removing `find` from the defaults, and resolving bare names only in trusted system directories. Reported by bebold6133, Rickz1 and ZackaryLoevseth.
- **GHSA-6w7v-5fp3-6725 (high), CWE-862 (missing authorization).** The model could promote a FORBIDDEN command to SAFE (`add_to_whitelist`, `update_security_level`), remove entries, and approve its own queued requests (`approve_command`). These tools are removed, and the policy is now immutable. Approval now asks the human directly: through MCP form elicitation, or on macOS and Windows, when the client has none (Claude Desktop), through a system dialog the server shows itself. Reported by de3erve.
- **CWE-78 (OS command injection).** The opt-in shell mode passed arguments to a shell for interpretation. Shell execution is removed entirely.
- Program resolution is hardened and re-checked after approval. Children get a constructed environment, closed stdin, a timeout and an output limit.
- Further hardening of arguments and execution:
  - Operands that are devices, FIFOs or sockets are refused on POSIX.
  - `head`/`tail` refuse `+`-prefixed operands.
  - Windows arguments refuse quotes, whitespace, embedded `/`, and UNC/device paths.
  - POSIX children run in their own process group, which is killed on timeout, on overflow, and when the server stops.
  - At most 4 commands run at once.
  - Approval prompts list each argument with its length, and an oversized prompt is refused.

### Breaking changes
- Removed MCP tools: `get_whitelist`, `add_to_whitelist`, `update_security_level`, `remove_from_whitelist`, `get_pending_commands`, `approve_command`, `deny_command`.
- `requires_approval` commands run only when a human approves them, through MCP form elicitation or, on macOS and Windows, a system dialog. Otherwise they are refused instead of queued. `SUPER_SHELL_NATIVE_APPROVAL=off` turns the dialog off.
- Removed shell mode. The server now **refuses to start** if `SUPER_SHELL_USE_SHELL`, `SUPER_SHELL_ENABLE_SHELL`, `CUSTOM_SHELL` or `SUPER_SHELL_SHELL_PATH` is set. The `CommandService` options `shell` and `useShell` now throw.
- `command` must be a bare name (`ls`, not `/bin/ls`).
- Every command has an argument allowlist. A command without one accepts no arguments, and any disallowed argument is refused.
- Default policy changes:
  - `find` and `cd` are removed, along with the Windows cmd.exe builtins (`dir`, `type`, `cd`, `ver`, `echo`, `copy`, `move`, `rename`, `mkdir`, `rmdir`).
  - `cat`, `head`, `tail`, `grep` and `findstr` now require approval.
  - No default command allows recursion.
- `CommandService` API: removed `addToWhitelist`, `removeFromWhitelist`, `updateSecurityLevel`, `getWhitelist`, `getPendingCommands`, `queueCommandForApprovalNonBlocking`, `approveCommand`, `denyCommand`, `getShell`, `isShellEnabled` and the event emitter. Added `getPolicy()`, plus the `approver`, `maxBuffer` and `trustedDirs` options.
- A non-zero exit is reported as an error that keeps its exit code, stdout and stderr.

### Added
- Read-only `get_policy` tool. All tools now carry MCP annotations.
- `SECURITY.md` with the reporting process and known limits.

### Changed
- Dependencies updated: `@modelcontextprotocol/sdk` 1.32, `zod` 4. `npm audit` reports no known vulnerabilities in runtime dependencies.
- Development tooling updated: ESLint 10, Jest 30, TypeScript 6.0.

### Fixed
- The startup environment check now runs before the SDK loads: `build/index.js` is a small bootstrap that imports the server only after the check passes.
- The test suite now runs against the compiled server. It previously ran against a hand-written mock (`jest.setup.cjs`), so it never exercised shipped code. `npm test` now builds first and runs Jest with `--experimental-vm-modules`.

## [2.0.15] - 2025-09-17

### Security
- Disabled shell parsing by default to prevent command injection in `execute_command`
- Added explicit environment-controlled opt-in for legacy shell mode

### Added
- New `CommandServiceOptions` API surface (`useShell`, `defaultTimeout`) and `isShellEnabled`
- Environment variable support for shell mode/timeout configuration
- Documentation updates covering safe defaults and opt-in shell behaviour

### Fixed
- Updated tests to cover literal argument handling and shell opt-in paths
- Manifest now exposes shell parsing toggle to MCP clients

## [2.0.14] - 2025-09-17

### Changed
- Internal release iteration superseded by 2.0.15

## [2.0.13] - 2025-03-14

### Fixed
 - Updated the package.json file to include the proper github repo information

## [2.0.12] - 2025-03-14

### Changed
- Converted project from CommonJS to ESM module system
- Updated TypeScript configuration to use NodeNext module system
- Added ESM-compatible workaround for `__dirname` in ESM context

### Fixed
- Fixed Jest test suite to work with ESM modules
- Added CommonJS-compatible mock modules for testing
- Updated module imports to use ESM syntax with .js extensions

## [2.0.11] - 2025-03-14

### Added
- Published package to npm at https://www.npmjs.com/package/super-shell-mcp
- Updated README.md to highlight NPX installation method as the recommended approach
- Added benefits of using NPX in documentation
- Enhanced configuration examples for easier setup

### Changed
- Reorganized documentation to prioritize NPX installation method
- Simplified GitHub installation instructions
- Improved package publishing documentation

## [2.0.10] - 2025-03-14

### Added
- Added logs directory with .gitkeep file to ensure logs directory is tracked by Git
- Enhanced error handling for command approval process
- Improved logging for command execution and approval workflow

### Fixed
- Fixed version inconsistencies across package.json, package-lock.json, and src/index.ts
- Improved documentation for logging system
- Enhanced cross-platform compatibility for log file paths

## [2.0.9] - 2025-03-14

### Added
- Added additional logging for command approval workflow
- Improved error handling for command execution
- Enhanced debugging capabilities with more detailed logs

### Fixed
- Fixed minor issues with command approval workflow
- Improved reliability of command execution across platforms
- Enhanced error messages for better troubleshooting

## [2.0.8] - 2025-03-13

### Added
- Added comprehensive logging system with file-based logs
- Implemented non-blocking command approval workflow
- Added new `queueCommandForApprovalNonBlocking` method to CommandService

### Fixed
- Fixed timeout issue with commands requiring approval by implementing non-blocking approval workflow
- Improved user experience by providing immediate feedback for commands requiring approval
- Enhanced error handling for commands requiring approval
- Fixed issue where pending commands would cause client timeouts

## [2.0.7] - 2025-03-13

### Fixed
- Fixed timeout issue when using the "Approve" button in Roo Code client
- Improved error handling in `handleApproveCommand` method to bypass Promise resolution mechanism
- Added detailed logging for command approval process to aid debugging
- Enhanced direct command execution in approval workflow to prevent timeouts
- Fixed TypeScript errors related to error handling in command execution

## [2.0.6] - 2025-03-13

### Fixed
- Fixed command approval workflow to prevent timeout errors
- Added immediate detection of commands requiring approval
- Improved error messages for commands requiring approval with clear instructions
- Added direct guidance to use get_pending_commands and approve_command functions

## [2.0.5] - 2025-03-13

### Added
- Improved command approval workflow with timeout detection
- Added guidance for AI assistants when command approval times out
- Enhanced error messages for commands requiring approval

### Fixed
- Module compatibility issues between ES Modules and CommonJS in tests
- Updated TypeScript configuration to use CommonJS module system for better test compatibility
- Removed unnecessary CommonJS compatibility code from source files
- Changed package.json "type" from "module" to "commonjs" for consistent module system

## [2.0.4] - 2025-03-13

### Fixed
- Module compatibility issues between ES Modules and CommonJS in tests
- Updated TypeScript configuration to use CommonJS module system for better test compatibility
- Removed unnecessary CommonJS compatibility code from source files
- Changed package.json "type" from "module" to "commonjs" for consistent module system

## [2.0.3] - 2025-03-12

### Added
- NPX best practices documentation in README.md
- Improved package.json configuration for NPX compatibility

### Changed
- Updated TypeScript configuration to use NodeNext module system for better ES Modules support
- Added prepare script to ensure compilation happens on install
- Added files field to package.json to specify which files to include when publishing
- Simplified build script to use chmod directly instead of custom script

## [2.0.2] - 2025-03-12

### Fixed
- Test suite compatibility with cross-platform environments
- Module system compatibility between ESM and CommonJS
- Fixed platform-specific test cases to work on all operating systems
- Updated TypeScript configuration for better CommonJS compatibility
- Improved test reliability by using non-filesystem-modifying commands

## [2.0.1] - 2025-03-12

### Added
- Platform-aware test suite that adapts to the current operating system
- Cross-platform build script that works on Windows, macOS, and Linux
- Enhanced platform-specific documentation with configuration examples
- Troubleshooting guide for common cross-platform issues
- Detailed shell path examples for each supported platform

### Fixed
- Build script compatibility with Windows (removed Unix-specific chmod)
- Test suite compatibility with Windows command sets
- Path handling in shell validation for Windows paths

## [2.0.0] - 2025-03-12

### Added
- Cross-platform support for Windows, macOS, and Linux
- Platform detection using `process.platform`
- Auto-detection of appropriate shell based on platform
- Platform-specific command whitelists
- New `get_platform_info` tool to retrieve platform and shell information
- Support for Windows shells (cmd.exe, PowerShell)
- Support for Linux shells (bash, sh)
- New ADR for cross-platform support

### Changed
- Renamed from "mac-shell-mcp" to "super-shell-mcp"
- Updated path handling to use Node.js path module for cross-platform compatibility
- Modified command validation to work with Windows paths
- Updated documentation to reflect cross-platform support
- Refactored code to be platform-agnostic
- Made shell configurable with auto-detection as fallback

## [1.0.3] - 2025-03-12

### Fixed

- Improved documentation for Claude Desktop configuration which uses boolean value for `alwaysAllow`
- Added separate configuration examples for Roo Code and Claude Desktop
- Clarified that Roo Code uses array format while Claude Desktop uses boolean format
- Added explicit note that the `alwaysAllow` parameter is processed by the MCP client, not the server

## [1.0.2] - 2025-03-12

### Fixed

- Fixed MCP configuration format to use an empty array `[]` for `alwaysAllow` instead of `false`
- Updated all configuration examples in README.md to use the correct format
- Fixed error "Invalid config: missing or invalid parameters" when adding to MCP settings

## [1.0.1] - 2025-03-12

### Added

- Support for using the server as an npm package with npx
- Added bin field to package.json for CLI usage
- Improved MCP configuration instructions for Roo Code and Claude Desktop
- Added examples for using with npx directly from GitHub

## [1.0.0] - 2025-03-12

### Added

- Initial release of the Mac Shell MCP Server
- Command execution service with ZSH shell support
- Command whitelisting system with three security levels:
  - Safe commands (no approval required)
  - Commands requiring approval
  - Forbidden commands
- Pre-configured whitelist with common safe commands
- Approval workflow for potentially dangerous commands
- MCP tools for command execution and whitelist management:
  - `execute_command`: Execute shell commands
  - `get_whitelist`: Get the list of whitelisted commands
  - `add_to_whitelist`: Add a command to the whitelist
  - `update_security_level`: Update a command's security level
  - `remove_from_whitelist`: Remove a command from the whitelist
  - `get_pending_commands`: Get commands pending approval
  - `approve_command`: Approve a pending command
  - `deny_command`: Deny a pending command
- Comprehensive test suite for the command service
- Example client implementation
- Documentation and configuration examples