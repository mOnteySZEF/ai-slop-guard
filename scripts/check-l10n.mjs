// Verifies the translations:
//
// - every runtime UI string has a translation in each l10n bundle, with the same
//   `{0}`-style placeholders as the English text,
// - every `package.nls.<locale>.json` has exactly the keys of `package.nls.json`,
//   with the same placeholders per key,
// - every `%key%` the manifest (`package.json`) refers to exists in `package.nls.json`.
//
//   node scripts/check-l10n.mjs            report problems (exit 1 if there are any)
//   node scripts/check-l10n.mjs --write    add missing bundle keys (English text as placeholder) and drop stale ones
//
// Runtime strings are collected with the TypeScript compiler API from calls to
// `t('…')` (imported from core/i18n) and `vscode.l10n.t('…')` / `l10n.t('…')`
// whose first argument is a string literal.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const write = process.argv.includes('--write');
let problems = 0;

/** The distinct `{0}`-style placeholders of a message, sorted. */
function placeholders(text) {
  return [...new Set(String(text).match(/\{\d+\}/g) ?? [])].sort().join(' ');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function importsI18nT(sourceFile) {
  return sourceFile.statements.some(
    (s) =>
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      /(^|\/)i18n$/.test(s.moduleSpecifier.text) &&
      s.importClause?.namedBindings &&
      ts.isNamedImports(s.importClause.namedBindings) &&
      s.importClause.namedBindings.elements.some((e) => e.name.text === 't'),
  );
}

function isTranslateCall(node, usesCoreT) {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    return usesCoreT && callee.text === 't';
  }
  return ts.isPropertyAccessExpression(callee) && callee.name.text === 't' && /(^|\.)l10n$/.test(callee.expression.getText());
}

const strings = new Map();
for (const file of walk(path.join(root, 'src'))) {
  const text = fs.readFileSync(file, 'utf8');
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const usesCoreT = importsI18nT(sourceFile);
  const visit = (node) => {
    if (ts.isCallExpression(node) && isTranslateCall(node, usesCoreT)) {
      const first = node.arguments[0];
      if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
        const where = `${path.relative(root, file)}:${sourceFile.getLineAndCharacterOfPosition(first.getStart()).line + 1}`;
        if (!strings.has(first.text)) {
          strings.set(first.text, where);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

// Rule and category titles are translated through a variable (`l10n.t(meta.title)`),
// so collect them from their declarations in ruleMeta.ts.
{
  const metaFile = path.join(root, 'src', 'core', 'ruleMeta.ts');
  const metaSource = ts.createSourceFile(metaFile, fs.readFileSync(metaFile, 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.initializer)) {
      const key = node.name.getText(metaSource);
      const inCategoryTitles = node.parent?.parent && ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.name.getText(metaSource) === 'CATEGORY_TITLES';
      if (key === 'title' || inCategoryTitles) {
        strings.set(node.initializer.text, `src/core/ruleMeta.ts:${metaSource.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(metaSource);
}

const l10nDir = path.join(root, 'l10n');
const bundles = fs.existsSync(l10nDir) ? fs.readdirSync(l10nDir).filter((f) => /^bundle\.l10n\.[\w-]+\.json$/.test(f)) : [];
console.log(`${strings.size} translatable strings found in src/`);
for (const name of bundles) {
  const file = path.join(l10nDir, name);
  const bundle = readJson(file);
  const missing = [...strings.keys()].filter((k) => !(k in bundle));
  const stale = Object.keys(bundle).filter((k) => !strings.has(k));
  const mismatched = Object.keys(bundle).filter((k) => strings.has(k) && placeholders(k) !== placeholders(bundle[k]));
  if (!write) {
    problems += missing.length;
  }
  problems += mismatched.length;
  console.log(`\n${name}: ${missing.length} missing, ${stale.length} stale, ${mismatched.length} with different placeholders`);
  for (const k of missing) {
    console.log(`  + ${JSON.stringify(k)}  (${strings.get(k)})`);
  }
  for (const k of stale) {
    console.log(`  - ${JSON.stringify(k)}`);
  }
  for (const k of mismatched) {
    console.log(`  ! ${JSON.stringify(k)}: placeholders [${placeholders(k)}] but the translation has [${placeholders(bundle[k])}]`);
  }
  if (write) {
    const next = {};
    for (const k of [...strings.keys()].sort()) {
      next[k] = bundle[k] ?? k;
    }
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
    console.log(`  → ${name} updated`);
  }
}
if (bundles.length === 0) {
  console.log('No l10n bundles found.');
}

// Manifest translations: package.nls.json is the source of truth for the keys.
{
  const nlsFile = path.join(root, 'package.nls.json');
  const nls = readJson(nlsFile);
  const manifestKeys = new Map();
  const collect = (value, where) => {
    if (typeof value === 'string') {
      const match = /^%([^%\s]+)%$/.exec(value);
      if (match && !manifestKeys.has(match[1])) {
        manifestKeys.set(match[1], where);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => collect(item, `${where}[${i}]`));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        collect(item, where ? `${where}.${key}` : key);
      }
    }
  };
  collect(readJson(path.join(root, 'package.json')), '');
  const undefinedKeys = [...manifestKeys.keys()].filter((k) => !(k in nls));
  const unusedKeys = Object.keys(nls).filter((k) => !manifestKeys.has(k));
  problems += undefinedKeys.length;
  console.log(`\npackage.json: ${manifestKeys.size} %keys% referenced, ${undefinedKeys.length} missing from package.nls.json, ${unusedKeys.length} unused`);
  for (const k of undefinedKeys) {
    console.log(`  + %${k}%  (${manifestKeys.get(k)})`);
  }
  for (const k of unusedKeys) {
    console.log(`  - ${k}`);
  }

  const localized = fs.readdirSync(root).filter((f) => /^package\.nls\.[\w-]+\.json$/.test(f));
  for (const name of localized) {
    const translation = readJson(path.join(root, name));
    const missing = Object.keys(nls).filter((k) => !(k in translation));
    const extra = Object.keys(translation).filter((k) => !(k in nls));
    const mismatched = Object.keys(nls).filter((k) => k in translation && placeholders(nls[k]) !== placeholders(translation[k]));
    problems += missing.length + extra.length + mismatched.length;
    console.log(`\n${name}: ${missing.length} missing, ${extra.length} not in package.nls.json, ${mismatched.length} with different placeholders`);
    for (const k of missing) {
      console.log(`  + ${k}`);
    }
    for (const k of extra) {
      console.log(`  - ${k}`);
    }
    for (const k of mismatched) {
      console.log(`  ! ${k}: placeholders [${placeholders(nls[k])}] but the translation has [${placeholders(translation[k])}]`);
    }
  }
}

if (problems > 0) {
  console.log(`\n${problems} problem(s) found.`);
}
process.exitCode = problems > 0 ? 1 : 0;
