# Contributing to AI Slop Guard

Thanks for helping make AI Slop Guard better! Bug reports, false-positive reports, new rules, translations and documentation fixes are all welcome.

## Ground rules

- **Precision over recall.** Missing a finding is acceptable; flagging legitimate code is not. Every rule change needs tests for code that must *not* be flagged.
- **Fixes must be honest.** Mark a fix `safe` only when it cannot change program behaviour, `review` when it is very likely right but deserves a look, and offer no fix otherwise.
- **Local only.** No network access, no telemetry, no runtime dependencies.
- **The engine stays editor-independent.** Code under `src/core`, `src/rules` and `src/git` must not import `vscode`.
- **No slop in our own code.** No comments that restate the code, no commented-out code, no debug leftovers. Run `npm run scan -- <changed files>` on your own changes.

## Setup

Prerequisites: Node.js 22+, npm, Git and VS Code 1.85+.

```sh
git clone https://github.com/mOnteySZEF/ai-slop-guard.git
cd ai-slop-guard
npm ci
```

Press <kbd>F5</kbd> in VS Code (**Run Extension**) to launch an Extension Development Host. The default build task keeps `npm run watch` running in the background.

## Checks

Run these before opening a pull request. CI runs them on Linux, Windows and macOS, except the integration tests, which CI runs on Linux only:

```sh
npm run lint
npm run check-types
npm test                    # unit tests (mocha + tsx), fast, no VS Code needed
npm run l10n:check          # translations complete, placeholders and %keys% consistent
npm run build
npm run test:integration    # optional locally: starts a real VS Code
```

Useful while working on rules:

```sh
npx mocha --no-config -r tsx/cjs --extension ts test/unit/rules/debugStatement.test.ts   # a single test file
npx mocha -g "debug-statement"                      # tests whose title matches
npm run scan -- path/to/sample.py                   # run the engine on any file
npm run scan -- path/to/sample.py --fix             # print the file with safe fixes applied
```

## Project layout

| Path | Contents |
| --- | --- |
| `src/core/` | Engine: lexer, `SourceFile`, scanner, fix builders and fix engine, score, suppressions, options, rule metadata, i18n |
| `src/rules/` | One file per rule, plus the registry in `index.ts` |
| `src/git/` | Local git integration (changed files, changed line ranges) |
| `src/services/`, `src/ui/` | VS Code integration: settings, diagnostics, code actions, tree view, status bar, diff preview |
| `test/unit/` | Unit tests for the engine, the rules, git, the VS Code layer (against the `vscode` mock in `test/unit/mocks/`), the scripts and the docs (`test/unit/helpers.ts` has `run`, `fixAll`, `lines`, `code`) |
| `test/integration/` | Tests that run inside VS Code |
| `l10n/`, `package.nls*.json` | Translations |

## Adding a rule

1. **Rule id and metadata.** Add the id to the `RuleId` union in `src/core/types.ts` and an entry to `RULE_META` in `src/core/ruleMeta.ts` (category, default severity, score weight, English title, `settingKey`).
2. **Rule file.** Create `src/rules/<camelCaseName>.ts` exporting a `Rule` (`id`, `languages`, `check(file, options)`). Work on the `SourceFile` API rather than raw text:
   - `file.comments` / `file.commentGroups` for comment rules (directives and license headers are already excluded from groups),
   - `file.codeOnly` (comments and strings blanked) or `file.noComments` for code patterns, so a match can never land inside a string or comment,
   - line helpers such as `lineAt`, `isCodeLine`, `previousCodeLine` and `findMatchingBracket`.
