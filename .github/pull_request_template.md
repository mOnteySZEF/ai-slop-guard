## What and why

<!-- What does this change, and which issue does it address (e.g. "Fixes #123")? -->

## Checklist

- [ ] `npm run lint`, `npm run check-types` and `npm test` pass locally
- [ ] New or changed detection logic has unit tests for both flagged **and not flagged** code
- [ ] Fixes are marked `safe` only when they cannot change behaviour; otherwise `review` or no fix
- [ ] User-facing strings go through `t()` / `vscode.l10n.t()` / `package.nls.json`, and the Polish translations (`package.nls.pl.json`, `l10n/bundle.l10n.pl.json`) are updated (`npm run l10n:check`)
- [ ] README rule reference / settings table and `CHANGELOG.md` are updated where relevant
- [ ] No network access, telemetry or runtime dependencies were added
