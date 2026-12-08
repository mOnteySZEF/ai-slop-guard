# AI Slop Guard

**Catch the slop AI assistants leave behind – and clean it up safely, without your code ever leaving your machine.**

AI Slop Guard is a Visual Studio Code extension that finds LLM-generated "slop" and everyday technical debt in the file you are editing and in your uncommitted Git changes: chatty AI comments, comments that restate the code, commented-out code, forgotten `console.log` / `print()` calls, empty `catch` blocks, TODOs without context, and unused imports and variables. Every finding shows up in a dedicated sidebar, in the Problems panel and in a **Slop Score** on the status bar. Most findings come with a fix you can preview as a before/after diff before applying it.

Everything runs locally and offline: no AI APIs, no telemetry, no network access at all.

```diff
- import { useEffect, useState } from 'react';
+ import { useState } from 'react';

- // Here's the updated component with the retry counter:
  export function RetryButton({ onRetry }) {
    const [attempts, setAttempts] = useState(0);
-   console.log('attempts', attempts);
-   // const [error, setError] = useState(null);
    return <button onClick={() => { setAttempts(attempts + 1); onRetry(); }}>Retry</button>;
  }
```

An unused import, a chat leftover, a forgotten `console.log` and commented-out code: four findings with *safe* fixes, so they are pre-selected in the sidebar. **Safe Auto-Fix** shows you exactly this diff and applies it once you confirm.

