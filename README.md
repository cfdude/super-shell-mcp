[![MseeP.ai Security Assessment Badge](https://mseep.net/pr/cfdude-super-shell-mcp-badge.png)](https://mseep.ai/app/cfdude-super-shell-mcp)

# Super Shell MCP Server

An MCP (Model Context Protocol) server that runs a fixed set of commands on Windows, macOS and Linux. Programs run directly, never through a shell, and only with the arguments their policy allows. Commands that change files or print what's in them run only after a person approves them. Safe commands such as `ls` and `wc` run without approval, and they can show file names, sizes and counts for any path the server's user can reach.

> **3.0.0 is a breaking security release.** Shell execution and the tools that edited the policy or approved commands are gone, and the server won't start if a removed shell variable is still set. Versions 2.0.15 and earlier are affected by published advisories. See [Upgrading to 3.0](#upgrading-to-30) and [SECURITY.md](SECURITY.md).

## Contents

- [Install](#install)
- [Usage](#usage)
- [Approval](#approval)
- [Command policy](#command-policy)
- [Environment variables](#environment-variables)
- [Security](#security)
- [Upgrading to 3.0](#upgrading-to-30)
- [Troubleshooting](#troubleshooting)
- [Logging](#logging)
- [Development](#development)
- [License](#license)

## Install

### Claude Desktop extension (.mcpb)

1. Download the `.mcpb` file attached to a 3.x [GitHub release](https://github.com/cfdude/super-shell-mcp/releases). It's a release asset, not a file in this repository.
2. In Claude Desktop, go to **Settings** > **Desktop app**, select **Manage** next to **Extensions**, and drag the file onto that page.

No other configuration is needed. Claude Desktop starts the server when it launches.

This is a Claude Desktop extension, not a Claude plugin. Don't use **Upload a plugin**: Claude chat ignores a local MCP server inside a plugin.

> ⚠️ Any `.dxt` or `.mcpb` built before 3.0.0, including the `.dxt` that used to be committed to this repository, bundles the vulnerable 2.0.x code. Remove it from Claude Desktop and install a 3.x package.

To update an installed extension, the new `.mcpb` must have a higher version number. To reinstall the same version, uninstall the extension first, then install the file again.

### npx

The package is on npm as [`super-shell-mcp`](https://www.npmjs.com/package/super-shell-mcp). With npx there's nothing to clone or build; your MCP client runs it with `npx -y super-shell-mcp@3`, as shown in [Client configuration](#client-configuration). Without a version, npx runs any copy of `super-shell-mcp` already installed in the current project or a parent directory before it fetches one from npm, so you may get an old version. Put the version in the specifier, `npx -y super-shell-mcp@3` (or `@latest`), to be sure you run 3.x.

### Manual install

```bash
# Clone the repository
git clone https://github.com/cfdude/super-shell-mcp.git
cd super-shell-mcp

# Install dependencies
npm install

# Build the project
npm run build
```

Then point your client at `build/index.js`, or start it yourself with `npm start` (or `node build/index.js`).

### Client configuration

Claude Desktop reads `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Using npx:

```json
{
  "mcpServers": {
    "super-shell": {
      "command": "npx",
      "args": ["-y", "super-shell-mcp@3"]
    }
  }
}
```

Using a manual install, replace `/path/to/super-shell-mcp` with where you cloned it:

```json
{
  "mcpServers": {
    "super-shell": {
      "command": "node",
      "args": ["/path/to/super-shell-mcp/build/index.js"]
    }
  }
}
```

On Windows, backslashes in JSON must be doubled:

```json
{
  "mcpServers": {
    "super-shell": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\path\\to\\super-shell-mcp\\build\\index.js"]
    }
  }
}
```

For Claude Code:

```bash
claude mcp add super-shell -- npx -y super-shell-mcp@3
```

Other clients, such as Roo Code and Cline, use the same `command` and `args`. A client setting like `alwaysAllow` only controls whether the client asks before calling a tool. It's separate from the server's own approval step, which still applies (see [Approval](#approval)).

## Usage

The server has three tools. None of them can change the policy.

### `get_platform_info`

Read-only. Reports the platform and confirms that commands never run through a shell.

```json
{}
```

### `get_policy`

Read-only. Returns every command, its security level, the arguments it accepts, and the trusted program directories. `"args": null` means the command accepts no arguments.

```json
{}
```

### `execute_command`

Runs a command from the policy. `command` must be a bare name such as `ls`; a path like `/bin/ls` or `./ls` is refused. Each entry in `args` goes to the program exactly as written.

```json
{
  "command": "ls",
  "args": ["-la"]
}
```

Commands run in the directory the server was started in, and there's no option to change it. Claude Desktop on macOS starts the server in `/`, so `package.json` there means `/package.json`. Use full paths. There's no shell, so `~` and `$HOME` are not expanded, and neither are pipes, redirection, globs or `$(...)`.

A command that exits with a non-zero status comes back as an error with its exit code, stdout and stderr. A command is stopped if its output goes over 1 MiB or it runs longer than the timeout (30 seconds by default).

## Approval

A `requires_approval` command runs only after a person approves it. The server picks one way to ask, never both:

1. **The client's own prompt**, if the client declared form-mode MCP `elicitation` (Claude Code does). Tick "Run this command" and accept.
2. **Otherwise, a system dialog** on macOS and Windows. Claude Desktop doesn't declare elicitation for local servers, so this is how approval works there. The server shows the dialog itself, so the model has no tool that can answer it.
3. **Otherwise, the command is refused.** Linux has no dialog, so on Linux a client without elicitation can only run safe commands.

Once the server has asked, that answer stands. A declined prompt never falls through to the dialog.

**What you see.** The prompt shows the exact program path, the working directory, and each argument on its own numbered line with its length. Characters that could hide or fake text (non-printable characters, Markdown and HTML characters, runs of spaces, leading or trailing spaces) are shown as `\uXXXX` escapes. A backslash before a letter or digit is shown as it is, so Windows paths stay readable. The dialog title names the client and numbers each dialog.

**The buttons.** On macOS the dialog has **Deny** and **Approve**, and Deny is the default. On Windows it has **Yes** and **No**, and No is the default. Only Approve (or Yes) runs the command. Deny, No, Escape and closing the dialog all refuse.

**If nobody answers.** When the client cancels the tool call, the dialog closes and the command doesn't run, even if Approve is clicked afterwards. Claude Desktop cancels after 4 minutes. The server's own limit is 10 minutes, and no answer by then is a refusal. A command that was already running when the call is cancelled is killed.

**Turning the dialog off.** Set `SUPER_SHELL_NATIVE_APPROVAL=off` (or `0`, `false`, `no`, in any case). Approval-gated commands are then refused unless the client supports elicitation. Nothing turns an approval channel on.

**Limits on the dialog:**

- Only one super-shell-mcp dialog is on screen at a time, even across several servers, and the next one waits 1.5 seconds after the last closes, whichever server showed it.
- A request identical to one already waiting is refused.
- After 3 denied or unanswered dialogs within 5 minutes, the dialog is refused for 5 minutes.
- A prompt over 8000 characters is refused, not cut off. The dialog can't scroll, so it also refuses anything over 1500 characters or 30 lines, or any single argument over 300 characters as shown.

## Command policy

The policy is built into the server, picked by platform at startup, and fixed while the server runs. Each request is checked in this order, and the first failure refuses it:

1. **Bare name.** No `/`, `\`, `:` or NUL, and not empty.
2. **In the policy.** Unknown commands are refused.
3. **Not forbidden.**
4. **Arguments allowed.** Every flag must be on the command's list. Short flags can be combined only if every letter is allowed (`-la`). A flag that takes a value must get one that matches its pattern (`-n 5`, `-n5`). Long options must match exactly. `--` ends option parsing. A flag after an operand is still checked, because GNU tools read it as a flag. A command without an argument list accepts no arguments. `head` and `tail` refuse operands starting with `+`. **A disallowed argument is refused outright. It is never sent for approval.**
5. **No special files** (macOS and Linux). An operand that exists and is a device, FIFO or socket, directly or through a link, is refused. It's checked exactly as the program will open it, and again right before the program starts. A path that doesn't exist is passed through for the program to report. `echo` is exempt because its operands are text.
6. **Program found in a trusted directory.** The name is looked up only in `/bin`, `/usr/bin`, `/usr/sbin` and `/sbin`, or `%SystemRoot%\System32` on Windows, never via `PATH`. On macOS and Linux, the file and every directory above it must be owned by root and not world-writable, and group-writable only if the group is root's. `/usr/local/bin` and `/opt/homebrew/bin` are never used.
7. **Capacity.** At most 4 commands run at once, counting those waiting for approval. Further calls are refused, not queued.
8. **Approved, if required.** See [Approval](#approval).

The program then runs with no shell, a minimal environment built by the server (`PATH` set to the trusted directories), stdin closed, a timeout and an output limit. On macOS and Linux each command runs in its own process group, and the group is killed on a timeout, on output overflow, or when the server stops.

### Default commands

Run `get_policy` for the full argument lists. No default command allows recursion.

#### macOS and Linux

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

`cat`, `head`, `tail` and `grep` need approval because they can print any file you can read. `find` isn't in the policy: `-exec`, `-delete` and similar actions make it a way to run other programs.

#### Windows

Only real executables in `System32` are offered. cmd.exe builtins (`dir`, `type`, `cd`, `ver`, `echo`, `copy`, `move`, `rename`, `mkdir`, `rmdir`) can't run without a shell, so they aren't available. Flags accept `/` or `-` and are case-insensitive.

Windows hands a program one command line, which the program splits up itself, so Windows arguments are restricted further. No argument may contain a double quote, whitespace, a doubled backslash (UNC `\\server\share`, `\\?\` and `\\.\` paths) or an `\??\` prefix. Operands may not contain `/`, and flags may not contain a second `/`. Operands naming a reserved device (`CON`, `NUL`, `COM1`, `LPT1`, `nul.txt`, ...) are refused. This means Windows paths with spaces can't be passed.

| Command | Level | Allowed flags |
|---|---|---|
| `where` | Safe | `/Q /F /T` (no `/R`) |
| `whoami` | Safe | `/USER /GROUPS /PRIV /ALL /UPN /FQDN /LOGONID`, no operands |
| `hostname` | Safe | none, no operands |
| `findstr` | Requires approval | `/B /E /L /R /I /X /V /N /M /O`, `/C:string` (no `/S`, `/F:`, `/G:`, `/D:`) |
| `attrib` | Requires approval | `+R -R +A -A` (no `/S`) |
| `del`, `erase`, `format`, `runas` | Forbidden | |

## Environment variables

- `SUPER_SHELL_COMMAND_TIMEOUT`: command timeout in milliseconds. The default is 30000 (30 seconds).
- `SUPER_SHELL_NATIVE_APPROVAL`: `off`, `0`, `false` or `no` (any case, surrounding spaces ignored) turns the system approval dialog off. Any other value leaves it on and logs a warning at startup.

Removed in 3.0.0. If any of these is set, **the server refuses to start** and says why:

- `SUPER_SHELL_USE_SHELL`
- `SUPER_SHELL_ENABLE_SHELL`
- `CUSTOM_SHELL`
- `SUPER_SHELL_SHELL_PATH`

## Security

- Commands run with the permissions of the user running the server.
- The policy is fixed. No tool can change it, and the model can't approve its own requests. To change the policy, change the source and rebuild.
- There's no path confinement yet. Once approved, a reader such as `cat` can read any file the user can read, and a write command such as `mv` can change any file the user can change. Read the prompt before you approve it.
- Anything that can click as you can approve the system dialog, including a computer-use agent or an app with macOS Accessibility permission. Don't leave one running unattended next to this server.

[SECURITY.md](SECURITY.md) covers the full security model, the known limits, and how to report a vulnerability privately.

## Upgrading to 3.0

- **Removed tools:** `get_whitelist` (use `get_policy`), `add_to_whitelist`, `update_security_level`, `remove_from_whitelist`, `get_pending_commands`, `approve_command`, `deny_command`.
- **Removed shell mode:** `SUPER_SHELL_USE_SHELL`, `SUPER_SHELL_ENABLE_SHELL`, `CUSTOM_SHELL` and `SUPER_SHELL_SHELL_PATH` now stop the server at startup. Delete them from your client configuration. The `useShell` and `shell` options of `CommandService` now throw.
- **Approval now asks a person directly.** Commands that used to be queued for `approve_command` are now asked about in your client's prompt or, on macOS and Windows when the client can't ask, in a system dialog. Otherwise they are refused.
- **Stricter defaults:** `find`, `cd` and the Windows cmd builtins are gone. `cat`, `head`, `tail`, `grep` and `findstr` now need approval. Every command has an argument allowlist.
- **Commands must be bare names.** `/bin/ls` is refused; use `ls`.
- **Old `.dxt` or `.mcpb` packages:** remove any pre-3.0.0 extension from Claude Desktop and install a 3.x one.

See [CHANGELOG.md](CHANGELOG.md) for the full list.

## Troubleshooting

**The server exits at startup saying shell execution was removed.** A removed shell variable is still set. Delete `SUPER_SHELL_USE_SHELL`, `SUPER_SHELL_ENABLE_SHELL`, `CUSTOM_SHELL` and `SUPER_SHELL_SHELL_PATH` from the server's `env`.

**"requires approval, and no approval channel is available".** Your client can't ask you, and there's no system dialog: you're on Linux, or `SUPER_SHELL_NATIVE_APPROVAL` is off. Use a client that supports MCP form elicitation, or run the server on macOS or Windows. Safe commands still work.

**"Argument ... is not permitted".** A flag or operand isn't on that command's allowlist. Check `get_policy` for what the command accepts.

**A file isn't found, or the wrong one is used.** Relative paths resolve against the server's start directory, which is `/` under Claude Desktop on macOS. Use full paths, and spell out your home directory instead of `~`.

**"Program 'x' was not found in the trusted directories", or a refusal naming an owner or a writable directory** (macOS and Linux). Only root-owned system directories are searched, as described in step 6 of [Command policy](#command-policy). A program you installed under `/usr/local/bin` or `/opt/homebrew/bin` won't be found.

**`ls` or `grep` isn't available on Windows.** Windows has its own policy, with `where` and `findstr` in place of the Unix tools. `dir` and `type` are cmd.exe builtins, not programs, so they can't be offered either.

**A command times out.** Raise `SUPER_SHELL_COMMAND_TIMEOUT` (milliseconds).

**Android Studio Otter 2 fails with "Expected array, received string".** Android Studio sends `args` as a string instead of an array. That's a bug in its MCP client, not in this server; please report it to JetBrains ([#20](https://github.com/cfdude/super-shell-mcp/issues/20)).

## Logging

The server writes to `logs/super-shell-mcp.log`, in a `logs` folder one level above the server's entry script (for a manual install, that's `logs/` in the repository). It prints the full path to stderr at startup. The log records startup, each command request with its arguments, refusals with their reasons, and which approval channel answered.

## Development

```bash
npm test       # builds, then runs the default suite (never shows a dialog)
npm run lint
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the test setup, including the macOS test that shows a real dialog.

## License

MIT. See [LICENSE](LICENSE).
