import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  CATEGORY_TITLES,
  DEFAULT_TODO_REFERENCE_PATTERN,
  RULE_META,
  SUPPORTED_VSCODE_LANGUAGE_IDS,
  defaultOptions,
  fixText,
  scanText,
  type Issue,
} from '../../../src/core';

const REPO = path.join(__dirname, '..', '..', '..');
const README = readFileSync(path.join(REPO, 'README.md'), 'utf8');
const CONTRIBUTING = readFileSync(path.join(REPO, 'CONTRIBUTING.md'), 'utf8');

interface Setting {
  type: string;
  default?: unknown;
  enum?: string[];
  enumDescriptions?: string[];
  markdownDescription?: string;
  minimum?: number;
  maximum?: number;
  scope?: string;
}

interface MenuEntry {
  command: string;
  when?: string;
}

interface Manifest {
  scripts: Record<string, string>;
  contributes: {
    commands: Array<{ command: string; title: string }>;
    configuration: { properties: Record<string, Setting> };
    menus: Record<string, MenuEntry[]>;
  };
}

const MANIFEST = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as Manifest;
const NLS = JSON.parse(readFileSync(path.join(REPO, 'package.nls.json'), 'utf8')) as Record<string, string>;
const SETTINGS = MANIFEST.contributes.configuration.properties;
const SEVERITY_VALUES = ['off', 'hint', 'information', 'warning', 'error'];