- [Why](#why)
- [Features](#features)
- [Supported languages](#supported-languages)
- [Installation](#installation)
- [Usage](#usage)
- [Rules](#rules)
- [Slop Score](#slop-score)
- [Settings](#settings)
- [Privacy](#privacy)
- [Known limitations](#known-limitations)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)
- [🇵🇱 Po polsku](#po-polsku)

## Why

AI coding assistants write a lot of code quickly, and they leave a recognisable trail behind:

- comments addressed to *you* rather than to the next reader (`// Here's the updated function with error handling`),
- comments that narrate every line (`// Increment counter` above `counter++`),
- placeholders and demo disclaimers (`// ... rest of the code ...`, `# In a real application you would …`),
- earlier attempts left behind as commented-out code,
- debugging breadcrumbs (`console.log(data)`, `print(response)`, `debugger`),
- `try { … } catch {}` blocks that make errors silently disappear,
- `// TODO` with nothing after it, and imports that are no longer used.

None of this breaks the build, so it slips through review and piles up. Linters catch some of it for some languages. AI Slop Guard targets exactly this kind of noise, uses the same rules and UI for every supported language, and cleans it up with fixes that are designed not to change what your program does.

**Precision over recall.** A tool like this is only useful if you can trust it. The rules are deliberately conservative: when a pattern is ambiguous, AI Slop Guard stays silent rather than flag legitimate code. A false positive counts as a bug, so please [report it](https://github.com/mOnteySZEF/ai-slop-guard/issues/new?template=false_positive.md).

## Features

### 💬 Comments

Conversational leftovers, placeholders and comments that just restate the code ([`ai-artifact-comment`](#ai-artifact-comment), [`obvious-comment`](#obvious-comment)):

```diff
- // Here's the updated code with the retry counter:
  function nextAttempt(state) {
-   // Increment counter
    state.counter++;
    return state.counter;
  }
```

### 🐞 Debug leftovers

Logging and breakpoints left behind after debugging, errors swallowed by empty handlers, and TODOs nobody can act on ([`debug-statement`](#debug-statement), [`empty-catch`](#empty-catch), [`vague-todo`](#vague-todo)):

```diff
  async function loadUser(id) {
    const response = await fetch(`/api/users/${id}`);
-   console.log(response);
-   debugger;
    return response.json();
  }
```

```diff
  def parse(raw):
      data = json.loads(raw)
-     print(data)
      return data
```

Empty `catch` blocks and vague TODOs are reported but never changed automatically. Only you can decide what the right error handling is. Both of these are flagged: the `catch` silently swallows the error, and the TODO has no description, ticket or owner.

```ts
try {
  await saveDraft(draft);
} catch {}

// TODO
```

### 🪦 Dead code

Commented-out code, unused imports and unused local variables ([`commented-out-code`](#commented-out-code), [`unused-import`](#unused-import), [`unused-variable`](#unused-variable)):

```diff
- import { readFile, writeFile } from 'node:fs/promises';
+ import { readFile } from 'node:fs/promises';

  export async function loadSettings(path) {
-   // const legacy = await readLegacySettings(path);
-   // if (legacy) return migrate(legacy);
    return JSON.parse(await readFile(path, 'utf8'));
  }
```

### 🛡️ Built for everyday use

- **Sidebar view** in the Activity Bar with all issues grouped into *Comments*, *Debug Leftovers* and *Dead Code*.
- **Safe Auto-Fix**: tick the issues you want gone and preview every change as a before/after diff before it is applied.
- **Slop Score** (0–100, grades A–F) of the active file in the status bar.
- **Git-aware**: *Scan Git Changes* checks only the lines you added or modified, so you can clean up your own changes before committing.
- **Editor integration**: squiggles, Problems panel, quick fixes (💡) and fix-all on save.
- **Suppression comments** (`slop-guard-ignore-next-line`) for the rare case where you want to keep something.
- **Offline and dependency-free** at runtime, available in English and Polish.

## Supported languages

| Rule | TypeScript / JavaScript (incl. JSX/TSX) | Python | C# | Java | Lua | HTML | CSS / SCSS / Less |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| [`ai-artifact-comment`](#ai-artifact-comment) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| [`obvious-comment`](#obvious-comment) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ ¹ | ✅ |
| [`commented-out-code`](#commented-out-code) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| [`debug-statement`](#debug-statement) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ ¹ | – |
| [`empty-catch`](#empty-catch) | ✅ | ✅ | ✅ | ✅ | – | ✅ ¹ | – |
| [`vague-todo`](#vague-todo) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| [`unused-import`](#unused-import) | ✅ | ✅ | ✅ ² | ✅ | ✅ | – | – |
| [`unused-variable`](#unused-variable) | ✅ | ✅ | ✅ | ✅ | ✅ | – | – |

¹ Inside `<script>` blocks. Embedded `<style>` blocks are checked like CSS files.

² Only `using` aliases (`using Json = System.Text.Json;`). Whether a plain `using System.Linq;` is needed cannot be decided by looking at a single file.

VS Code language ids: `typescript`, `typescriptreact`, `javascript`, `javascriptreact`, `python`, `csharp`, `java`, `lua`, `html`, `css`, `scss`, `less`. Use [`aiSlopGuard.languages`](#settings) to narrow the list.

## Installation

### From the Visual Studio Marketplace

1. Open the Extensions view (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> / <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>X</kbd>).
2. Search for **AI Slop Guard** and click **Install**.

Or from a terminal:

```sh
code --install-extension mOntey.ai-slop-guard
```

### From a `.vsix` file

Download `ai-slop-guard-0.1.0.vsix` from the [GitHub releases](https://github.com/mOnteySZEF/ai-slop-guard/releases) (or build it yourself, see below), then either run

```sh
code --install-extension ai-slop-guard-0.1.0.vsix
```

or open the Extensions view, click the **…** (*Views and More Actions*) menu and choose **Install from VSIX…**.

### From source

Requires Node.js 22 or newer.

```sh
git clone https://github.com/mOnteySZEF/ai-slop-guard.git
cd ai-slop-guard
npm ci
npm run package                                   # creates ai-slop-guard-0.1.0.vsix
code --install-extension ai-slop-guard-0.1.0.vsix
```

## Usage

Open any file in a [supported language](#supported-languages). By default it is scanned as you type (see [`aiSlopGuard.scanTrigger`](#settings)).

### Sidebar

Click the **AI Slop Guard** shield in the Activity Bar. The **Issues** view lists the findings of the current scope (the active file, or the files of the last Git scan) grouped into **Comments**, **Debug Leftovers** and **Dead Code**, and by file after a Git scan.

- Click an issue to jump to it.
- Hover an issue for **Fix This Issue** (when a fix is available) and **Ignore This Issue**. Ignoring adds a [suppression comment](#suppression-comments).
- The title bar has **Scan Current File**, **Scan Git Changes**, **Safe Auto-Fix** (shown once something is ticked) and **Refresh**. The **…** menu adds **Select All Fixable Issues**, **Clear Selection** and **Fix All Safe Issues in Current File**.

### Slop Score in the status bar

The status bar shows the [Slop Score](#slop-score) of the active file (higher is cleaner). A check-mark icon means no findings and a shield icon means there are some; a single minor finding in a long file can still round to 100. Below 80 the item gets the theme's warning background, below 55 its error background. Hover it for the grade and a breakdown by category, click it to open the AI Slop Guard view. Hide it with `aiSlopGuard.statusBar.enabled`.

After **Scan Git Changes** (with `aiSlopGuard.git.scope` set to `changedLines`), the score of a changed file counts only the findings on its changed lines, and clicking the item shows the list of Git changes. Run **Scan Current File** to go back to the active file.

### Commands

| Command | What it does |
| --- | --- |
| **AI Slop Guard: Scan Current File** | Scans the active editor and shows the results in the sidebar. |
| **AI Slop Guard: Scan Git Changes** | Scans every file changed since `aiSlopGuard.git.baseRef` (see below). |
| **AI Slop Guard: Safe Auto-Fix Selected Issues…** | Previews and applies the fixes of all ticked issues. |
| **AI Slop Guard: Fix All Safe Issues in Current File** | Previews (see `aiSlopGuard.fix.previewMode`), then applies every fix marked *safe* in the active file. Also in the editor context menu (not in notebook cells, Git diff bases or fix previews, which are not scanned). |
| **AI Slop Guard: Show Slop Score Details** | Opens the AI Slop Guard view (same as clicking the status bar item): the issues behind the score, or the list of Git changes after a Git scan. |
| **AI Slop Guard: Refresh** | Re-scans the current scope: the visible editors, or the Git changes after a Git scan. |
| **AI Slop Guard: Select All Fixable Issues** / **Clear Selection** | Ticks / unticks issues in the sidebar. |
| **AI Slop Guard: Apply Previewed Fixes** / **Discard Previewed Fixes** | Confirm or cancel an open before/after preview (also buttons in the diff editor's title bar). |

### Scanning Git changes

**Scan Git Changes** compares your working tree with `aiSlopGuard.git.baseRef` (default `HEAD`) and scans every changed file in a supported language: staged, unstaged and (with `aiSlopGuard.git.includeUntracked`) untracked files. By default only findings on **added or modified lines** are reported, so legacy code you did not touch stays out of the way. A file that has unsaved changes when git runs is reported in full, because git's line numbers describe the file on disk; once it is saved and git runs again, only its changed lines count. Set `aiSlopGuard.git.scope` to `changedFiles` to see everything in those files, or set `baseRef` to `main` / `origin/main` to compare your work with that branch before opening a pull request. The comparison is with the branch's current tip, not with the commit your branch started from: if `main` has moved on, lines changed only there count as changed too, so update your branch first, or set `baseRef` to the commit printed by `git merge-base HEAD origin/main`.

Git runs locally and only once you have started this command. While the sidebar shows the Git changes, git runs again on **Refresh**, when you save a file AI Slop Guard scans (unless `aiSlopGuard.scanTrigger` is `manual`), and when an AI Slop Guard setting or VS Code's `git.path` changes. It uses `aiSlopGuard.git.gitPath` if set, otherwise VS Code's `git.path`, otherwise the `git` on your `PATH`.

### Safe Auto-Fix with diff preview

1. Tick the issues you want fixed in the sidebar. Issues with a **safe** fix are pre-selected (`aiSlopGuard.fix.autoSelectSafe`). Fixes marked **review** are never pre-selected.
2. Click the ✨ **Safe Auto-Fix** button in the view's title bar.
3. If all the fixes are in one file, a side-by-side **before/after diff** opens. Click ✔ **Apply Previewed Fixes** or ✖ **Discard Previewed Fixes** in the editor title bar, or **Apply** / **Discard** in the notification. Fixes that span several files, for example after a Git scan, open in VS Code's **Refactor Preview** panel instead.

`aiSlopGuard.fix.previewMode` applies to **Safe Auto-Fix** and **Fix All Safe Issues in Current File**. It switches between this diff (`diff`, which uses Refactor Preview for several files), VS Code's **Refactor Preview** panel with a checkbox per change (`refactorPreview`), and applying immediately (`none`). **Fix This Issue** in the sidebar and the 💡 quick fixes apply their single fix immediately. Every fix is a regular edit, so <kbd>Ctrl</kbd>+<kbd>Z</kbd> undoes it.

Fix safety levels:

- **safe**: cannot change what the program does (removing a chat leftover, an obvious comment or commented-out code, an unused ES `import`, a standalone `console.log("…")`).
- **review**: very likely correct, but worth a look (for example when a removed debug call had arguments with side effects, when an unused CommonJS or Lua `require` is removed, when a placeholder or demo disclaimer such as `// ... rest of the code ...` or `// In a real application you would …` shows that code is missing or demo-only, or when an unused variable's initializer is a call that is kept as a statement).
- **no fix**: the right change needs a human (empty `catch` blocks, vague TODOs, anything where removal could alter control flow or take another tool's directive with it, and slop that shares a comment with text worth keeping).

Removing a comment never joins the code on either side of it, and never takes other comments on the same line with it. An inline comment between two tokens (`a/* … */b`) is replaced by a space – in CSS, SCSS and Less only between two word characters (`1px/* … */2px`), because a space between selectors is a descendant combinator, and never in HTML text. A block comment that spans several lines with code on both sides acts as a line break (JavaScript automatic semicolon insertion), so `ai-artifact-comment` and `obvious-comment` report it without a fix, and `commented-out-code` does not report it. A block comment that holds a U+2028 or U+2029 between code (`return /* … */ 42`) also ends the line in JavaScript, so it is reported without a fix too. A comment that shares its line with code or another comment stays when removing it would change what a directive above applies to: when removing a multi-line comment would join lines below `// eslint-disable-next-line`, `// @ts-expect-error` or `/* c8 ignore next 3 */`, or when a line would become one that `@ts-ignore` looks past (`/* … */ // note` → `// note`). Lines are counted the way each tool counts them: `c8`, `v8`, `node:coverage` and stylelint do not count a lone CR as a line break, and CSpell's `disable-next-line` reaches past one empty line and is read anywhere in the text, strings and HTML text included. NBSP and other Unicode spaces are text in HTML and JSX, so a line that holds them is never deleted as blank. Comment lines right below another tool's next-line directive (`// eslint-disable-next-line …`, `# pylint: disable-next=…`, `/* c8 ignore next 3 */` above or around them) are reported without a fix too, because deleting them would make that directive apply to the code below. That holds at any distance (across blank lines, or for `c8 ignore next 250`) and for the next-line directives of other common tools too (Biome, Deno, oxlint, TSLint, stylelint, Flow's `$FlowFixMe`, cspell, JetBrains `noinspection`, ReSharper, Lua's `---@diagnostic`, selene and StyLua). Only TypeScript's `@ts-ignore` / `@ts-expect-error`, which look past `//` comment lines anyway (but not past `/* */` lines), and `istanbul ignore next` / JavaScript's `prettier-ignore`, which apply to the next piece of code, let comment lines below them go. In CSS, SCSS, Less, HTML and JSX children `prettier-ignore` applies to the very next node, a comment included, so there a comment right below it stays too, and so does the comment right after an HTML `<!-- prettier-ignore-attribute -->`. TypeScript also reads a directive on the last line of a block comment (` * @ts-ignore */`), and so does the extension. Comment lines near a Python coding cookie (`# -*- coding: latin-1 -*-`) stay only if deleting them would bring the cookie into the first two lines, where Python uses it, or take it out of them; comments elsewhere in the file are fixed as usual.

Deleting a statement must not change how the code around it is read. There is no fix when the statements before and after it would merge once it is gone: in JavaScript and TypeScript when the code line above does not end with `;` or `{` and the next line starts with `(`, `[`, `` ` ``, `/`, `+`, `-`, `<` or another character that continues an expression; in Lua when the next line starts with `(`. There is no fix either when the statement's line also holds another tool's directive (`console.log(x); // @ts-expect-error`, a trailing `/* eslint-disable */`, `# pylint: disable-next=…`, `# fmt: skip`), because deleting it could change what that tool checks. Only directives known to cover just their own line (`// eslint-disable-line`, `# noqa`, `# type: ignore`, `# pyright: ignore`, `// NOSONAR`, `# pragma: no cover`, a trailing `# pylint: disable=…` and similar) are deleted together with it. A directive for the next line that stands alone on the line right above the statement (`// @ts-expect-error`, `// eslint-disable-next-line …`, `# pylint: disable-next=…`, also several of them stacked) is deleted together with the statement, since it would otherwise move on to the following line; in Python, a `pass` that replaces the last statement of a block replaces the directive too, with the statement's indentation. There is no fix when a directive that reaches the statement cannot go with it: one further up above blank or other comment lines (where `@ts-ignore`, `istanbul ignore next` and `prettier-ignore` still find the statement), one after code on the line above (`foo(); // @ts-ignore`), or a `c8` / `v8` / `node:coverage` `ignore next N` whose lines include the statement. Directives that apply to other lines do not matter: an `// eslint-disable-next-line` above a comment or blank line, or `/* istanbul ignore next */ return x;` on the line above. A block comment that starts or ends on the statement's lines also means no fix. Neither is there one when deleting the statement would switch on or off what follows it:
- a string statement that would start a directive prologue (`"use strict"`, also behind a comment or unusual white space), or become a Python docstring (also in parentheses);
- a `// @ts-nocheck`, `/// <reference …/>`, Python `# type: ignore` or C# `<auto-generated>` comment that would become the first thing in the file;
- a comment with `@jsx` on any of its lines that would become the leading comment;
- a Prettier `@format` / `@prettier` / `@noformat` or Jest `@jest-environment` pragma that would move into or out of the file's first comment;
- a Python coding cookie that would move into or out of the first two lines.

When two selected fixes would touch the same text, would together delete every statement of a Python block, or would together let the statements around them merge (deleting `console.log(x);` and `console.log(y);` between `let a = b` and `(c || d).e()`), only some of them are applied and the other issues stay in the list (Safe Auto-Fix reports them as skipped). Running the fix again handles what is still safe; a Python block that would become empty then gets a `pass`.

### Quick fixes and fix-all on save

Every finding is also a diagnostic (source *AI Slop Guard*, the code links to the rule's documentation below) with quick fixes in the 💡 menu: **Fix: …** where a fix is available, and **Ignore "…" on this line**, which adds a [suppression comment](#suppression-comments). To apply all safe fixes whenever you save, add this to your `settings.json`:

```json
"editor.codeActionsOnSave": {
  "source.fixAll.aiSlopGuard": "explicit"
}
```

`source.fixAll.aiSlopGuard` applies only fixes marked *safe*. It has to be listed by name: a generic `"source.fixAll"` entry (as used for ESLint) does not include it.

Turn off squiggles and Problems entries with `aiSlopGuard.diagnostics.enabled` if you prefer to work only from the sidebar.

### Suppression comments

Directives work in any comment syntax of the file (`//`, `#`, `--`, `/* */`, `<!-- -->`), including comments between JSX attributes.

| Directive | Effect |
| --- | --- |
| `slop-guard-ignore-next-line [rule-id …]` | Ignore the line after the comment. |
| `slop-guard-ignore-line [rule-id …]` | Ignore the line the comment is on. |
| `slop-guard-ignore-file [rule-id …]` | Ignore the whole file, wherever the comment is. |
| `slop-guard-disable [rule-id …]` … `slop-guard-enable [rule-id …]` | Ignore everything in between (to the end of the file if there is no `enable`). |

- **Rule ids** follow the directive, separated by spaces or commas (`slop-guard-ignore-line debug-statement, vague-todo`). Without rule ids the directive applies to all rules. Unknown ids are ignored, so a directive that lists only misspelled ids applies to all rules.
- **Multi-line imports:** a suppression on any line of a multi-line import of a single name (`from m import (` … `)`) also covers its `unused-import` finding, which starts on the statement's first line.
- **Reason:** text after `--` is a free-form reason (`slop-guard-ignore-line debug-statement -- printed on purpose`).
- **ESLint-style aliases:** `slop-guard-disable-next-line` is the same as `slop-guard-ignore-next-line`, and `slop-guard-disable-line` the same as `slop-guard-ignore-line`.
- **Placement:** the directive must start the comment. Later in a comment it counts only when the comment is another tool's directive (it starts with one, or holds a pylint pragma such as `pylint: disable=…` or an editor's `-*- … -*-` line, which those tools read anywhere in a comment) and the slop-guard directive follows a `#`, `//` or `--` outside double quotes and backticks (`# noqa: T201  # slop-guard-ignore-line debug-statement`, `// eslint-disable-line no-undef -- slop-guard-ignore-line`). Prose that mentions or quotes a directive (`// see slop-guard-ignore-line in the docs`, `// opt out with "# slop-guard-ignore-file"`) has no effect.
- **Ignore This Issue** puts its comment on a new line above the issue, but not right below another tool's next-line directive (`// eslint-disable-next-line …`, `# pylint: disable-next=…`), which would then apply to the new line instead of the code. There it suggests a `slop-guard-ignore-line` comment at the end of the issue's line, in the comment syntax of the end of the line, but only where adding it there is checked to work. After a `\` continuation, inside a template literal or JSX text, after a trailing comment, or inside an HTML tag it asks you to add the suppression by hand. It never inserts a line above a Python coding cookie in the first two lines, or above a file's first comment when that comment holds a Prettier or Jest pragma, between an HTML `<!-- prettier-ignore-attribute -->` and its element, or below a CSpell `disable-next-line`. It does not suggest the end-of-line comment where the line could be misread either: after a `}` followed by a `/` that could start a regular expression in JavaScript, after a Java `\u` escape of a quote, backslash, `/`, `*` or line break, or inside an unclosed `<![CDATA[` in HTML. A new `//` line below `// @ts-expect-error` is fine, since TypeScript looks past comment lines.
- **Re-enabling:** `slop-guard-enable` without rule ids ends every `disable` range. `slop-guard-enable <rule-id>` ends only that rule: inside a range that disabled all rules it re-enables just that rule, and the other rules stay disabled.

```ts
// slop-guard-ignore-next-line debug-statement -- the CLI prints its result on purpose
console.log(report);

setup(); // slop-guard-ignore-line
```

```python
# slop-guard-disable commented-out-code -- reference implementation, kept for the docs
# def legacy_hash(value):
#     return md5(value).hexdigest()
# slop-guard-enable
```

```html
<!-- slop-guard-ignore-file -->
```

**Ignore This Issue** in the sidebar inserts a `slop-guard-ignore-next-line <rule-id>` comment in the right comment syntax above the issue. Where a new line would change the code (inside a multi-line string, after a `\` line continuation, on a line of JSX markup, inside `<pre>` or `<textarea>`), it shows the comment to add by hand instead.

### Command line

The analysis engine does not depend on VS Code, so it can also run from a clone of the repository, for example in a pre-commit hook or a CI step:

```sh
npm run scan -- src/app.ts src/utils.py             # human-readable report
npm run scan -- src/app.ts --json                   # machine-readable output
npm run scan -- src/app.ts --fix                    # print the file with safe fixes applied
npm run scan -- src/app.ts --fix --write            # apply safe fixes in place
npm run scan -- src/app.ts --fix --write --all-fixes  # include fixes marked "review"
```

`--lang <vscodeLanguageId>` overrides the language guessed from the file extension; it must be one of the ids listed under [Supported languages](#supported-languages), otherwise the scanner stops before scanning with `slop-scan: unsupported language id <id>`. Without `--lang`, a file whose extension is not recognised is skipped with a message (`skipping <file>: unsupported file type`). `-h` / `--help` prints the usage line and exits with `0`. Any other argument that starts with `-` is an unknown option; the scanner reads only files, so a lone `-` (standard input) is rejected too. `--fix` and `--write` apply only fixes marked *safe* unless `--all-fixes` is given, so placeholders, demo disclaimers and other *review* fixes stay in place by default.

Rules see each path relative to the current directory, just as the extension uses paths relative to the workspace folder, so folder-based exemptions such as `scripts/` and `bin/` for [`debug-statement`](#debug-statement) apply. A file outside the current directory is known to the rules by its file name only. `npm run scan` always runs in the AI Slop Guard checkout, so to scan another project, run the script from that project's root:

```sh
cd my-project
path/to/ai-slop-guard/node_modules/.bin/tsx path/to/ai-slop-guard/scripts/slop-scan.ts src/app.ts scripts/build.js
```

| Exit code | Meaning |
| --- | --- |
| `0` | No issues found, or `-h` / `--help`. |
| `1` | Issues found (with `--fix` / `--write`: there were issues before fixing). |
| `2` | Usage error (no files, an unknown option, a lone `-`, `--lang` without a language id or with one that is not supported), or a file could not be read or written. The scanner prints `slop-scan: cannot read <file>: <reason>` (or `cannot write`), still checks the remaining files, and exits with `2` even when it also found issues. |

## Rules

Each rule has a severity setting under `aiSlopGuard.rules.*`: `off`, `hint`, `information`, `warning` or `error`.

Comment rules never touch tool directives (`eslint-disable`, `@ts-ignore`, `# noqa`, `# type: ignore`, pylint pragmas such as `# pylint: disable=…` anywhere in a comment, `LINT.IfChange` / `LINT.ThenChange` markers, `#region`, shebangs, `slop-guard-*` …) or license headers.

<a id="ai-artifact-comment"></a>

### `ai-artifact-comment`: AI artifact comment

**Category:** Comments · **Default severity:** warning · **Fix:** remove the comment (safe; placeholders and demo disclaimers: review) · **Setting:** `aiSlopGuard.rules.aiArtifactComment`

Comments that only make sense in a chat with an AI assistant:

| Kind | Examples |
| --- | --- |
| Conversation leftovers | `// Here's the updated code`, `// I've added input validation` |
| Placeholders | `// ... rest of the code ...`, `# your code here` |
| Demo disclaimers | `// In a real application you would load this from a vault` |
| Step narration | `# Let's create the client`, `// Next, we'll add the handler` |
| Edit markers | `return total; // <-- added`, `// NEW: retry logic` |

Doc comments are checked too. The finding is reported without an automatic fix when the slop is only one line of a longer comment, when it is only part of a line that also carries a description (`// Retries three times. I've added back-off.`, `# Rejects expired tokens; here's the updated function`, `// clamp to zero first, I've added a guard`), or when removing it would leave half a sentence behind.

Conversation leftovers, step narration, edit markers and comments matching a custom phrase are removed with a *safe* fix. Deleting a placeholder, an omission marker or a demo disclaimer (`// ... rest of the code ...`, `// Add your logic here`, `// Validation omitted for brevity`, `// In a real application you would hash the password`, `// Replace with the real implementation`) is a *review* fix, because the comment shows that code is missing, stubbed or demo-only. A multi-line comment gets a *review* fix if any of its lines is such a marker.

In example, sample, demo and template files (`examples/`, `samples/`, `demos/`, `tutorials/` folders, or names such as `config.example.js` and `app.template.ts`), placeholders and demo disclaimers are not reported, because there they speak to the reader.

Add your own patterns (case-insensitive regular expressions) with `aiSlopGuard.comments.customPhrases`, for example `["as requested", "hope this helps"]`.

<a id="obvious-comment"></a>

### `obvious-comment`: Obvious comment

**Category:** Comments · **Default severity:** information · **Fix:** remove the comment (safe) · **Setting:** `aiSlopGuard.rules.obviousComment`

Comments that restate what the code already says:

```js
// Increment counter
counter++;

// Return result
return result;

// Helper function
function formatDate(date) { … }
```

Comments that explain *why* something is done are left alone. Doc comments (JSDoc, `///`, `---`) are skipped unless `aiSlopGuard.comments.checkDocComments` is enabled, in which case content-free ones such as `/** Constructor */` are reported too.

<a id="commented-out-code"></a>

### `commented-out-code`: Commented-out code

**Category:** Dead Code · **Default severity:** information · **Fix:** delete the block (safe) · **Setting:** `aiSlopGuard.rules.commentedOutCode`

Code that was commented out instead of deleted, in every supported language. This includes HTML markup, CSS declarations and JSX:

```html
<!-- <div class="promo-banner">Spring sale!</div> -->
```

```css
.card {
  /* box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2); */
  border: 1px solid var(--border);
}
```

```tsx
{/* <LegacyBanner user={user} /> */}
```

Version control already remembers old code, and commented-out blocks go stale quickly. Code that shares a block comment with prose is reported without an automatic fix. Another comment on the same line, such as the end of a Javadoc or a `/* eslint-disable */` before `// console.log(x);`, is kept; only the commented-out code is removed. A comment after code on the same line (`save(); // retry();`) is reported only when it holds complete, balanced code, not a fragment such as `retry(`. Not reported: prose that mentions code, doc comments, code samples introduced by prose (`for example:`, `usage:`, `e.g.`, `@example`, `>>>`), samples written with placeholder names (`foo`, `bar`, `baz` …) that the file does not use, lone structural lines such as `}` or `end`, block comments that span several lines and share a line with code, and functional HTML comments (conditional comments, SSI, Knockout and build-tool markers).

<a id="debug-statement"></a>

### `debug-statement`: Debug leftover

**Category:** Debug Leftovers · **Default severity:** warning · **Fix:** remove the statement (safe, or review) · **Setting:** `aiSlopGuard.rules.debugStatement`

| Language | Reported |
| --- | --- |
| TypeScript / JavaScript | `console.log` and the other methods in `aiSlopGuard.debug.consoleMethods` (`warn` and `error` are not in the list by default), `debugger` |
| Python | `print()` and `pprint()` (see `aiSlopGuard.debug.flagPrint`), `breakpoint()`, `pdb` / `ipdb` / `pudb.set_trace()`, `IPython.embed()`, icecream's `ic()` |
| C# | `Debug.WriteLine` / `Write` / `Print` / `Log` … (`System.Diagnostics` and Unity), `Trace.WriteLine`, `Debugger.Break()` / `Launch()`, `Console.WriteLine` / `Write` outside console programs |
| Java | `System.out` / `System.err` `println` / `print` / `printf`, `printStackTrace()` |
| Lua | `print()` (see `aiSlopGuard.debug.flagPrint`), `debug.debug()` |
| HTML | the JavaScript checks inside `<script>` |

Debug output that is clearly intended is not reported:

- calls behind a verbosity or debug switch (`if (options.verbose)`, `if debug:`, `DEBUG && console.log(…)`; for `condition && console.log(…)` the condition is read up to 200 characters back on the same line),
- lines where another linter was told the output is intended (`// eslint-disable-next-line no-console`, `# noqa: T201`, `// NOSONAR`),
- logging helpers and their implementation: wrappers that forward their arguments (`console.log(...args)`, `print(*args)`), functions named like `log`, `debug` or `warn`, and classes named like `Logger` or `ConsoleLog`,
- C# code compiled only into debug builds (`#if DEBUG`, `[Conditional("DEBUG")]`),
- Python `print(…)` calls with `file=`, `end=`, `sep=` or `flush=`, prints followed by `sys.stdout.flush()` or a write to `sys.stdout`, and prints inside `with redirect_stdout(…)`. In a file that rewrites files in place with `fileinput` (`fileinput.input(path, inplace=True)`), where `print` writes the new file content, no `print` is reported.

Program output (`print`, `pprint`, `console.log` / `info` / `table` / `dir` / `time*` / `group*`, `System.out` / `System.err`, `Console.Write*`) is not reported where printing is the point:

- scripts starting with a shebang (`#!`), and files named `cli`, `cmdline`, `command_line`, `bench`, `benchmark(s)` or `__main__` (`.js`, `.ts`, `.py` …),
- files in `bin/`, `cli/`, `example(s)/`, `demo(s)/`, `sample(s)/`, `bench/` or `benchmark(s)/` folders, and files named like `example.js`, `demo-app.ts` or `playground.py` outside `src/` and `lib/`,
- files in a `scripts/` or `tools/` folder at the root of the project or of a monorepo package (`packages/*/`, `apps/*/`, `libs/*/`, such as `packages/core/scripts/`),
- build scripts and build-tool configurations at the root of the project or of a monorepo package: `build.*` and `esbuild.*` (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`), any `*.config.*` with one of those extensions (`webpack.config.js`, `vite.config.ts`, `eslint.config.mjs`), `webpack` / `rollup` / `vite` / `jest` `.config.*` with any extension, `gulpfile.*` and `Gruntfile.*`. Files with these names elsewhere, such as `src/app.config.ts`, are still checked,
- programs that parse a command line: Python files importing `argparse`, `optparse`, `getopt`, `click`, `typer`, `fire` or `docopt`, JavaScript / TypeScript files importing `commander`, `yargs`, `meow` and the like, and Java files with a `main` method,
- JavaScript entry-point blocks (`if (require.main === module)`, `if (import.meta.main)`) and the functions they call,
- Python `if __name__ == "__main__":` blocks, the functions they call, and `@command` / `@group`-decorated CLI functions,
- functions whose job is output: `main`, `cli`, `usage`, `help`, `report`, `summary`, `dump`, `demo`, and names such as `print_report`, `showHelp` or `printUsage`, and classes such as `TreePrinter` or `TestReporter`,
- C#: `Program.cs`, files with a `static Main`, and top-level statements.

Calls that are not plain output (`console.debug`, `console.trace`, `console.count`, `debugger`, `breakpoint()`, `pdb.set_trace()`, `Debug.WriteLine`, `printStackTrace()` …) are still reported in those places.

Folder and file names are matched against the path relative to the workspace folder (in the [command line](#command-line) scanner: relative to the current directory).

Fix behaviour:

- A call that is a statement of its own is removed. The fix is **safe** when the arguments are free of side effects and **review** when they are not (`console.log(queue.shift())`), or when the call is inside a `try` block and has arguments other than literals, because an argument that throws would be caught there. Removing `printStackTrace()` is always *review*, because it is often the only statement of a `catch` block.
- In Python, a block that would become empty gets a `pass`.
- When removal could change behaviour, for example when the call is the body of a brace-less `if`, part of a larger expression, or all that keeps the statements around it apart, the issue is reported without an automatic fix (see [fix safety](#safe-auto-fix-with-diff-preview)).

If your project prints on purpose (a CLI tool, for example), set `aiSlopGuard.debug.flagPrint` to `false` (Python and Lua), remove `log` from `aiSlopGuard.debug.consoleMethods` (JavaScript / TypeScript), or use a [suppression comment](#suppression-comments).

<a id="empty-catch"></a>

### `empty-catch`: Empty catch block

**Category:** Debug Leftovers · **Default severity:** warning · **Fix:** none · **Setting:** `aiSlopGuard.rules.emptyCatch`

Error handlers that silently swallow errors:

```ts
try { await sync(); } catch {}
promise.catch(() => {});
```

```python
try:
    sync()
except Exception:
    pass
```

Silence that is clearly deliberate is not reported:

- a comment explains it: inside the handler, after it on the same line, or on its own line right above it,
- the caught variable is named like `ignored`, `expected`, `unused` or `cannotHappen`, or starts with `_`,
- C#: only cancellation is caught (`OperationCanceledException`, `TaskCanceledException`),
- Python: only specific exceptions are caught (`except KeyError: pass` is idiomatic). Only a bare `except:` and clauses that catch `Exception` or `BaseException` are reported, when their body is just `pass` or `...`,
- a `.catch(() => null)` or `.catch(() => undefined)` whose result is used is a fallback, not swallowing: assigned, returned, passed as an argument, or continued with `.then(…)`, `?.`, `??`, `||`, `&&`, `[…]` or `(…)`. In a chain of such handlers only the last one, whose result is discarded, is reported.

```ts
try {
  fs.unlinkSync(tmpFile);
} catch {
  // Already deleted by the OS cleanup job – nothing to do.
}
```

There is no automatic fix: whether to log, rethrow or handle the error is a decision only you can make.

<a id="vague-todo"></a>

### `vague-todo`: TODO without context

**Category:** Debug Leftovers · **Default severity:** information · **Fix:** none · **Setting:** `aiSlopGuard.rules.vagueTodo`

`TODO`, `FIXME`, `XXX`, `HACK`, `TBD` and `BUG` markers (also `@todo`, and `todo:` / `fixme:` in lower case) that neither say what is missing nor link a ticket or owner:

```js
// TODO
// FIXME:
// TODO: implement this
```

A marker has enough context when it matches `aiSlopGuard.todo.referencePattern`, or when it explains itself in at least three meaningful words that are not all generic ("add proper error handling" is not enough) and are not a stock phrase such as "fix later". A name from the code (`parser.reset()`, `svid_value`) counts as two words. Continuation lines of the same comment count as part of the description. The default pattern accepts:

- an issue number: `#123`,
- a ticket key: `ABC-123`,
- a GitHub or Python bug-tracker reference: `gh-123`, `GH4447`, `bpo-1234`,
- a URL: `https://…`, `http://…`,
- an owner or ticket in parentheses right after the marker: `TODO(alice)`, `TODO(@bob)`, `TODO(alice@example.com)`, `TODO(b/123456)`, `TODO(alice, bob)`.

The pattern is matched against the comment text from the marker on, including continuation lines, so a custom pattern can use `^` to anchor at the marker.

These are fine:

```js
// TODO(alice): drop the v1 fallback once all clients are on v2
// FIXME: rounding error for negative amounts (#482)
// TODO: retry with exponential back-off when the API returns 429
```

With `aiSlopGuard.todo.requireReference` enabled, a description is no longer enough: every TODO that does not match `aiSlopGuard.todo.referencePattern` is reported.

<a id="unused-import"></a>

### `unused-import`: Unused import

**Category:** Dead Code · **Default severity:** information · **Fix:** remove the binding or the whole statement (safe; CommonJS and Lua `require`, and imports inside a function or block: review) · **Setting:** `aiSlopGuard.rules.unusedImport`

| Language | Checked |
| --- | --- |
| TypeScript / JavaScript | ES module imports (default, named, namespace, `type`), `import x = require('…')`, `const x = require('…')` and `const { a, b } = require('…')` |
| Python | `import a`, `import a.b as c`, `from m import a, b as c` |
| Java | `import a.b.C;`, `import static a.b.C.m;` |
| C# | `using` aliases: `using Json = System.Text.Json;` |
| Lua | `local x = require("x")` |

The check is deliberately conservative:

- A name counts as used if it appears anywhere outside the import statements, even in a string, a doc comment or a Python `# type:` comment.
- Anything unusual (wildcard imports, side-effect imports such as `import './polyfills'`, string specifiers, line continuations) is skipped.
- TypeScript declaration files (`.d.ts`), Python package `__init__.py` files, compatibility modules (`compat.py`), Python modules that contain nothing but imports, pytest `conftest.py` files and the explicit re-export idiom `from m import a as a` are skipped, because their imports are usually re-exports. So are Python modules imported for their side effects, such as `__future__`, Python imports inside `try`, `if` or `with` blocks (availability checks and fallbacks), generated files, and code where another linter's unused-import check is switched off (the whole file after `# flake8: noqa`, everything from a `/* eslint-disable no-unused-vars */` or `# pylint: disable=unused-import` line on).
- Imports with a comment that marks them as intentional (`# noqa`, `// keep`, `side effect`, `polyfill`, `register` …) are skipped, and so are `React`, `h` and `Fragment` in files that may contain JSX.
- Names matching `aiSlopGuard.unused.ignorePattern` (default: starting with `_`) are ignored.
- An import that a next-line directive applies to (`// @ts-expect-error`, `// @ts-ignore`, `// biome-ignore …` above it, or after it on the same line) is reported without a fix, because deleting it would move the directive onto the next statement. Removing only some of its names is still offered, except where a directive that its tool reports once it has nothing left to suppress applies to their line (`// @ts-expect-error`, `// eslint-disable-next-line …`, `# type: ignore`, and in Python also one on the first line of a multi-line `from m import (…)`, where mypy reports every missing name): the removed name may be the very error it suppresses. `// @ts-ignore`, `prettier-ignore`, coverage hints, `# isort: skip`, slop-guard's own comments and a `# type: ignore[import-untyped]` on the first line do not block it.

When only some names of an import are unused, only those names are removed. Removing an unused ES module import or a TypeScript `import x = require('…')` is *safe*. Removing an unused CommonJS `require` binding (`const x = require('…')`) or a Lua `require` is a *review* fix, because evaluating the module may have side effects. This also applies when only some names of `const { a, b } = require('…')` are removed, because reading a property can run a lazy getter. Fixes for imports inside a function or block are also *review*, because a local import is often a deliberate lazy load.

<a id="unused-variable"></a>

### `unused-variable`: Unused variable

**Category:** Dead Code · **Default severity:** information · **Fix:** remove the declaration (safe or review), or keep its call expression (review) · **Setting:** `aiSlopGuard.rules.unusedVariable`

Local variables whose name appears nowhere else in the file. A mention in a string counts as a use, one in an ordinary comment does not; names in another tool's directive and inside the braces of a JSDoc tag (`{@link LIMIT}`, `@type {typeof DEFAULTS}`) count too. The rule is conservative: anything that might be used in a way a single-file analysis cannot see is left alone.

```diff
  function render(user) {
-   const greeting = 'Hello';
    return `<p>${user.email}</p>`;
  }
```

What the fix does depends on the initializer:

| Initializer | Fix |
| --- | --- |
| none, a literal (`'Hello'`, `42`, `[1, 2]`) or a function expression | remove the declaration (*safe*) |
| a name or property chain (`user.profile`) | remove the declaration (*review*: a getter could have side effects) |
| a call, `new` or `await` (`const result = save();`) | keep the expression as a statement, `save();` (*review*) |
| anything else (operators, template literals with `${…}`, conditionals) | none |

Names matching `aiSlopGuard.unused.ignorePattern` (default: starting with `_`) are ignored, and so are declarations that another linter's directive covers, using that tool's own scope:

- on the same line as `// eslint-disable-line`, `# noqa`, `# type: ignore`, `// NOSONAR`, or another linter's suppression after code that does not target the next line or statement (`x = 1  # pylint: disable=…`, a trailing `/* eslint-disable */`),
- on the line right after `// eslint-disable-next-line`, `# pylint: disable-next=…`, `---@diagnostic disable-next-line` or `// deno-lint-ignore`,
- on the next line of code after `// @ts-ignore`, `// @ts-expect-error`, `// biome-ignore`, `// noinspection` or `// ReSharper disable once`,
- right below other standalone directives (`/* eslint-disable no-console */`, `# pylint: disable=…`).

A declaration on a line that ends with a directive for the next line (`const x = 1; // @ts-expect-error`) is reported without a fix that deletes the line (keeping its call is still offered), because deleting the line would lift that directive's effect from the line below. Files that can read locals without naming them (`eval`, Python `locals()` / `vars()`, Lua `debug.getlocal`), or that switch unused-variable warnings off (C# `#pragma warning disable CS0219`, Java `@SuppressWarnings("unused")`, a standalone `/* eslint-disable no-unused-vars */` or `# pylint: disable=unused-variable`), are skipped.

## Slop Score

The Slop Score rates how clean a file is, from **0** to **100** (higher is cleaner):

1. Every issue contributes **weight × severity factor**.
   - Rule weights: `ai-artifact-comment` 3, `empty-catch` 3, `commented-out-code` 2, `debug-statement` 2, `unused-variable` 1.5, `obvious-comment` 1, `vague-todo` 1, `unused-import` 1.
   - Severity factors: error 2, warning 1.5, information 1, hint 0.5.
2. The total is normalised per 100 non-blank lines (files shorter than 50 non-blank lines count as 50, so a single leftover does not wreck a tiny file): `density = total × 100 / max(lines, 50)`.
3. `score = 100 · e^(−density / 20)`, rounded. It approaches 0 but never goes negative.

| Grade | Score |
| :---: | --- |
| A | ≥ 90 |
| B | ≥ 80 |
| C | ≥ 70 |
| D | ≥ 55 |
| E | ≥ 40 |
| F | < 40 |

*Example:* a file with 200 non-blank lines, two `console.log` calls (warning: 2 × 1.5 = 3 each) and three obvious comments (information: 1 each) has a total of 9, a density of 4.5 and a score of 100 · e^(−0.225) ≈ **80 (B)**.

Suppressed issues and rules set to `off` do not count. Changing a rule's severity changes its effect on the score.

## Settings

All settings live under `aiSlopGuard.*` (*File → Preferences → Settings → Extensions → AI Slop Guard*). Rule settings of type *severity* accept `off`, `hint`, `information`, `warning` or `error`. Settings marked *machine* can only be set in your user settings, not in a workspace.

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `aiSlopGuard.enable` | boolean | `true` | Enable AI Slop Guard analysis. |
| `aiSlopGuard.scanTrigger` | `onType`, `onSave`, `manual` | `onType` | When the active file is scanned automatically.<br>`onType` – Scan while typing (debounced) and when switching editors.<br>`onSave` – Scan when a file is opened or saved.<br>`manual` – Only scan when a scan command is run. |
| `aiSlopGuard.debounceMs` | number (50–5000) | `400` | Delay in milliseconds before re-scanning after an edit (with `onType`). |
| `aiSlopGuard.languages` | string[] | all supported ids | VS Code language ids that are analysed. |
| `aiSlopGuard.exclude` | string[] | `**/node_modules/**`, `**/dist/**`, `**/out/**`, `**/build/**`, `**/vendor/**`, `**/*.min.js`, `**/*.min.css` | Glob patterns of files that are never analysed. |
| `aiSlopGuard.maxFileSizeKB` | number (≥ 1) | `512` | Files larger than this (in KB) are skipped – usually generated or minified code. |
| `aiSlopGuard.rules.aiArtifactComment` | severity | `warning` | Severity for **AI artifact comments**: conversational LLM leftovers and placeholders such as `// Here's the updated code`, `// ... rest of the code ...`, `# In a real application you would …`. |
| `aiSlopGuard.rules.obviousComment` | severity | `information` | Severity for **obvious comments** that merely restate the code, e.g. `// Increment counter` above `counter++`, `// Return result`, `// Helper function`. |
| `aiSlopGuard.rules.commentedOutCode` | severity | `information` | Severity for **commented-out code** blocks. |
| `aiSlopGuard.rules.debugStatement` | severity | `warning` | Severity for **debug leftovers**: `console.log`, `debugger`, `print()`, `breakpoint()`, `System.out.println`, `Console.WriteLine`, `Debug.Log` … |
| `aiSlopGuard.rules.emptyCatch` | severity | `warning` | Severity for **empty catch / except blocks** that silently swallow errors. |
| `aiSlopGuard.rules.vagueTodo` | severity | `information` | Severity for **TODO / FIXME comments without context** (no description, ticket or owner). |
| `aiSlopGuard.rules.unusedImport` | severity | `information` | Severity for **unused imports**. |
| `aiSlopGuard.rules.unusedVariable` | severity | `information` | Severity for **unused local variables**. |
| `aiSlopGuard.debug.consoleMethods` | string[] | `log`, `debug`, `info`, `trace`, `dir`, `dirxml`, `table`, `time`, `timeEnd`, `timeLog`, `count`, `countReset`, `group`, `groupCollapsed`, `groupEnd` | `console.*` methods treated as debug leftovers in JavaScript/TypeScript. `warn` and `error` are excluded by default. |
| `aiSlopGuard.debug.flagPrint` | boolean | `true` | Report `print()` calls in Python and Lua as debug leftovers. Disable for CLI tools where printing is intended. |
| `aiSlopGuard.todo.requireReference` | boolean | `false` | Report every TODO/FIXME that has no ticket reference, link or owner – not only vague ones. |
| `aiSlopGuard.todo.referencePattern` | string | `(#\d+\|\b[A-Z][A-Z0-9]+-\d+\b\|\b(?:[Gg][Hh]\|bpo)-?\d+\b\|https?://\|^\W*[A-Za-z]+\s*\(@?[\w.@/:-]+(?:,\s*@?[\w.@/:-]+)*\))` | Regular expression, matched against the comment text from the TODO marker on; a TODO matching it counts as having context (default: `#123`, `ABC-123`, `gh-123` / `GH4447` / `bpo-1234`, URLs, and an owner or ticket in parentheses right after the marker, such as `TODO(alice)`, `TODO(@bob)`, `TODO(alice@example.com)`, `TODO(b/123456)`, `TODO(alice, bob)`). |
| `aiSlopGuard.comments.customPhrases` | string[] | `[]` | Additional regular expressions (case-insensitive) that mark a comment as AI slop, e.g. `as requested`. |
| `aiSlopGuard.comments.checkDocComments` | boolean | `false` | Also check doc comments (JSDoc, `///`, `---`) for obvious content like `/** Constructor */`. |
| `aiSlopGuard.unused.ignorePattern` | string | `^_` | Regular expression; unused identifiers matching it are not reported (default: names starting with `_`). |
| `aiSlopGuard.diagnostics.enabled` | boolean | `true` | Show findings as squiggles in the editor and in the Problems panel. |
| `aiSlopGuard.statusBar.enabled` | boolean | `true` | Show the Slop Score of the active file in the status bar. |
| `aiSlopGuard.git.scope` | `changedLines`, `changedFiles` | `changedLines` | Which findings `Scan Git Changes` reports.<br>`changedLines` – Only findings on lines added or modified since the base ref.<br>`changedFiles` – All findings in every changed file. |
| `aiSlopGuard.git.baseRef` | string | `HEAD` | Git ref to diff against (e.g. `HEAD`, `main`, `origin/main`). |
| `aiSlopGuard.git.includeUntracked` | boolean | `true` | Include new, untracked files in `Scan Git Changes`. |
| `aiSlopGuard.git.gitPath` | string (machine) | `""` | Path to the git executable. Leave empty to use `git.path` or `git` from `PATH`. |
| `aiSlopGuard.fix.previewMode` | `diff`, `refactorPreview`, `none` | `diff` | How fixes are previewed before they are applied.<br>`diff` – Open a side-by-side before/after diff and ask for confirmation (Refactor Preview when the fixes span several files).<br>`refactorPreview` – Use VS Code's Refactor Preview panel (per-change checkboxes).<br>`none` – Apply immediately without a preview (undo with Ctrl+Z). |
| `aiSlopGuard.fix.autoSelectSafe` | boolean | `true` | Pre-select issues with safe fixes in the sidebar so `Safe Auto-Fix` can run right away. |

Example `settings.json`:

```json
{
  "aiSlopGuard.rules.obviousComment": "hint",
  "aiSlopGuard.rules.debugStatement": "error",
  "aiSlopGuard.debug.flagPrint": false,
  "aiSlopGuard.comments.customPhrases": ["as requested", "hope this helps"],
  "aiSlopGuard.git.baseRef": "origin/main",
  "editor.codeActionsOnSave": {
    "source.fixAll.aiSlopGuard": "explicit"
  }
}
```

**Workspace trust:** in Restricted Mode open files are scanned normally (scanning only reads text), but *Scan Git Changes* is disabled — git honours repository-local configuration such as filters — and `aiSlopGuard.git.gitPath` is ignored, so a repository cannot point the extension at an executable of its choosing. Workspace values of `aiSlopGuard.comments.customPhrases`, `aiSlopGuard.todo.referencePattern`, `aiSlopGuard.unused.ignorePattern` and `aiSlopGuard.maxFileSizeKB` are ignored as well (your user settings still apply), so a repository cannot stall the editor with a pathological regular expression or a huge file-size limit. **Virtual workspaces** (e.g. GitHub Repositories): open editors are scanned, while *Scan Git Changes* needs files on disk.

## Privacy

- **100% local.** All analysis happens inside the VS Code extension host on your machine. The extension makes no network requests.
- **No AI APIs.** Detection uses a hand-written lexer, heuristics and regular expressions, not a language model. Nothing is uploaded, sampled or "improved" with your code.
- **No telemetry.** Nothing is collected, not even anonymous usage data.
- **Git only on demand.** `git` is executed only after you run *Scan Git Changes* (and again on **Refresh**, saves and setting changes while the sidebar shows the Git changes). It runs locally, without a shell, and only reads from your repository.
- **No runtime dependencies.** The published extension is a single bundled file with no third-party packages.

## Known limitations

- The analysis is lexical and heuristic, not a full compiler front end. It understands comments, strings, template literals, regular expression literals, JSX (including comments between attributes) and embedded HTML `<script>`/`<style>` regions, and treats `<!-- -->` inside `<textarea>`, `<title>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noframes>` and `<plaintext>` as text rather than comments, but it does not resolve types or follow imports across files. When in doubt, rules stay silent.
- Unused-import and unused-variable checks look at one file at a time. Names used only via reflection, `eval`, string-based lookups or framework magic (e.g. template bindings) may not be visible. Use `aiSlopGuard.unused.ignorePattern` or a suppression comment for those.
- The phrase lists behind `ai-artifact-comment` and `obvious-comment` are English, so comments written in other languages are rarely flagged by them.
- C# `#if` conditions are not evaluated: inside a conditional region, a block comment that would cross an `#if` / `#elif` / `#else` / `#endif` line is left alone, and the rest of a `#region`, `#endregion`, `#error` or `#warning` line is its message, never a comment. In JavaScript, a `/` after a `}` that follows `case x:` or a label (`l: function f() {} /…`) cannot be told apart from division without parsing, so comments later on such a line are not reported. The same holds for a `/` on the line after `type Q = {…}` or after the body of an `abstract`, `declare` or decorated class.
- `obvious-comment` does not check trailing comments that start more than 400 characters into their line.
- Fixes operate on whole statements or comments. They never reformat surrounding code, so you may occasionally want to run your formatter afterwards.

## Development

**Prerequisites:** Node.js 22+, npm, Git, and VS Code 1.85+.

```sh
npm ci
npm run build:dev   # or press F5 in VS Code
```

Press <kbd>F5</kbd> (**Run Extension**) to start an Extension Development Host. The default build task runs `npm run watch` (esbuild) in the background and the launch waits for the first build. **Run Extension (fixture workspace)** opens `test/fixtures/workspace` with other extensions disabled.

| Script | Purpose |
| --- | --- |
| `npm run build` | Type-check, then bundle a minified production build to `dist/extension.js` |
| `npm run build:dev` | Unminified build with source maps |
| `npm run watch` | Rebuild on every change |
| `npm run check-types` | `tsc --noEmit` over sources, tests and scripts |
| `npm run lint` | ESLint (flat config) |
| `npm test` | Unit tests: mocha + tsx, no VS Code needed |
| `npm run test:integration` | Integration tests in a real VS Code via `@vscode/test-cli` (needs a display; use `xvfb-run -a` on Linux CI) |
| `npm run scan -- <files> [--json] [--fix] [--write] [--all-fixes] [--lang <id>]` | Run the engine from the [command line](#command-line) |
| `npm run l10n:check` | Check the translations: every runtime string is in each `l10n/` bundle, each `package.nls.<locale>.json` has the keys of `package.nls.json`, `{0}` placeholders match, and every `%key%` in `package.json` exists |
| `npm run icon` | Re-render `media/icon.png` |
| `npm run package` | Build a `.vsix` with `vsce` |
| `npm run publish` | Publish to the Marketplace with `vsce` (maintainers) |

Project structure:

```text
src/
├── extension.ts         activation: wires services and UI together
├── core/                VS Code-independent engine (no `vscode` imports)
│   ├── lexer.ts         comments, strings, regions (HTML <script>/<style>) per language
│   ├── source.ts        SourceFile: comment groups, masked text, line helpers
│   ├── scanner.ts       runs rules, applies severities, suppressions and git line filters
│   ├── fixes.ts         safe edit builders shared by all rules
│   ├── fixEngine.ts     merges / de-conflicts edits of many fixes
│   ├── score.ts         Slop Score
│   ├── suppressions.ts  slop-guard-* comments
│   ├── options.ts, ruleMeta.ts, languages.ts, i18n.ts, types.ts, index.ts
├── rules/               one file per rule, shared parsing helpers, index.ts (registry)
├── git/                 local git integration: changed files and changed line ranges
├── services/            settings, scan scheduling, applying fixes and suppressions
└── ui/                  sidebar tree, status bar, diagnostics, quick fixes, diff preview
scripts/
├── slop-scan.ts         command-line front end
├── generate-icon.mjs    dependency-free renderer for media/icon.png
└── check-l10n.mjs       verifies the l10n bundles and package.nls files are complete
test/
├── unit/                mocha tests: engine, rules, git, the VS Code layer (with a vscode mock), scripts and docs
├── integration/         tests running inside VS Code
└── fixtures/workspace/  sample workspace for integration tests
media/                   icons
l10n/                    runtime translations (bundle.l10n.*.json)
package.nls*.json        manifest translations
```

The engine in `src/core` and `src/rules` must not import `vscode`. That is what makes it unit-testable in plain Node and reusable by the CLI.

## Contributing

Contributions are welcome, especially false-positive reports and fixtures from real-world code. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow, how to add a rule and the commit conventions. Security issues: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 mOntey

<a id="po-polsku"></a>

## 🇵🇱 Po polsku

**AI Slop Guard** to rozszerzenie VS Code, które wykrywa i bezpiecznie usuwa „śmieci” zostawiane przez asystentów AI (AI slop) oraz typowy dług techniczny: komentarze z rozmowy z modelem (`// Here's the updated code`), łopatologiczne komentarze (`// Increment counter`), zakomentowany kod, pozostałości debugowania (`console.log`, `print()`, `debugger`), puste bloki `catch`/`except`, TODO bez kontekstu oraz nieużywane importy i zmienne. Analiza działa w bieżącym pliku i w zmianach git (tylko zmienione wiersze).

- **Panel boczny** z ikoną tarczy: problemy podzielone na trzy kategorie – komentarze, pozostałości debugowania i martwy kod.
- **Safe Auto-Fix**: zaznacz problemy, kliknij ✨ i obejrzyj podgląd zmian (diff przed/po) przed ich zastosowaniem.
- **Slop Score** (0–100, oceny A–F) bieżącego pliku na pasku stanu.
- Szybkie poprawki (💡), poprawianie przy zapisie (`"source.fixAll.aiSlopGuard": "explicit"`) i komentarze wyciszające (`slop-guard-ignore-next-line`).
- Języki: TypeScript/JavaScript (także JSX/TSX), Python, C#, Java, Lua, HTML, CSS/SCSS/Less.
- **Prywatność:** działa w 100% lokalnie i offline, bez zewnętrznych API AI i bez telemetrii.

Instalacja: wyszukaj „AI Slop Guard” w widoku rozszerzeń albo zainstaluj plik `.vsix` poleceniem `code --install-extension ai-slop-guard-0.1.0.vsix`. Interfejs rozszerzenia jest dostępny po polsku, gdy VS Code używa polskiego języka wyświetlania.
