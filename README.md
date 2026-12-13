# agent-ssh

OpenSSH file and command tools for **omp** and **pi**. Supports POSIX hosts, native Windows PowerShell, and SFTP streaming. MIT-licensed, extracted from oh-my-pi with its original attribution retained.

## Requirements

- OpenSSH `ssh` on PATH, configured keys or an SSH agent, and trusted host keys.
- Bun **1.4.4+** on PATH for the managed worker. Set `AGENT_SSH_BUN` to a different Bun executable if needed.
- Node **22.19+** for Node-based pi. The host process never imports the Bun-only engine.

No omp checkout is required. Published `@oh-my-pi/pi-utils` and `pi-natives` packages provide process management and native helpers. Installation does not start SSH connections.

## Install

```sh
# omp
omp plugin install git:github.com/ObsaSiyo/agent-ssh

# pi
pi install git:github.com/ObsaSiyo/agent-ssh
```

Restart the host after installation. Both package manifests point to the checked-in `dist/extensions.js`; no build step is needed for installation from Git.

For a local checkout:

```sh
git clone https://github.com/ObsaSiyo/agent-ssh.git
cd agent-ssh
npm ci
npm run build
# Explicit one-session loading, without changing installed packages:
omp --no-extensions --extension ./dist/extensions.js
pi -e ./dist/extensions.js
```

## Tools

| Tool                               | Operation                                                          |
| ---------------------------------- | ------------------------------------------------------------------ |
| `ssh_read`                         | Bounded UTF-8/base64 read; checksum only for complete reads        |
| `ssh_write`                        | Write complete content; optional atomic replacement                |
| `ssh_edit`                         | Replace content only when the supplied read checksum still matches |
| `ssh_list`, `ssh_stat`, `ssh_home` | Directory entries, path kind, remote HOME                          |
| `ssh_exec`                         | Execute a command in the remote native login shell                 |
| `ssh_upload`, `ssh_download`       | Bounded-memory SFTP streams with progress                          |

Every tool takes `host`, an OpenSSH alias or hostname. Optional `username`, `port`, and `keyPath` override connection details. `configFile` selects a validated JSON host configuration; relative identity paths in it resolve relative to that file. Otherwise, OpenSSH reads its usual configuration. No passwords or private keys are stored by this package.

Remote paths are absolute: `/home/user/file` or `/C:/Users/user/file`. Local upload/download paths resolve against the tool's current working directory. `ssh_edit` takes the **complete replacement content**, not a patch, plus the checksum from a complete `ssh_read`. Keep the same host and transport for the read and edit.

Tools default to `hostKeyPolicy: "strict"`. Establish trust with OpenSSH first; use `accept-new` only when accepting an unknown key is intended. `ssh-config` delegates policy to OpenSSH. Authentication is noninteractive.

File tools use the shell backend by default, selecting PowerShell on Windows. Set `transport: "sftp"` to avoid command-shell requirements. Upload/download always use SFTP. `ssh_exec` uses native login-shell syntax; it does not translate POSIX commands into PowerShell.

These tools do **not** replace built-in tools or add `ssh://` support to pi's built-in `read`. omp's native SSH URL integration remains separate.

## Failure boundaries

- Cancellation and timeouts propagate to SSH. The default deadline is 30 seconds; tools accept 1–300000 ms. Worker response cleanup has an additional five-second bound.
- Only eligible buffered reads may retry once. Commands, writes and streams are never automatically replayed.
- Worker crashes reject outstanding requests. Cancellation/disconnection **does not undo remote effects**. Inspect remote state before retrying a mutation.
- Reads and command output are capped at 1 MiB; larger files use streaming tools. Client and worker each cap pending requests at 32.
- Guarded edits coordinate cooperating writers with exclusive `.omp-lock` markers. Unrelated writers and hard-link aliases are outside this guarantee. Hard crashes can leave markers; never remove one without investigating the abandoned operation.
- Atomic remote replacement is opt-in and can change identity or metadata. Unsupported servers fail closed. Downloads stage privately in the destination directory before local replacement.
- Host approval behavior still applies. The omp adapter declares read/write/exec approval tiers; pi's own approval controls determine its behavior.

## Development

```sh
npm ci
npm run build
npm run check
npm test
npm run test:client
```

Run `npm run fmt` to format code and `npm run lint:fix` to apply safe lint fixes.
`npm run check` enforces Oxlint, formatting, TypeScript, and feature boundaries in CI.
Formatting uses a 100-column target, tabs displayed as two spaces, double quotes,
semicolons, trailing commas, and preserved multiline objects. Import order is unchanged.
Generated `dist/` bundles and lockfiles are excluded from formatting; lint covers
source, scripts, and tests. Control-character regexes are allowed for SSH protocol
and path validation.

Opt-in live integration, using an existing trusted OpenSSH alias:

```sh
AGENT_SSH_TEST_HOST=linux-host npm run test:live
AGENT_SSH_TEST_HOST=windows-host AGENT_SSH_TEST_PLATFORM=windows npm run test:live
```

Live tests create and remove their own unique remote directory. They never edit existing remote files. Default tests do not establish real-host compatibility.

[Feature documentation](docs/README.md) describes boundaries and guarantees. `src/index.ts` composes the Bun engine and worker; `src/extensions.ts` composes the Node-facing adapter. Features depend on injected contracts, not sibling implementations.