3. **Messages.** Produce every message with `t()` from `src/core/i18n.ts`, using an English string literal with `{0}`-style placeholders, e.g. `t('Unused import "{0}"', name)`. No concatenation or template literals inside `t()`, so the strings can be collected for translation.
4. **Fixes.** Build edits with the helpers in `src/core/fixes.ts` (`removeCommentEdit`, `removeStatementEdit`, `removeStatementLinesEdit`, `deleteLinesEdit`); comment rules use `removeCommentSafely` from `src/rules/commentText.ts`. They already handle brace-less `if` bodies, statements whose removal would merge their neighbours or take another tool's directive with them (the statement helpers then return `undefined`: offer no fix), Python blocks that need a `pass`, trailing and inline comments, and JSX comment containers. Choose `safe` / `review` / no fix as described above.
5. **Registry.** Add the rule to `ALL_RULES` in `src/rules/index.ts`.
6. **Tests.** Add `test/unit/rules/<camelCaseName>.test.ts` (mocha `describe`/`it`, `node:assert/strict`). Cover what is flagged, what is **not** flagged (the more realistic the better), every supported language, and the exact fixed output.
7. **Settings and translations.** Add `aiSlopGuard.rules.<settingKey>` (and any rule options) to `contributes.configuration` in `package.json`, with descriptions in `package.nls.json` **and** `package.nls.pl.json`. Run `npm run l10n:check` to find runtime strings missing from the `l10n/` bundles, `package.nls.*.json` keys or `{0}` placeholders that do not match, and `%key%` references in `package.json` without a description.
8. **Documentation.** Add a section to `README.md` with an explicit anchor equal to the rule id (`<a id="your-rule-id"></a>`, because diagnostic codes link to it), update the language table and the settings table (setting names, types, defaults and descriptions must match `package.json` and `package.nls.json`; `test/unit/scripts/docs.test.ts` checks this), and add an entry to an *Unreleased* section at the top of `CHANGELOG.md` (create it if there is none).

## Reporting false positives

Use the [False positive](https://github.com/mOnteySZEF/ai-slop-guard/issues/new?template=false_positive.md) issue template. The most useful reports include:

- the rule id (shown as the diagnostic code),
- the language and the smallest snippet that reproduces the problem,
- why the code is legitimate,
- for fixes: the code after the fix and whether the fix was marked `safe` or `review`.

A `safe` fix that changes behaviour is treated as a high-priority bug.

## Translations

UI strings live in two places:

- `package.nls.json` (English) and `package.nls.<locale>.json` for the manifest: commands, views and settings,
- `l10n/bundle.l10n.<locale>.json` for runtime messages, keyed by the English source text.

To add a language, create both files for the locale and check completeness with `npm run l10n:check` (it fails on missing keys and on translations whose `{0}` placeholders differ from the English text). Keep markdown, backticks, setting names, command ids and URLs unchanged.

## Commit conventions

We use [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <summary in the imperative, lower case, no trailing period>
```

- **Types:** `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`.
- **Scopes:** a rule id (`fix(debug-statement): …`) or an area: `core`, `rules`, `git`, `ui`, `services`, `cli`, `l10n`, `deps`.
- Mention the issue in the body (`Fixes #123`). Mark breaking changes with `!` and a `BREAKING CHANGE:` footer.

Examples:

```text
fix(obvious-comment): ignore comments that explain units
feat(vague-todo): accept GitLab-style `group/project#123` references
docs: document the Slop Score formula
```

Keep pull requests focused: one rule or one concern per PR makes review much faster.

## Releasing (maintainers)

1. Update `version` in `package.json` and move the *Unreleased* entries in `CHANGELOG.md` to a new version section.
2. Commit, then create an annotated tag and push it: `git tag -a v<version> -m "v<version>" && git push --follow-tags`. `--follow-tags` pushes only annotated tags; for a lightweight tag, run `git push origin v<version>`.
3. CI builds and tests on all platforms (the integration tests on Linux only), packages the `.vsix`, attaches it to the GitHub release and publishes to the Marketplace through Trusted Publishing (OIDC). This needs a Trusted Publishing policy on the `mOntey` publisher for this repository and the `ci.yml` workflow; no token or secret is stored.

## Code of conduct

Be kind and constructive. Assume good intent, critique code rather than people, and help newcomers find their way.
