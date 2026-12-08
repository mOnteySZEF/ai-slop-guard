import * as assert from 'node:assert/strict';
import { DEFAULT_TODO_REFERENCE_PATTERN } from '../../../src/core';
import { readConfig } from '../../../src/services/config';
import { mock } from '../mocks/vscode';
import { resetWorkspace } from './harness';

describe('ui: settings', () => {
  beforeEach(resetWorkspace);

  it('validates and defaults every value', () => {
    mock.setConfig('aiSlopGuard.debounceMs', 1);
    mock.setConfig('aiSlopGuard.scanTrigger', 'sometimes');
    mock.setConfig('aiSlopGuard.rules.debugStatement', 'loud');
    mock.setConfig('aiSlopGuard.git.baseRef', '   ');
    mock.setConfig('aiSlopGuard.languages', ['python', 42, '']);
    const config = readConfig();
    assert.equal(config.debounceMs, 50);
    assert.equal(config.scanTrigger, 'onType');
    assert.equal(config.scanOptions.severities['debug-statement'], 'warning');
    assert.equal(config.git.baseRef, 'HEAD');
    assert.deepEqual(config.languages, ['python']);
  });

  // Regression: `.trim()` on a hand-written non-string value threw during activation.
  it('survives settings of the wrong type', () => {
    mock.setConfig('aiSlopGuard.git.baseRef', 5);
    mock.setConfig('aiSlopGuard.git.gitPath', true);
    const config = readConfig();
    assert.equal(config.git.baseRef, 'HEAD');
    assert.equal(config.git.gitPath, 'git');
  });

  it('honours workspace settings in trusted workspaces', () => {
    mock.setConfig('aiSlopGuard.todo.referencePattern', 'JIRA-\\d+', 'workspace');
    mock.setConfig('aiSlopGuard.git.gitPath', '/opt/git', 'workspace');
    const config = readConfig();
    assert.equal(config.scanOptions.todoReferencePattern, 'JIRA-\\d+');
    assert.equal(config.git.gitPath, '/opt/git');
  });

  // Regression: a repository opened in Restricted Mode could hang the extension
  // host with a catastrophically backtracking pattern in .vscode/settings.json.
  it('ignores workspace-defined regular expressions and git path in Restricted Mode', () => {
    mock.state.isTrusted = false;
    mock.setConfig('aiSlopGuard.todo.referencePattern', '(a+)+$', 'workspace');
    mock.setConfig('aiSlopGuard.unused.ignorePattern', '(a+)+$', 'workspace');
    mock.setConfig('aiSlopGuard.comments.customPhrases', ['(a+)+$'], 'workspace');
    mock.setConfig('aiSlopGuard.git.gitPath', '/tmp/evil', 'workspace');
    const config = readConfig();
    assert.equal(config.scanOptions.todoReferencePattern, DEFAULT_TODO_REFERENCE_PATTERN);
    assert.equal(config.scanOptions.unusedIgnorePattern, '^_');
    assert.deepEqual(config.scanOptions.customPhrases, []);
    assert.equal(config.git.gitPath, 'git');
  });

  it('keeps user-defined regular expressions in Restricted Mode', () => {
    mock.state.isTrusted = false;
    mock.setConfig('aiSlopGuard.unused.ignorePattern', '^(_|unused)');
    mock.setConfig('aiSlopGuard.comments.customPhrases', ['as requested']);
    const config = readConfig();
    assert.equal(config.scanOptions.unusedIgnorePattern, '^(_|unused)');
    assert.deepEqual(config.scanOptions.customPhrases, ['as requested']);
  });
});
