# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting:

https://github.com/cfdude/super-shell-mcp/security/advisories/new

Include the version, platform, the MCP client you used, and the smallest request that reproduces the problem. Please don't open a public issue for a vulnerability.

## Supported versions

| Version | Supported |
|---|---|
| 3.x | Yes |
| 2.x and earlier | No. 2.0.15 and earlier are affected by GHSA-9rq7-22jx-rx4w and GHSA-wfc9-5qhq-qp6m; upgrade to 3.x |

## Security model

- **No shell.** Programs are started directly with an argument vector. Nothing in a request is interpreted by a shell.
- **Immutable policy.** The command policy is built into the server, selected by platform at startup and frozen. No MCP tool can change it, and no tool can approve a command.
- **Argument allowlists.** Every command declares the flags and operands it accepts. Anything else is refused outright and is never escalated to approval. A command with no argument list accepts no arguments.
- **Trusted program resolution.** A command must be a bare name. It is resolved only in fixed system directories, never via `PATH`. On macOS and Linux, the resolved file and every directory above it must be owned by root, must not be world-writable, and must not be group-writable unless the group is root's. This is checked on every request and again after approval.
- **Human approval, through a channel the model can't drive.** `requires_approval` commands run only after a human explicitly approves. If the client declared form-mode `elicitation`, the server asks through it. Otherwise, on macOS and Windows, the server shows a system dialog itself (`/usr/bin/osascript`, or `System32\WindowsPowerShell\v1.0\powershell.exe`, at fixed paths), with the prompt passed as data, never as script. Deny is the default and cancel button, and only an exact Approve result counts. Otherwise the command is refused. A url-only `elicitation` client is not sent a form. Every other outcome refuses: no channel, decline, cancel, error, unexpected helper output, or no answer within 10 minutes. Only one dialog is shown at a time, and the helper is killed with the server's other children. If the client cancels or times out the tool call (`notifications/cancelled`, or the connection closes), the question is withdrawn: the elicitation is cancelled, a dialog on screen is killed, a queued one is never shown, and an approval that arrives afterwards does not run the command. `sampling` is never treated as approval. `SUPER_SHELL_NATIVE_APPROVAL` set to `off`, `0`, `false` or `no` (any case) turns the dialog off; any other value leaves it on and logs a warning. Nothing turns any approval channel on.
- **Why a system dialog and not MCP Apps or the client's tool permission.** Claude Desktop 4.4212.0 declares no `elicitation` for local servers (only the `io.modelcontextprotocol/ui` extension), and declares `elicitation: {url: {}}` (URL mode only) on its other MCP paths. An "Approve" button inside an MCP App reaches the server as an ordinary tool call, which the server can't tell apart from the model calling it. A client's per-tool permission prompt can't be verified by the server, and may be set to "always allow".
- **No special files.** On macOS and Linux, any argument that exists and resolves (through links) to a device, FIFO or socket is refused, for every default command except `echo`. Flag-shaped arguments and a lone `-` are judged too, because BSD tools stop parsing options at the first operand and open a file named `-`. An argument that can't be checked (any error but "no such file") is refused. The operand is checked unnormalized, relative to the program's working directory, exactly as the program will open it. It is checked again immediately before the program starts.
- **Bounded execution.** The environment is constructed, not inherited, and stdin is closed. Each run has a timeout and an output limit. On macOS and Linux each child leads its own process group and session, with no controlling terminal. The whole group is killed on a timeout, on output overflow, when the client cancels the tool call, and whenever the server exits or receives SIGINT, SIGTERM or SIGHUP, or its transport closes.
- **Bounded concurrency.** At most 4 commands are in flight at once, including any awaiting approval. Further calls are refused, not queued.
- **Reviewable prompts.** The approval prompt lists each argument on its own numbered line with its length. Everything outside printable ASCII, every character Markdown or HTML would interpret, every space in a run of two or more, and a leading or trailing space, is shown as a visible `\uXXXX` escape. A prompt over 8000 characters is refused, never truncated. The system dialog can't scroll, so it refuses any prompt over 1500 characters or 30 lines, counting lines as they word-wrap at a pessimistic 45 characters (words that can't share a line each take their own). It also refuses any single argument over 300 characters as shown, escapes included.

## Known limits

These are real limits of 3.0. They are listed so nobody assumes a guarantee that doesn't exist.

- **No path confinement yet.** Commands can name any path the server's user can reach. Once approved, a reader (`cat`, `head`, `tail`, `grep`, `findstr`) can read any file that user can read. A write command (`mv`, `cp`, `chmod`, ...) can change any file that user can change. Read the approval prompt before you accept it. Safe commands such as `ls` and `wc` reveal metadata (names, sizes, counts) for any reachable path without approval.
- **Future path confinement must fail closed.** When path confinement is added, an operand that can't be fully resolved (for example a dangling symbolic link, or a path whose final component doesn't exist yet) must be judged by where it *would* resolve, or refused. It must never be judged as in scope by default.
- **Trusted directories are only as trustworthy as root or an administrator.** Anyone who can write to `/bin`, `/usr/bin`, `/usr/sbin`, `/sbin` or `System32` can change what a command runs. The ownership and mode checks catch user-writable locations, not a compromised administrator.
- **Time-of-check to time-of-use.** Resolution is re-checked after approval, but a privileged actor can still swap a file between the final check and the moment the program starts. The special-file check is repeated immediately before the program starts, but a file replaced in the instant between that check and the program opening it is not caught. Timeouts and output limits still bound what such a swap can do.
- **A server killed with SIGKILL can't clean up.** Children are killed on every graceful stop and on SIGINT, SIGTERM and SIGHUP. A SIGKILL of the server process skips all cleanup, so a command that was running keeps running until it finishes on its own. Its timeout no longer applies.
- **Process groups bound only cooperative children.** Killing the process group stops a command and anything it starts, unless a descendant deliberately leaves the group. No default command starts other programs.
- **Windows assumptions.** On Windows, programs are taken from `%SystemRoot%\System32` (default `C:\Windows\System32`), read from the server's environment at startup. The POSIX ownership and mode checks are not applied on Windows, and no equivalent ACL check exists yet. The Windows code paths are not exercised in CI.
- **Windows arguments can't contain spaces or double quotes.** Windows hands a program a single command line, which the program re-parses with its own rules. Any argument containing a double quote or whitespace is refused so the checked arguments are the ones the program sees. As a result, Windows paths with spaces (for example under `C:\Program Files`) can't be passed. For the same reason, Windows operands may not contain `/`, flags may not contain a second `/`, and UNC, device and NT-namespace paths and reserved device names (`CON`, `NUL`, `COM1`, ...) are refused. The special-file check and process groups are POSIX-only. On Windows a timeout kills only the program itself.
- **Allowlists are judgement, not proof.** Each default command's flags were reviewed for program execution, file reading beyond named operands, and recursion. Platform implementations differ, and a facility nobody noticed would get past that review. The default set is kept small enough to audit by hand for that reason.
- **The working directory is the server's own.** Relative operands resolve against the directory the server was started in.
- **Anything that can click can approve the system dialog.** The dialog stops the model, which has no tool that answers it. It does not stop software that can send input events as the user: an app with macOS Accessibility permission, another automation tool, or a computer-use agent controlling the screen. Don't let such a tool run unattended alongside this server.
- **The Windows dialog is untested.** The Windows approval dialog has only been tested with mocks and has never run on Windows. If it fails, approval-gated commands are refused there.
- **Approval quality depends on the client.** The prompt escapes control and bidirectional characters, but how the client renders it, and whether a human actually reads it, is outside this server's control.
