import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO = path.join(__dirname, '..', '..', '..');

interface Fixture {
  manifest?: unknown;
  nls?: Record<string, string>;
  nlsPl?: Record<string, string>;
  source?: string;
  bundlePl?: Record<string, string>;
}

const MANIFEST = {
  contributes: {
    commands: [{ command: 'x.run', title: '%command.run%' }],
    configuration: { properties: { 'x.limit': { type: 'number', markdownDescription: '%config.limit%' } } },
  },
};

/**
 * Copies scripts/check-l10n.mjs into a project at a path with a space in it
 * (and runs it from there), so the script has to find its root from its own
 * location without URL-encoding getting in the way.
 */
function runCheck(dir: string, fixture: Fixture = {}): { status: number | null; output: string } {
  const root = path.join(dir, 'my project');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'core'), { recursive: true });
  fs.mkdirSync(path.join(root, 'l10n'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'scripts', 'check-l10n.mjs'), path.join(root, 'scripts', 'check-l10n.mjs'));
  if (!fs.existsSync(path.join(root, 'node_modules'))) {
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  }
  const write = (file: string, value: unknown): void => fs.writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  write('package.json', fixture.manifest ?? MANIFEST);
  write('package.nls.json', fixture.nls ?? { 'command.run': 'Run', 'config.limit': 'At most {0} items.' });
  write('package.nls.pl.json', fixture.nlsPl ?? { 'command.run': 'Uruchom', 'config.limit': 'Najwyżej {0} elementów.' });
  write('src/core/ruleMeta.ts', 'export {};\n');
  write('src/messages.ts', fixture.source ?? "import { t } from './core/i18n';\nexport const m = t('Found {0} issues', 1);\n");
  write('l10n/bundle.l10n.pl.json', fixture.bundlePl ?? { 'Found {0} issues': 'Znaleziono problemów: {0}' });
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'check-l10n.mjs')], { cwd: dir, encoding: 'utf8' });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('scripts/check-l10n.mjs', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-l10n-'));
  });

  afterEach(() => {
    const link = path.join(dir, 'my project', 'node_modules');
    if (fs.existsSync(link)) {
      fs.unlinkSync(link);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds the project root from a path with spaces and passes a consistent project', () => {
    const { status, output } = runCheck(dir);
    assert.equal(status, 0, output);
    assert.match(output, /1 translatable strings found in src\//);
    assert.match(output, /bundle\.l10n\.pl\.json: 0 missing, 0 stale, 0 with different placeholders/);
    assert.match(output, /package\.json: 2 %keys% referenced, 0 missing from package\.nls\.json, 0 unused/);
    assert.match(output, /package\.nls\.pl\.json: 0 missing, 0 not in package\.nls\.json, 0 with different placeholders/);
  });

  it('fails when package.nls.pl.json lacks a key or has one package.nls.json does not', () => {
    const { status, output } = runCheck(dir, { nlsPl: { 'command.run': 'Uruchom', 'config.limitt': 'Najwyżej {0} elementów.' } });
    assert.equal(status, 1, output);
    assert.match(output, /package\.nls\.pl\.json: 1 missing, 1 not in package\.nls\.json/);
    assert.match(output, /^ {2}\+ config\.limit$/m);
    assert.match(output, /^ {2}- config\.limitt$/m);
  });

  it('fails when a manifest translation has different placeholders', () => {
    const { status, output } = runCheck(dir, { nlsPl: { 'command.run': 'Uruchom {0}', 'config.limit': 'Najwyżej {1} elementów.' } });
    assert.equal(status, 1, output);
    assert.match(output, /2 with different placeholders/);
    assert.match(output, /! config\.limit: placeholders \[\{0\}\] but the translation has \[\{1\}\]/);
  });

  it('fails when package.json refers to a %key% missing from package.nls.json', () => {
    const manifest = { ...MANIFEST, description: '%extension.description%', contributes: { ...MANIFEST.contributes, viewsWelcome: [{ view: 'x', contents: '%view.welcome%' }] } };
    const { status, output } = runCheck(dir, { manifest });
    assert.equal(status, 1, output);
    assert.match(output, /package\.json: 4 %keys% referenced, 2 missing from package\.nls\.json/);
    assert.match(output, /\+ %extension\.description% {2}\(description\)/);
    assert.match(output, /\+ %view\.welcome% {2}\(contributes\.viewsWelcome\[0\]\.contents\)/);
  });

  it('fails when a runtime translation has different placeholders', () => {
    const { status, output } = runCheck(dir, { bundlePl: { 'Found {0} issues': 'Znaleziono problemy' } });
    assert.equal(status, 1, output);
    assert.match(output, /bundle\.l10n\.pl\.json: 0 missing, 0 stale, 1 with different placeholders/);
  });

  it('fails when a runtime string is missing from a bundle', () => {
    const { status, output } = runCheck(dir, { bundlePl: {} });
    assert.equal(status, 1, output);
    assert.match(output, /\+ "Found \{0\} issues" {2}\(src[\\/]messages\.ts:2\)/);
  });
});