## Maintenance and AI contribution guide

### Architecture rules

| Location            | Responsibility                                                                    |
| ------------------- | --------------------------------------------------------------------------------- |
| `features/<name>/`  | One capability, with focused implementation files and an `index.ts` public barrel |
| `contracts/`        | Shared interfaces, errors, and validated worker protocol schemas                  |
| `utils/`            | Reusable helpers, not feature orchestration                                       |
| `src/index.ts`      | Bun engine and worker dependency composition                                      |
| `src/extensions.ts` | Node-safe host adapter and client composition                                     |
| `src/worker.ts`     | Worker process entry point                                                        |
| `tests/<feature>/`  | Focused behavior tests and owned fixtures                                         |
| `docs/<feature>.md` | Feature behavior, boundaries, and operational guarantees                          |

- Extend an existing feature when the responsibility fits. Create a new feature only for a distinct capability, not for generic helpers.
- Features must not import sibling feature implementations, `src/` composition files, or tests. Inject dependencies through shared contracts; connect implementations at the appropriate entry point in `src/`.
- Use each feature's barrel from composition code. Within a feature, import implementation files directly rather than importing its own barrel; this avoids circular dependencies.
- Keep shared contracts and utilities independent of features and host applications. Use the existing `@ssh/features/*`, `@ssh/contracts/*`, `@ssh/utils/*`, and `@ssh/tests/*` aliases where appropriate; aliases do not bypass dependency boundaries.
- Keep the extension frontend and client Node-compatible. Bun-only engine code belongs behind the worker boundary. Do not add imports from a private omp checkout.

### Safe change workflow

1. Read the relevant feature documentation, contracts, implementation, and tests before editing. Identify callers and failure paths; preserve unrelated work.
2. State the intended behavior and affected boundary. Reuse existing helpers and dependencies first. Evaluate maintained libraries before implementing parsing, validation, retry, queueing, or atomic persistence yourself; account for runtime support, security, license, and dependency cost.
3. Make the smallest complete change. Keep files and functions focused on one responsibility. Prefer explicit names and straightforward control flow; comments should explain invariants and tradeoffs, not repeat the code.
4. For a tool or protocol change, update the relevant validation schemas, shared types, adapter registration, worker handling, root wiring, documentation, and consumer assertions together. Treat exported APIs and tool fields as compatibility contracts; do not silently rename or remove them.
5. Add regression coverage for changed behavior and meaningful edge cases. Cover cancellation, deadlines, cleanup, partial output, or error propagation when affected. Use injected dependencies and isolated fixtures; do not rely on ambient credentials, sleeps, or test ordering.
6. Run `npm run fmt` and `npm run check` after the final edit, plus the affected feature and caller tests for behavior changes. For worker/client or adapter changes, rebuild with `npm run build` before `npm run test:client`; verify host loading when integration changes. Run live tests only against explicitly authorized hosts.
7. Before release, run the complete Development checks above. Rebuild and include changed `dist/` artifacts whenever bundled source changes: Git installs use those artifacts. Never hand-edit generated bundles. Report the exact checks run, skips, and any remaining verification limits.

### Safety invariants

- Validate untrusted input at the boundary using the existing schemas. Reuse the POSIX and PowerShell quoting helpers for their respective shells; do not interpolate untrusted paths into command strings or invent a universal escaping function.
- Preserve host-key verification and noninteractive authentication. Never log or commit credentials, private keys, personal host configuration, or captured user data.
- Carry cancellation and a bounded deadline through every I/O layer. Release processes, streams, locks, timers, and temporary files on success, failure, and abort.
- Preserve bounded concurrency, output limits, and streaming backpressure. Avoid buffering entire transfers or copying data unnecessarily.
- Do not broaden retries to commands, writes, or streams. A timeout or worker crash can leave remote effects; surface uncertainty rather than silently replaying a mutation.
- Preserve checksum conflict detection and staging guarantees. Never fabricate checksums for incomplete reads, remove another operation's lock, or replace a destination after a failed download.
- Propagate actionable errors. Do not hide failures with empty results, blanket catches, placeholder implementations, or fallback success responses.

### Dispatch latency

Target at most 300 ms of local dispatch overhead, with a sub-second ceiling, from tool invocation to the first SSH process launch. Measure cold worker startup and warm dispatch separately. These are performance acceptance targets, not guarantees under arbitrary system load.

Keep the managed worker alive between calls and keep model inference out of the transport. Do not enforce the dispatch target by shortening remote command or transfer deadlines. Model response time, network setup, host probing, and remote execution must be measured separately; selecting a faster model does not guarantee sub-second prompt-to-tool latency.

### Readability and review

Let Oxfmt handle layout and Oxlint flag correctness issues. Preserve useful multiline grouping, descriptive types, and small public surfaces; do not compress logic merely to reduce line count. Avoid broad lint suppressions or weakening assertions to make checks pass. If a rule needs an exception, scope it narrowly and explain the invariant.

An AI-generated change is ready for review only when its callers are updated, obsolete code from that change is removed, relevant checks pass, and the documentation matches observable behavior. Never claim a test, platform, or host was verified without actually running that check. Commit, publish, and access remote hosts only within the user's authorized scope.