/** README lines outside fenced code blocks. */
function proseLines(markdown: string): string[] {
  let fenced = false;
  return markdown.split(/\r?\n/).filter((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
}

/** Fenced code blocks with their info string. */
function codeBlocks(markdown: string): Array<{ lang: string; body: string }> {
  return [...markdown.matchAll(/^```(\w*)\r?\n([\s\S]*?)^```/gm)].map((m) => ({ lang: m[1], body: m[2] }));
}

/** The anchor GitHub generates for a heading. */
function headingSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** Cells of a markdown table row, with `\|` unescaped. */
function cells(row: string): string[] {
  return row
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

/** README settings table rows by setting key: [key, type, default, description]. */
function settingRows(): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of proseLines(README)) {
    const row = cells(line);
    const key = /^`(aiSlopGuard\.[\w.]+)`$/.exec(row[0] ?? '')?.[1];
    if (key && row.length === 4) {
      rows.set(key, row);
    }
  }
  return rows;
}

/** A manifest string, resolved through package.nls.json when it is a `%key%` reference. */
function localized(value: string): string {
  const key = /^%(.+)%$/.exec(value)?.[1];
  return key === undefined ? value : NLS[key];
}

/** The settings table cell for a setting's type, without the range or scope note. */
function expectedType(setting: Setting): string {
  if (setting.enum) {
    return setting.enum.join() === SEVERITY_VALUES.join() ? 'severity' : setting.enum.map((v) => `\`${v}\``).join(', ');
  }
  return setting.type === 'array' ? 'string[]' : setting.type;
}

/** Splits a README diff block into the text before and after the change. */
function diffSides(body: string): { before: string; after: string } {
  const rows = body.replace(/\r?\n$/, '').split(/\r?\n/);
  const side = (dropped: string): string =>
    rows
      .filter((row) => !row.startsWith(dropped))
      .map((row) => row.slice(2))
      .join('\n') + '\n';
  return { before: side('+'), after: side('-') };
}

/** The language a README diff example is written in. */
function diffLanguage(before: string): string {
  if (/^\s*def /m.test(before)) {
    return 'python';
  }
  return /<\/|\/>/.test(before) ? 'javascriptreact' : 'javascript';
}

describe('documentation and manifest', () => {
  it('README links only to anchors that exist', () => {
    const prose = proseLines(README);
    const anchors = new Set<string>();
    for (const line of prose) {
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      if (heading) {
        anchors.add(headingSlug(heading[1]));
      }
      for (const match of line.matchAll(/<a id="([^"]+)"><\/a>/g)) {
        anchors.add(match[1]);
      }
    }
    const broken = prose.flatMap((line) => [...line.matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => m[1])).filter((anchor) => !anchors.has(anchor));
    assert.deepEqual(broken, []);
  });

  it('README settings table lists every setting with its default', () => {
    const rows = settingRows();
    assert.deepEqual([...rows.keys()].filter((key) => !(key in SETTINGS)), [], 'README rows without a setting');
    for (const [key, setting] of Object.entries(SETTINGS)) {
      const row = rows.get(key);
      assert.ok(row, `${key} is missing from the README settings table`);
      const value = setting.default;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        const shown = value === '' ? '""' : String(value);
        assert.equal(row[2], `\`${shown}\``, key);
      } else if (key === 'aiSlopGuard.languages') {
        assert.deepEqual(value, [...SUPPORTED_VSCODE_LANGUAGE_IDS], key);
        assert.equal(row[2], 'all supported ids', key);
      } else if (Array.isArray(value)) {
        assert.equal(row[2], value.length === 0 ? '`[]`' : value.map((item) => `\`${String(item)}\``).join(', '), key);
      }
    }
  });

  it('README settings table shows the type and the description of package.nls.json', () => {
    const rows = settingRows();
    for (const [key, setting] of Object.entries(SETTINGS)) {
      const row = rows.get(key);
      assert.ok(row, key);
      const notes: string[] = [];
      if (setting.minimum !== undefined && setting.maximum !== undefined) {
        notes.push(`${setting.minimum}–${setting.maximum}`);
      } else if (setting.minimum !== undefined) {
        notes.push(`≥ ${setting.minimum}`);
      }
      if (setting.scope === 'machine') {
        notes.push('machine');
      }
      const type = expectedType(setting);
      assert.equal(row[1], notes.length > 0 ? `${type} (${notes.join(', ')})` : type, `${key}: type`);
      assert.ok(setting.markdownDescription, key);
      const description = [
        localized(setting.markdownDescription),
        ...(setting.enumDescriptions ?? []).map((text, i) => `\`${setting.enum?.[i]}\` – ${localized(text)}`),
      ].join('<br>');
      assert.equal(row[3], description, `${key}: description`);
    }
  });

  it('package.json setting defaults match the engine defaults', () => {
    const options = defaultOptions();
    assert.equal(SETTINGS['aiSlopGuard.todo.referencePattern'].default, DEFAULT_TODO_REFERENCE_PATTERN);
    assert.deepEqual(SETTINGS['aiSlopGuard.debug.consoleMethods'].default, options.consoleMethods);
    assert.equal(SETTINGS['aiSlopGuard.debug.flagPrint'].default, options.flagPrint);
    assert.equal(SETTINGS['aiSlopGuard.todo.requireReference'].default, options.todoRequireReference);
    assert.deepEqual(SETTINGS['aiSlopGuard.comments.customPhrases'].default, options.customPhrases);
    assert.equal(SETTINGS['aiSlopGuard.comments.checkDocComments'].default, options.checkDocComments);
    assert.equal(SETTINGS['aiSlopGuard.unused.ignorePattern'].default, options.unusedIgnorePattern);
    for (const meta of Object.values(RULE_META)) {
      assert.equal(SETTINGS[`aiSlopGuard.rules.${meta.settingKey}`]?.default, meta.defaultSeverity, meta.id);
    }
  });

  it('README rule sections and Slop Score weights match the rule metadata', () => {
    const prose = proseLines(README);
    const weights = prose.find((line) => line.includes('Rule weights:')) ?? '';
    for (const meta of Object.values(RULE_META)) {
      assert.ok(prose.includes(`<a id="${meta.id}"></a>`), `${meta.id}: anchor`);
      assert.ok(prose.includes(`### \`${meta.id}\`: ${meta.title}`), `${meta.id}: heading`);
      const header = `**Category:** ${CATEGORY_TITLES[meta.category]} · **Default severity:** ${meta.defaultSeverity} · `;
      const line = prose.find((l) => l.startsWith(header) && l.includes(`**Setting:** \`aiSlopGuard.rules.${meta.settingKey}\``));
      assert.ok(line, `${meta.id}: category, severity and setting line`);
      assert.ok(weights.includes(`\`${meta.id}\` ${meta.weight}`), `${meta.id}: weight`);
    }
  });

  it('README before/after examples are exactly what the safe fixes produce', () => {
    const diffs = codeBlocks(README).filter((block) => block.lang === 'diff');
    assert.ok(diffs.length >= 5);
    for (const { body } of diffs) {
      const { before, after } = diffSides(body);
      const result = scanText(before, diffLanguage(before), defaultOptions());
      assert.ok(result);
      const fixed = fixText(before, result.issues.filter((issue) => issue.fix?.safety === 'safe')).text;
      assert.equal(fixed, after);
    }
  });

  it('README lists exactly the npm scripts of package.json, and the docs run only scripts that exist', () => {
    const scripts = Object.keys(MANIFEST.scripts).filter((name) => name !== 'vscode:prepublish');
    const listed = proseLines(README)
      .map((line) => /^\|\s*`npm (?:run ([\w:-]+)|(test))\b/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => m[1] ?? m[2]);
    assert.deepEqual([...listed].sort(), [...scripts].sort());
    for (const doc of [README, CONTRIBUTING]) {
      for (const match of doc.matchAll(/\bnpm run ([\w:-]+)/g)) {
        assert.ok(match[1] in MANIFEST.scripts, `npm run ${match[1]}`);
      }
    }
  });

  it('README names every command-palette command by its title', () => {
    const hidden = new Set(MANIFEST.contributes.menus.commandPalette.filter((entry) => entry.when === 'false').map((entry) => entry.command));
    for (const { command, title } of MANIFEST.contributes.commands) {
      if (hidden.has(command)) {
        continue;
      }
      const name = localized(title);
      assert.ok(README.includes(`**AI Slop Guard: ${name}**`) || README.includes(`/ **${name}** |`), `${command}: ${name}`);
    }
  });

  it('README directive examples for statement removal match what the fixes do', () => {
    const paragraph = proseLines(README).find((line) => line.startsWith('Deleting a statement must not change')) ?? '';
    const fixOf = (comment: string): Issue['fix'] => {
      const text = comment.startsWith('#')
        ? `def f(x):\n    print(x)  ${comment}\n    return x\n`
        : `export function f(x) {\n  console.log(x); ${comment}\n  return x;\n}\n`;
      const issue = scanText(text, comment.startsWith('#') ? 'python' : 'typescript', defaultOptions())?.issues.find((i) => i.ruleId === 'debug-statement');
      assert.ok(issue, comment);
      return issue.fix;
    };
    // [as written in the README, a comment that does not also mark the output as intended]
    const deletedWithLine = [
      ['`// eslint-disable-line`', '// eslint-disable-line no-undef'],
      ['`# noqa`', '# noqa: E501'],
      ['`# type: ignore`', '# type: ignore'],
      ['`# pyright: ignore`', '# pyright: ignore'],
      ['`# pragma: no cover`', '# pragma: no cover'],
      ['`# pylint: disable=…`', '# pylint: disable=invalid-name'],
    ];
    for (const [shown, comment] of deletedWithLine) {
      assert.ok(paragraph.includes(shown), shown);
      assert.equal(fixOf(comment)?.safety, 'safe', comment);
    }
    for (const [shown, comment] of [
      ['// @ts-expect-error`', '// @ts-expect-error'],
      ['`# pylint: disable-next=…`', '# pylint: disable-next=invalid-name'],
      ['`# fmt: skip`', '# fmt: skip'],
    ]) {
      assert.ok(paragraph.includes(shown), shown);
      assert.equal(fixOf(comment), undefined, comment);
    }
  });

  it('CONTRIBUTING pushes release tags in a way that reaches the remote', () => {
    const commands = [...CONTRIBUTING.matchAll(/`([^`]*\bgit tag\b[^`]*)`/g)].map((m) => m[1]);
    assert.ok(commands.length > 0);
    for (const command of commands) {
      if (command.includes('--follow-tags')) {
        assert.match(command, /\bgit tag (?:-a|-s|--annotate|--sign)\b/, `${command}: --follow-tags pushes only annotated tags`);
      }
    }
  });

  it('does not offer editor context menu commands in notebook cells or other unscanned documents', () => {
    const entries = MANIFEST.contributes.menus['editor/context'];
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      for (const scheme of ['vscode-notebook-cell', 'git', 'ai-slop-guard-preview']) {
        assert.match(entry.when ?? '', new RegExp(`(^|&&)\\s*resourceScheme != ${scheme}\\s*(&&|$)`), `${entry.command}: ${scheme}`);
      }
    }
  });
});
