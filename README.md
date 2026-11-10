[![MseeP.ai Security Assessment Badge](https://mseep.net/pr/cfdude-super-shell-mcp-badge.png)](https://mseep.ai/app/cfdude-super-shell-mcp)

# Super Shell MCP Server

[![smithery badge](https://smithery.ai/badge/@cfdude/super-shell-mcp)](https://smithery.ai/package/@cfdude/super-shell-mcp)

An MCP (Model Context Protocol) server for running a fixed set of commands across multiple platforms (Windows, macOS, Linux). Programs run directly, never through a shell, and only with arguments their policy allows. Commands that change files or print their contents run only after you approve them in your MCP client. Safe commands such as `ls` and `wc` run without approval and can reveal file names, sizes and counts for any path the server's user can reach.

> **3.0.0 is a breaking security release.** Shell execution, the whitelist-editing tools and the approval tools are gone, and the server refuses to start if a removed shell variable is still set. See [Upgrading to 3.0](#upgrading-to-30) and [SECURITY.md](SECURITY.md).

## Features

- Run allowlisted commands through MCP on Windows, macOS, and Linux
- Automatic platform detection with a platform-specific command policy
- No shell, ever: arguments reach the program exactly as given, so pipes, redirection, globbing, variables and `$(...)` are never interpreted
- Per-command argument allowlists: any flag or operand a command's policy doesn't allow is refused
- Programs are resolved only from fixed system directories, never from `PATH` or a path in the request
- Three security levels:
  - **Safe**: runs without approval, if every argument is allowed
  - **Requires Approval**: runs only after a human approves it, in the client's approval prompt or, where the client has none (Claude Desktop, for one), in a system dialog the server shows on macOS and Windows
  - **Forbidden**: always refused
- An immutable policy: no tool can change it, and the model cannot approve its own requests
- A read-only `get_policy` tool so clients can see exactly what is allowed
- File-based logging

## Installation

### Option 1: Claude Desktop Extension (.dxt)

1. **Download** the `super-shell-mcp.dxt` attached to a 3.x [release](https://github.com/cfdude/super-shell-mcp/releases). The package is a release asset, not a file in this repository.
2. **Install** it by double-clicking the file while Claude Desktop is open, or in Claude Desktop go to **Settings** > **Extensions** > **Add Extension** and select it.

> ⚠️ Any `.dxt` built before 3.0.0, including the one that used to be committed to this repository, bundles the vulnerable 2.0.x code. Remove it from Claude Desktop and install a 3.x package instead.

### Option 2: Installing via Smithery

To install Super Shell MCP Server for Claude Desktop automatically via [Smithery](https://smithery.ai/package/@cfdude/super-shell-mcp):

```bash
npx -y @smithery/cli install @cfdude/super-shell-mcp --client claude
```

### Option 3: Installing Manually

```bash
# Clone the repository
git clone https://github.com/cfdude/super-shell-mcp.git
cd super-shell-mcp

# Install dependencies
npm install

# Build the project
npm run build
```

## Usage

### For Claude Desktop Extension Users (.dxt)

If you installed the `.dxt` extension (Option 1), no further configuration is needed:

- ✅ **Automatic startup** when Claude Desktop launches
- ✅ **Platform detection** with a platform-specific command policy
- ✅ **Built-in security** with argument allowlists and human approval for risky commands

### For Manual Installation Users

If you installed manually (Option 2 or 3), you'll need to configure Claude Desktop or your MCP client:

#### Starting the Server Manually

```bash
npm start
```

Or directly:

```bash
node build/index.js
```

#### Manual Configuration for MCP Clients

For manual installations, both Roo Code and Claude Desktop use a similar configuration format for MCP servers:

##### Using NPX (Recommended for Manual Setup)

The easiest way to use Super Shell MCP is with NPX, which automatically installs and runs the package from npm without requiring manual setup. The package is available on NPM at [https://www.npmjs.com/package/super-shell-mcp](https://www.npmjs.com/package/super-shell-mcp).

##### Roo Code Configuration with NPX

```json
"super-shell": {
  "command": "npx",
  "args": [
    "-y",
    "super-shell-mcp"
  ],
  "alwaysAllow": [],
  "disabled": false
}
```

##### Claude Desktop Configuration with NPX

```json
"super-shell": {
  "command": "npx",
  "args": [
    "-y",
    "super-shell-mcp"
  ],
  "alwaysAllow": false,
  "disabled": false
}
```

#### Option 2: Using Local Installation

If you prefer to use a local installation, add the following to your Roo Code MCP settings configuration file (located at `~/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/cline_mcp_settings.json`):

```json
"super-shell": {
  "command": "node",
  "args": [
    "/path/to/super-shell-mcp/build/index.js"
  ],
  "alwaysAllow": [],
  "disabled": false
}
```

Windows 11 example:
```json
"super-shell": {
  "command": "C:\\Program Files\\nodejs\\node.exe",
  "args": [
    "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
    "-y",
    "super-shell-mcp",
    "C:\\Users\\username"
  ],
  "alwaysAllow": [],
  "disabled": false
}
```

#### Claude Desktop Configuration

Add the following to your Claude Desktop configuration file (located at `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
"super-shell": {
  "command": "node",
  "args": [
    "/path/to/super-shell-mcp/build/index.js"
  ],
  "alwaysAllow": false,
  "disabled": false
}
```
For Windows users, the configuration file is typically located at `%APPDATA%\Claude\claude_desktop_config.json`.

### Platform-Specific Configuration

#### Windows
- Programs are resolved from `%SystemRoot%\System32` only (default `C:\Windows\System32`), as `.exe` files
- Configuration paths:
  - Roo Code: `%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\settings\cline_mcp_settings.json`
  - Claude Desktop: `%APPDATA%\Claude\claude_desktop_config.json`

#### macOS
- Programs are resolved from `/bin`, `/usr/bin`, `/usr/sbin` and `/sbin` only
- Configuration paths:
  - Roo Code: `~/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/cline_mcp_settings.json`
  - Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json`

#### Linux
- Programs are resolved from `/bin`, `/usr/bin`, `/usr/sbin` and `/sbin` only
- Configuration paths:
  - Roo Code: `~/.config/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/cline_mcp_settings.json`
  - Claude Desktop: `~/.config/Claude/claude_desktop_config.json`

### Environment Variables

- `SUPER_SHELL_COMMAND_TIMEOUT`: optional override (milliseconds) for the default 30s command timeout.
- `SUPER_SHELL_NATIVE_APPROVAL`: `off`, `0`, `false` or `no` (any case, surrounding spaces ignored) turns the system approval dialog off. Any other value leaves it on and logs a warning at startup. Nothing turns an approval channel on.

Removed in 3.0.0. If any of these is set, **the server refuses to start** and says why. Remove them from your configuration:

- `SUPER_SHELL_USE_SHELL`
- `SUPER_SHELL_ENABLE_SHELL`
- `CUSTOM_SHELL`
- `SUPER_SHELL_SHELL_PATH`

Replace `/path/to/super-shell-mcp` with the actual path where you cloned the repository.

> **Note**:
> - For Roo Code: Setting `alwaysAllow` to an empty array `[]` is recommended for security reasons, as it will prompt for approval before executing any commands. If you want to allow specific commands without prompting, you can add their names to the array, for example: `"alwaysAllow": ["get_policy", "get_platform_info"]`.
> - For Claude Desktop: Setting `alwaysAllow` to `false` is recommended for security reasons. Claude Desktop uses a boolean value instead of an array, where `false` means all commands require approval and `true` means all commands are allowed without prompting.
>
> **Important**: The `alwaysAllow` parameter is processed by the MCP client (Roo Code or Claude Desktop), not by the Super Shell MCP server itself. It controls whether the client asks before calling a tool at all. It is separate from the server's own approval step for `requires_approval` commands, which always asks through MCP elicitation (see [Approval](#approval)).

### Available Tools
The server exposes three MCP tools. None of them can change the policy.

#### `get_platform_info`

Read-only. Reports the platform and confirms that commands never run through a shell.

```json
{}
```

#### `get_policy`

Read-only. Returns the effective policy: every command, its security level, the arguments it accepts, and the trusted program directories. `"args": null` means the command accepts no arguments.

```json
{}
```

#### `execute_command`

Runs a command from the policy. `command` must be a bare name such as `ls`; a path like `/bin/ls` or `./ls` is refused. Each entry in `args` is passed to the program as-is.

```json
{
  "command": "ls",
  "args": ["-la"]
}
```

Commands run in the directory the server was started in, and no option changes it. Claude Desktop on macOS starts the extension in `/`, so `package.json` there means `/package.json`. Use full paths. With no shell, `~` and `$HOME` are not expanded.

A command that exits with a non-zero status is reported as an error that keeps its exit code, stdout and stderr. Output over 1 MiB, or a run longer than the timeout, stops the command.

## Command Policy

The policy is built into the server, chosen by platform at startup, and fixed for the life of the process. Every request is checked in this order, and the first failure refuses it:

1. **Bare name.** No `/`, `\`, `:` or NUL, and not empty.
2. **In the policy.** Unknown commands are refused.
3. **Not forbidden.**
4. **Arguments allowed.** Every flag must be on the command's list. Short flags may be combined only if every letter is allowed (`-la`). A value-taking flag's value must match its pattern (`-n 5`, `-n5`). Long options must match exactly. `--` ends option parsing. GNU-style permutation is accounted for, so a flag after an operand is still checked. A command without an argument list accepts no arguments. `head` and `tail` refuse operands starting with `+`. **A disallowed argument is refused outright. It is never sent for approval.**
5. **No special files** (macOS/Linux). An operand that exists and is a device, FIFO or socket, directly or through a link, is refused. The operand is checked exactly as the program will open it, and checked again right before the program starts. A path that doesn't exist is passed through, and the program reports it. `echo` is exempt because its operands are text.
6. **Program resolved.** The name is looked up only in the trusted system directories (`/bin`, `/usr/bin`, `/usr/sbin`, `/sbin`, or `%SystemRoot%\System32` on Windows). On macOS and Linux, the resolved file and every directory above it must be owned by root (uid 0) and must not be world-writable. It may be group-writable only if its group is gid 0. User-owned locations such as `/usr/local/bin` or `/opt/homebrew/bin` are never used.
7. **Capacity.** At most 4 commands run at once, counting those waiting for approval. Further calls are refused, not queued.
8. **Approved, if required.** See [Approval](#approval).

The program then runs with no shell, a minimal constructed environment (`PATH` set to the trusted directories), stdin closed, a timeout and an output limit. On macOS and Linux each command runs in its own process group, and the group is killed on a timeout or output overflow. It is also killed when the server stops gracefully: a normal exit, SIGINT, SIGTERM or SIGHUP, or the client closing the connection. If the server itself is killed with SIGKILL, it gets no chance to clean up, so a running command can outlive it until that command finishes on its own.

### Approval

A `requires_approval` command runs only after a human approves it. The server asks in one of two ways, and never both:

1. **The client's own prompt**, if the client declared form-mode MCP **`elicitation`** (Claude Code does). Tick "Run this command" and accept.
2. **Otherwise, a system dialog** on macOS and Windows. Claude Desktop doesn't declare elicitation for local servers, so this is how approval works there. The server shows the dialog itself, so nothing the model can call can answer it. Click **Approve** to run the command. **Deny**, Escape, closing the dialog, or 10 minutes with no answer all refuse. The title names the client and numbers each dialog. Only one super-shell-mcp dialog is on screen at a time, even across several servers. After a dialog closes, the next waits 1.5 seconds. A request identical to one already waiting is refused, and after 3 denials or unanswered dialogs within 5 minutes the dialog is refused for 5 minutes.

On Linux with a client that has no elicitation, or with `SUPER_SHELL_NATIVE_APPROVAL` set to `off`, `0`, `false` or `no` (any case), approval-gated commands are refused; safe commands still work. Any other value leaves the dialog on and logs a warning at startup.

Either way, the prompt shows the exact program path, the working directory, and each argument on its own numbered line with its length. Non-printable characters, characters that Markdown or HTML would interpret, runs of two or more spaces, and leading or trailing spaces are shown as `\uXXXX` escapes. A backslash before a letter or digit is shown as it is, so Windows paths stay readable. A prompt over 8000 characters is refused rather than truncated. The system dialog, which can't scroll, refuses anything over 1500 characters or 30 lines (word-wrapped at 45 characters), and any single argument over 300 characters as shown. A decline, cancel, error or timeout refuses and nothing runs. If the client cancels or times out the tool call while you are being asked (Claude Desktop gives up after 4 minutes), the prompt is withdrawn and the command is not run, even if Approve is clicked afterwards; a command already running is killed. The model has no tool for approving anything, and `sampling` is never treated as approval.

## Default Commands

Use `get_policy` for the full argument lists. Recursion is not allowed for any default command.

### macOS / Linux

| Command | Level | Allowed flags (operands are allowed unless noted) |
|---|---|---|
| `echo` | Safe | `-n` |
| `ls` | Safe | `-1 -A -F -a -d -h -l -r -t` (no `-R`) |
| `pwd` | Safe | none, no operands |
| `wc` | Safe | `-l -w -c -m` |
| `cat` | Requires approval | `-n -b -s` |
| `head` | Requires approval | `-n N`, `-c N` (no `+` operands) |
| `tail` | Requires approval | `-n N`, `-c N` (no follow mode, no `+` operands) |
| `grep` | Requires approval | `-i -n -v -c -l -L -w -x -E -F -h -H -o -q -s`, `-A/-B/-C/-m N`, `-e PATTERN` (no `-r`, `-R`, `-d`, `-f`) |
| `mv` | Requires approval | `-n -v` |
| `cp` | Requires approval | `-n -p -v` (no recursion) |
| `mkdir` | Requires approval | `-p -v` |
| `touch` | Requires approval | `-c` |
| `chmod`, `chown` | Requires approval | none (no recursion) |
| `rm`, `sudo` | Forbidden | |

`cat`, `head`, `tail` and `grep` need approval because they can print any file you can read. `find` is not in the policy: its `-exec`, `-delete` and similar actions make it a general way to run other programs.

### Windows

Only real executables in `System32` are offered. cmd.exe builtins (`dir`, `type`, `cd`, `ver`, `echo`, `copy`, `move`, `rename`, `mkdir`, `rmdir`) can't run without a shell, so they are not available. Flags accept `/` or `-` and are case-insensitive.

Windows passes a program one command line, which the program re-parses itself, so Windows arguments are restricted further. No argument may contain a double quote, whitespace, a doubled backslash (UNC `\\server\share`, `\\?\` and `\\.\` paths) or an `\??\` prefix. Operands may not contain `/`, and flags may not contain a second `/`. Operands naming a reserved device (`CON`, `NUL`, `COM1`, `LPT1`, `nul.txt`, ...) are refused. As a result, Windows paths with spaces can't be passed.

| Command | Level | Allowed flags |
|---|---|---|
| `where` | Safe | `/Q /F /T` (no `/R`) |
| `whoami` | Safe | `/USER /GROUPS /PRIV /ALL /UPN /FQDN /LOGONID`, no operands |
| `hostname` | Safe | none, no operands |
| `findstr` | Requires approval | `/B /E /L /R /I /X /V /N /M /O`, `/C:string` (no `/S`, `/F:`, `/G:`, `/D:`) |
| `attrib` | Requires approval | `+R -R +A -A` (no `/S`) |
| `del`, `erase`, `format`, `runas` | Forbidden | |

## Security Considerations

- Commands run with the permissions of the user running the MCP server.
- Commands never run through a shell.
- The policy is fixed at startup. There is no tool or API to change it at runtime. To change it, you change the source and rebuild.
- There is no path confinement yet, so an approved reader can read any file the user can read. Approve accordingly.
- See [SECURITY.md](SECURITY.md) for how to report a vulnerability and for the known limits.

## Upgrading to 3.0

- **Removed tools:** `get_whitelist` (use `get_policy`), `add_to_whitelist`, `update_security_level`, `remove_from_whitelist`, `get_pending_commands`, `approve_command`, `deny_command`.
- **Removed shell mode:** `SUPER_SHELL_USE_SHELL`, `SUPER_SHELL_ENABLE_SHELL`, `CUSTOM_SHELL` and `SUPER_SHELL_SHELL_PATH` now stop the server at startup. Delete them from your client configuration.
- **Approval now asks a human directly.** Commands that used to be queued are now asked about in your client's prompt or, on macOS and Windows when the client can't ask, in a system dialog. Otherwise they are refused.
- **Stricter defaults:** `find`, `cd` and the Windows cmd builtins are gone. `cat`, `head`, `tail`, `grep` and `findstr` now need approval. Every command has an argument allowlist.
- **Commands must be bare names.** `/bin/ls` is refused; use `ls`.

## NPM Package Information

Super Shell MCP is available as an npm package at [https://www.npmjs.com/package/super-shell-mcp](https://www.npmjs.com/package/super-shell-mcp).

### Benefits of Using NPX

Using the NPX method (as shown in Option 1 of the Configuration section) offers several advantages:

1. **No Manual Setup**: No need to clone the repository, install dependencies, or build the project
2. **Automatic Updates**: Always uses the latest published version
3. **Cross-Platform Compatibility**: Works the same way on Windows, macOS, and Linux
4. **Simplified Configuration**: Shorter configuration with no absolute paths
5. **Reduced Maintenance**: No local files to manage or update

### Using from GitHub

If you prefer to use the latest development version directly from GitHub:

```json
"super-shell": {
  "command": "npx",
  "args": [
    "-y",
    "github:cfdude/super-shell-mcp"
  ],
  "alwaysAllow": [],  // For Roo Code
  "disabled": false
}
```

### Publishing Your Own Version

If you want to publish your own modified version to npm:

1. Update the package.json with your details
2. Ensure the "bin" field is properly configured:
   ```json
   "bin": {
     "super-shell-mcp": "./build/index.js"
   }
   ```
3. Publish to npm:
   ```bash
   npm publish
   ```

## NPX Best Practices

For optimal integration with MCP clients using NPX, this project follows these best practices:

1. **Executable Entry Point**: The main file includes a shebang line (`#!/usr/bin/env node`) and is made executable during build.

2. **Package Configuration**:
   - `"type": "module"` - Ensures ES Modules are used
   - `"bin"` field - Maps the command name to the entry point
   - `"files"` field - Specifies which files to include when publishing
   - `"prepare"` script - Ensures compilation happens on install

3. **TypeScript Configuration**:
   - `"module": "NodeNext"` - Proper ES Modules support
   - `"moduleResolution": "NodeNext"` - Consistent with ES Modules

4. **Automatic Installation and Execution**:
   - The MCP client configuration uses `npx -y` to automatically install and run the package
   - No terminal window is tied up as the process runs in the background

5. **Publishing Process**:
   ```bash
   # Update version in package.json
   npm version patch  # or minor/major as appropriate
   
   # Build and publish
   npm publish
   ```

These practices ensure the MCP server can be started automatically by the MCP client without requiring a separate terminal window, improving user experience and operational efficiency.

## Troubleshooting

### Cross-Platform Issues

#### Windows-Specific Issues

1. **Path Separators**
   - **Issue**: Windows uses backslashes (`\`) in paths, which need to be escaped in JSON
   - **Solution**: Use double backslashes (`\\`) in JSON configuration files, e.g., `C:\\Program Files\\nodejs\\node.exe`

2. **Command Not Found**
   - **Issue**: Windows doesn't have Unix commands like `ls`, `grep`, etc.
   - **Solution**: Use the Windows commands in the policy (`where`, `findstr`). cmd.exe builtins such as `dir` and `type` are not available, because they need a shell

#### macOS/Linux-Specific Issues

1. **Program not found or refused**
   - **Issue**: `Program 'x' was not found in the trusted directories`, or a refusal that names an owner or a writable directory
   - **Solution**: The program must sit in `/bin`, `/usr/bin`, `/usr/sbin` or `/sbin`, and that location must be root-owned and not writable by others. Programs installed under `/usr/local/bin` or `/opt/homebrew/bin` are not used.

### General Troubleshooting

1. **Server exits at startup saying shell execution was removed**
   - **Issue**: A removed shell variable is still set in your MCP configuration
   - **Solution**: Delete `SUPER_SHELL_USE_SHELL`, `SUPER_SHELL_ENABLE_SHELL`, `CUSTOM_SHELL` and `SUPER_SHELL_SHELL_PATH` from the server's `env`

2. **Command Execution Timeout**
   - **Issue**: Commands taking too long and timing out
   - **Solution**: Set `SUPER_SHELL_COMMAND_TIMEOUT` (milliseconds)

3. **"requires approval, and no approval channel is available"**
   - **Issue**: Your MCP client can't ask you, and no system dialog is available (Linux, a headless session, or `SUPER_SHELL_NATIVE_APPROVAL=off`, `0`, `false` or `no`)
   - **Solution**: Use a client that supports MCP form elicitation, or run the server on macOS or Windows in a desktop session. Safe commands still work.

4. **"Argument ... is not permitted"**
   - **Issue**: A flag or operand isn't on that command's allowlist
   - **Solution**: Check `get_policy` for what the command accepts

### Logging System

The server includes a comprehensive logging system that writes logs to a file for easier debugging and monitoring:

1. **Log File Location**
   - Default: `logs/super-shell-mcp.log` in the server's directory
   - The logs directory is created automatically and tracked by Git (with a .gitkeep file)
   - Log files themselves are excluded from Git via .gitignore
   - Contains detailed information about server operations, command execution, and refusals

2. **Log Levels**
   - **INFO**: General operational information
   - **DEBUG**: Detailed debugging information
   - **ERROR**: Error conditions and exceptions

3. **Viewing Logs**
   - Use standard file viewing commands to check logs:
     ```bash
     # View the entire log
     cat logs/super-shell-mcp.log
     
     # Follow log updates in real-time
     tail -f logs/super-shell-mcp.log
     ```

4. **Log Content**
   - Server startup and configuration
   - Command execution requests and results
   - Refusals and their reasons
   - Error conditions and troubleshooting information

## Known Issues

### Android Studio Otter 2 Feature Drop Compatibility

**Affected Version**: Android Studio Otter 2 Feature Drop | 2025.2.2 Canary 3 (Build #AI-252.25557.131.2522.14357309)

**Issue**: Android Studio's MCP client implementation incorrectly serializes array parameters as strings when calling the `execute_command` tool. This causes commands with arguments to fail with the error:

```
Error: Expected array, received string
```

**Example**:
```javascript
// This fails in Android Studio Otter 2
execute_command(
  command = "ls",
  args = ["-l", "."]  // Sent as string '["-l", "."]' instead of array
)
```

**Root Cause**: This is a bug in Android Studio's MCP client, not in super-shell-mcp. The server correctly defines `args` as type `array` in its schema, and the issue has been verified to work correctly with:
- Claude Desktop
- Official MCP SDK clients
- Other MCP-compatible tools

**Status**: This is an Android Studio bug. The super-shell-mcp server implements the MCP specification correctly.

**Workaround**: None currently available. Users experiencing this issue should report it to the Android Studio/JetBrains team.

**References**:
- Issue reported: [#20](https://github.com/cfdude/super-shell-mcp/issues/20)
- Related documentation: [Android Studio Gemini MCP Integration](https://developer.android.com/studio/gemini/add-mcp-server)

## License

This MCP server is licensed under the MIT License. This means you are free to use, modify, and distribute the software, subject to the terms and conditions of the MIT License. For more details, please see the LICENSE file in the project repository.
