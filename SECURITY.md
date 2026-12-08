# Security Policy

## Supported versions

Security fixes are released for the latest published version of AI Slop Guard. Please update before reporting.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and click **Report a vulnerability** ([private security advisory](https://github.com/mOnteySZEF/ai-slop-guard/security/advisories/new)). Include:

- the affected version and your VS Code version and OS,
- a description of the issue and its impact,
- steps or a minimal workspace to reproduce it.

You can expect an acknowledgement within a few days. We will keep you informed while we work on a fix, credit you in the advisory unless you prefer otherwise, and publish the advisory once a fixed version is available.

## Threat model

AI Slop Guard analyses source code that may come from untrusted repositories. It is designed so that opening or scanning such code cannot cause harm.

**No network access.** The extension never opens network connections: no AI APIs, no telemetry, no update checks of its own. Analysis is done in-process by a hand-written lexer and rules. The published extension has no runtime dependencies.

**Code is never executed.** Scanned files are only read and analysed as text. Nothing from a workspace is evaluated, imported or run.

**Git without a shell.** *Scan Git Changes* runs `git` through Node's `execFile` with an argument array, never through a shell. File names and refs from the workspace or settings cannot inject shell commands. Git is invoked only after the user runs the command (then again on Refresh, saves and setting changes while the view shows the Git changes), and only to read changes.

**Untrusted workspaces.** VS Code's workspace trust is respected (`"untrustedWorkspaces": { "supported": "limited" }`). In an untrusted workspace, `aiSlopGuard.git.gitPath` is a restricted setting and is ignored, and the setting is machine-scoped, so a cloned repository's `.vscode/settings.json` cannot make the extension run an executable of its choosing. *Scan Git Changes* is disabled entirely in Restricted Mode, because git applies repository-local configuration (for example clean/smudge filters) that an untrusted repository controls. Scanning open files still works because it only reads text.

**Regular expressions from settings.** The patterns in `aiSlopGuard.todo.referencePattern`, `aiSlopGuard.unused.ignorePattern` and `aiSlopGuard.comments.customPhrases` are compiled defensively: invalid patterns are ignored (an invalid `referencePattern` falls back to the default) instead of crashing the extension. A valid but catastrophically backtracking pattern can still stall the extension host, so these three settings are restricted configurations: in Restricted Mode their workspace values are ignored and only the user's own settings apply.

**Resource limits.** Files larger than `aiSlopGuard.maxFileSizeKB` (default 512 KB) and files matching `aiSlopGuard.exclude` (minified bundles, `node_modules`, build output) are skipped to keep the editor responsive. `aiSlopGuard.maxFileSizeKB` is a restricted configuration as well, so an untrusted repository cannot raise the limit.

**Edits only on request.** Files are modified only when the user applies a fix (quick fix, Safe Auto-Fix, Fix All, or `source.fixAll.aiSlopGuard` on save if the user configured it) or adds a suppression comment (**Ignore This Issue**, **Ignore "…" on this line**). Fixes and suppressions are regular workspace edits that can be undone.

## Out of scope

- Findings that are wrong but harmless (false positives or negatives). Please report those as regular issues.
- Vulnerabilities in VS Code itself, Git, or the user's own toolchain.
