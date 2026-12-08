/**
 * In-memory stand-in for the `vscode` module, used by the VS Code-layer unit
 * tests (installed by ./register.ts). It implements the API surface the
 * extension uses, with VS Code's semantics where they matter for correctness:
 *
 *  - documents normalise their line breaks to one EOL on load and normalise
 *    inserted text to it (like VS Code's text model),
 *  - positions are validated (clamped to the line) before they become offsets,
 *  - overlapping edits make `applyEdit` fail, successful edits bump `version`
 *    and fire `onDidChangeTextDocument`.
 *
 * Tests drive it through {@link mock} and reset it with {@link resetVscodeMock}.
 */

type Listener<T> = (event: T) => unknown;

export class Disposable {
  constructor(private readonly callOnDispose: () => void) {}

  static from(...items: Array<{ dispose(): unknown }>): Disposable {
    return new Disposable(() => items.forEach((item) => item.dispose()));
  }

  dispose(): void {
    this.callOnDispose();
  }
}

export class EventEmitter<T> {
  private listeners: Array<Listener<T>> = [];

  readonly event = (listener: Listener<T>): Disposable => {
    this.listeners.push(listener);
    return new Disposable(() => {
      this.listeners = this.listeners.filter((candidate) => candidate !== listener);
    });
  };

  get listenerCount(): number {
    return this.listeners.length;
  }

  fire(value: T): void {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }

  dispose(): void {
    this.listeners = [];
  }
}

interface UriComponents {
  scheme: string;
  authority?: string;
  path?: string;
  query?: string;
  fragment?: string;
}

export class Uri {
  readonly scheme: string;
  readonly authority: string;
  readonly path: string;
  readonly query: string;
  readonly fragment: string;

  private constructor(components: UriComponents) {
    this.scheme = components.scheme;
    this.authority = components.authority ?? '';
    this.path = components.path ?? '';
    this.query = components.query ?? '';
    this.fragment = components.fragment ?? '';
  }

  static parse(value: string): Uri {
    const match = /^([A-Za-z][\w+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(value);
    if (!match) {
      throw new Error(`[UriError]: cannot parse ${value}`);
    }
    return new Uri({ scheme: match[1], authority: match[2], path: decodeURIComponent(match[3]), query: match[4], fragment: match[5] });
  }

  static file(fsPath: string): Uri {
    const slashed = fsPath.replace(/\\/g, '/');
    return new Uri({ scheme: 'file', path: slashed.startsWith('/') ? slashed : `/${slashed}` });
  }

  static from(components: UriComponents): Uri {
    return new Uri(components);
  }

  static joinPath(base: Uri, ...segments: string[]): Uri {
    return base.with({ path: [base.path.replace(/\/$/, ''), ...segments].join('/') });
  }

  get fsPath(): string {
    return this.path;
  }

  with(change: Partial<UriComponents>): Uri {
    return new Uri({
      scheme: change.scheme ?? this.scheme,
      authority: change.authority ?? this.authority,
      path: change.path ?? this.path,
      query: change.query ?? this.query,
      fragment: change.fragment ?? this.fragment,
    });
  }

  toString(): string {
    const hierarchical = this.authority !== '' || this.scheme === 'file';
    const head = hierarchical ? `${this.scheme}://${this.authority}` : `${this.scheme}:`;
    const query = this.query ? `?${this.query}` : '';
    const fragment = this.fragment ? `#${this.fragment}` : '';
    return `${head}${encodeURI(this.path)}${query}${fragment}`;
  }

  toJSON(): UriComponents {
    return { scheme: this.scheme, authority: this.authority, path: this.path, query: this.query, fragment: this.fragment };
  }
}

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}

  isEqual(other: Position): boolean {
    return this.line === other.line && this.character === other.character;
  }

  isBefore(other: Position): boolean {
    return this.line < other.line || (this.line === other.line && this.character < other.character);
  }

  compareTo(other: Position): number {
    return this.line - other.line || this.character - other.character;
  }
}

export class Range {
  readonly start: Position;
  readonly end: Position;

  constructor(startOrLine: Position | number, endOrCharacter: Position | number, endLine?: number, endCharacter?: number) {
    if (typeof startOrLine === 'number' && typeof endOrCharacter === 'number') {
      this.start = new Position(startOrLine, endOrCharacter);
      this.end = new Position(endLine ?? startOrLine, endCharacter ?? endOrCharacter);
    } else {
      this.start = startOrLine as Position;
      this.end = endOrCharacter as Position;
    }
  }

  get isEmpty(): boolean {
    return this.start.isEqual(this.end);
  }

  isEqual(other: Range): boolean {
    return this.start.isEqual(other.start) && this.end.isEqual(other.end);
  }
}

export class Selection extends Range {
  constructor(anchor: Position, active: Position) {
    super(anchor, active);
  }
}

export class ThemeIcon {
  static readonly File = new ThemeIcon('file');

  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class MarkdownString {
  constructor(
    public value = '',
    readonly supportThemeIcons = false,
  ) {}

  appendMarkdown(value: string): this {
    this.value += value;
    return this;
  }

  appendText(value: string): this {
    this.value += value.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
    return this;
  }

  appendCodeblock(code: string, language = ''): this {
    this.value += `\n\`\`\`${language}\n${code}\n\`\`\`\n`;
    return this;
  }
}

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export enum TreeItemCheckboxState {
  Unchecked = 0,
  Checked = 1,
}

export class TreeItem {
  label?: string;
  resourceUri?: Uri;
  id?: string;
  description?: string;
  tooltip?: string | MarkdownString;
  iconPath?: ThemeIcon;
  contextValue?: string;
  command?: { command: string; title: string; arguments?: unknown[] };
  checkboxState?: TreeItemCheckboxState;

  constructor(
    labelOrUri: string | Uri,
    public collapsibleState = TreeItemCollapsibleState.None,
  ) {
    if (typeof labelOrUri === 'string') {
      this.label = labelOrUri;
    } else {
      this.resourceUri = labelOrUri;
    }
  }
}

export enum DiagnosticSeverity {
  Error = 0,
  Warning = 1,
  Information = 2,
  Hint = 3,
}

export enum DiagnosticTag {
  Unnecessary = 1,
  Deprecated = 2,
}

export class Diagnostic {
  source?: string;
  code?: string | number | { value: string | number; target: Uri };
  tags?: DiagnosticTag[];

  constructor(
    public range: Range,
    public message: string,
    public severity = DiagnosticSeverity.Error,
  ) {}
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

export enum EndOfLine {
  LF = 1,
  CRLF = 2,
}

export class CodeActionKind {
  static readonly Empty = new CodeActionKind('');
  static readonly QuickFix = new CodeActionKind('quickfix');
  static readonly Refactor = new CodeActionKind('refactor');
  static readonly Source = new CodeActionKind('source');
  static readonly SourceOrganizeImports = new CodeActionKind('source.organizeImports');
  static readonly SourceFixAll = new CodeActionKind('source.fixAll');

  constructor(readonly value: string) {}

  append(part: string): CodeActionKind {
    return new CodeActionKind(this.value ? `${this.value}.${part}` : part);
  }

  contains(other: CodeActionKind): boolean {
    return this.value === '' || this.value === other.value || other.value.startsWith(`${this.value}.`);
  }

  intersects(other: CodeActionKind): boolean {
    return this.contains(other) || other.contains(this);
  }
}

export class CodeAction {
  edit?: WorkspaceEdit;
  diagnostics?: Diagnostic[];
  isPreferred?: boolean;

  constructor(
    readonly title: string,
    readonly kind?: CodeActionKind,
  ) {}
}

/** Metadata VS Code accepts per workspace-edit entry. */
export interface EntryMetadata {
  needsConfirmation: boolean;
  label: string;
  description?: string | boolean;
}

/** One recorded text edit of a {@link WorkspaceEdit}. */
export interface RecordedTextEdit {
  kind: 'insert' | 'delete' | 'replace';
  uri: Uri;
  range: Range;
  newText: string;
  metadata?: EntryMetadata;
}

export class WorkspaceEdit {
  readonly textEdits: RecordedTextEdit[] = [];

  get size(): number {
    return new Set(this.textEdits.map((edit) => edit.uri.toString())).size;
  }

  replace(uri: Uri, range: Range, newText: string, metadata?: EntryMetadata): void {
    this.textEdits.push({ kind: 'replace', uri, range, newText, metadata });
  }

  insert(uri: Uri, position: Position, newText: string, metadata?: EntryMetadata): void {
    this.textEdits.push({ kind: 'insert', uri, range: new Range(position, position), newText, metadata });
  }

  delete(uri: Uri, range: Range, metadata?: EntryMetadata): void {
    this.textEdits.push({ kind: 'delete', uri, range, newText: '', metadata });
  }

  has(uri: Uri): boolean {
    return this.textEdits.some((edit) => edit.uri.toString() === uri.toString());
  }
}

export class TabInputText {
  constructor(readonly uri: Uri) {}
}

export class TabInputTextDiff {
  constructor(
    readonly original: Uri,
    readonly modified: Uri,
  ) {}
}

// ---------------------------------------------------------------------- documents

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13 && text.charCodeAt(i + 1) === 10) {
      i++;
    }
    if (ch === 13 || ch === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** VS Code's rule: CRLF when more than half of the line breaks contain a CR. */
function dominantEol(text: string): '\n' | '\r\n' {
  const all = text.match(/\r\n|\r|\n/g) ?? [];
  const withCr = all.filter((eol) => eol.includes('\r')).length;
  return all.length > 0 && withCr > all.length / 2 ? '\r\n' : '\n';
}

/** A content change as VS Code reports it in `onDidChangeTextDocument`. */
export interface MockContentChange {
  range: Range;
  rangeOffset: number;
  rangeLength: number;
  text: string;
}

export interface MockLine {
  lineNumber: number;
  text: string;
  range: Range;
  rangeIncludingLineBreak: Range;
  isEmptyOrWhitespace: boolean;
}

/** Text document with VS Code's line-break, position-validation and versioning rules. */
export class MockTextDocument {
  version = 1;
  isClosed = false;
  isDirty = false;
  private text: string;
  private starts: number[];
  private readonly lineBreak: '\n' | '\r\n';

  constructor(
    readonly uri: Uri,
    text: string,
    public languageId: string,
  ) {
    this.lineBreak = dominantEol(text);
    this.text = text.replace(/\r\n|\r|\n/g, this.lineBreak);
    this.starts = lineStartsOf(this.text);
  }

  get fileName(): string {
    return this.uri.fsPath;
  }

  get isUntitled(): boolean {
    return this.uri.scheme === 'untitled';
  }

  get eol(): EndOfLine {
    return this.lineBreak === '\r\n' ? EndOfLine.CRLF : EndOfLine.LF;
  }

  get lineCount(): number {
    return this.starts.length;
  }

  getText(range?: Range): string {
    return range ? this.text.slice(this.offsetAt(range.start), this.offsetAt(range.end)) : this.text;
  }

  lineAt(lineOrPosition: number | Position): MockLine {
    const line = typeof lineOrPosition === 'number' ? lineOrPosition : lineOrPosition.line;
    if (line < 0 || line >= this.lineCount) {
      throw new Error(`Illegal value for line: ${line}`);
    }
    const text = this.text.slice(this.starts[line], this.starts[line] + this.lineLength(line));
    const end = new Position(line, text.length);
    const nextStart = line + 1 < this.lineCount ? new Position(line + 1, 0) : end;
    return { lineNumber: line, text, range: new Range(new Position(line, 0), end), rangeIncludingLineBreak: new Range(new Position(line, 0), nextStart), isEmptyOrWhitespace: text.trim() === '' };
  }

  validatePosition(position: Position): Position {
    const line = Math.max(0, Math.min(position.line, this.lineCount - 1));
    const character = position.line > line ? this.lineLength(line) : Math.max(0, Math.min(position.character, this.lineLength(line)));
    return new Position(line, position.line < 0 ? 0 : character);
  }

  offsetAt(position: Position): number {
    const valid = this.validatePosition(position);
    return this.starts[valid.line] + valid.character;
  }

  positionAt(offset: number): Position {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let line = 0;
    while (line + 1 < this.starts.length && this.starts[line + 1] <= clamped) {
      line++;
    }
    return new Position(line, Math.min(clamped - this.starts[line], this.lineLength(line)));
  }

  /** Applies edits all at once, as VS Code's text model does; throws on overlapping ranges. */
  applyTextEdits(edits: ReadonlyArray<{ range: Range; newText: string }>): MockContentChange[] {
    const resolved = edits
      .map((edit, index) => ({ start: this.offsetAt(edit.range.start), end: this.offsetAt(edit.range.end), text: edit.newText.replace(/\r\n|\r|\n/g, this.lineBreak), index }))
      .sort((a, b) => a.end - b.end || a.start - b.start || a.index - b.index);
    for (let i = 1; i < resolved.length; i++) {
      if (resolved[i].start < resolved[i - 1].end) {
        throw new Error('Overlapping ranges are not allowed!');
      }
    }
    const changes = resolved.map((edit) => ({
      range: new Range(this.positionAt(edit.start), this.positionAt(edit.end)),
      rangeOffset: edit.start,
      rangeLength: edit.end - edit.start,
      text: edit.text,
    }));
    for (const edit of [...resolved].reverse()) {
      this.text = this.text.slice(0, edit.start) + edit.text + this.text.slice(edit.end);
    }
    this.starts = lineStartsOf(this.text);
    this.version++;
    this.isDirty = true;
    return changes.reverse();
  }

  private lineLength(line: number): number {
    const next = line + 1 < this.starts.length ? this.starts[line + 1] : this.text.length;
    let end = next;
    if (end > this.starts[line] && this.text.charCodeAt(end - 1) === 10) {
      end--;
    }
    if (end > this.starts[line] && this.text.charCodeAt(end - 1) === 13) {
      end--;
    }
    return end - this.starts[line];
  }
}

export interface MockTextEditor {
  document: MockTextDocument;
}

// ---------------------------------------------------------------------- UI objects

export interface MockTreeView {
  readonly id: string;
  readonly options: { treeDataProvider: unknown; manageCheckboxStateManually?: boolean; showCollapseAll?: boolean };
  message?: string;
  badge?: { value: number; tooltip: string };
  readonly checkboxEmitter: EventEmitter<{ items: ReadonlyArray<[unknown, TreeItemCheckboxState]> }>;
  readonly onDidChangeCheckboxState: EventEmitter<{ items: ReadonlyArray<[unknown, TreeItemCheckboxState]> }>['event'];
  readonly revealed: unknown[];
  reveal(element: unknown): Promise<void>;
  disposed: boolean;
  dispose(): void;
}

export interface MockStatusBarItem {
  id: string;
  name?: string;
  text: string;
  tooltip?: string | MarkdownString;
  command?: string;
  backgroundColor?: ThemeColor;
  visible: boolean;
  disposed: boolean;
  show(): void;
  hide(): void;
  dispose(): void;
}

export interface MockDiagnosticCollection {
  readonly name: string;
  readonly entries: Map<string, Diagnostic[]>;
  disposed: boolean;
  set(uri: Uri, diagnostics: readonly Diagnostic[]): void;
  delete(uri: Uri): void;
  clear(): void;
  get(uri: Uri): Diagnostic[] | undefined;
  dispose(): void;
}

export interface MockMessage {
  level: 'info' | 'warning' | 'error';
  text: string;
  items: string[];
}

export interface MockTab {
  input: unknown;
  label: string;
}

export interface MockTabGroup {
  tabs: MockTab[];
}

export interface MockLogOutputChannel {
  readonly name: string;
  readonly lines: string[];
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
  trace(message: string): void;
  appendLine(message: string): void;
  dispose(): void;
}

export interface MockWorkspaceFolder {
  uri: Uri;
  name: string;
  index: number;
}

interface CancellationToken {
  isCancellationRequested: boolean;
  onCancellationRequested: EventEmitter<void>['event'];
}

type CommandHandler = (...args: unknown[]) => unknown;

/** Answers `show*Message` calls that offer buttons (default: dismiss). */
export type MessageResponder = (message: MockMessage) => string | undefined;

function createState() {
  return {
    commands: new Map<string, CommandHandler>(),
    executed: [] as Array<{ id: string; args: unknown[] }>,
    contexts: new Map<string, unknown>(),
    messages: [] as MockMessage[],
    respond: (() => undefined) as MessageResponder,
    /** User settings by full key, e.g. `aiSlopGuard.fix.previewMode`. */
    config: new Map<string, unknown>(),
    /** Workspace settings (`.vscode/settings.json`); they win over user settings. */
    workspaceConfig: new Map<string, unknown>(),
    /** Default values contributed by extensions (`contributes.configuration`). */
    defaultConfig: new Map<string, unknown>(),
    documents: [] as MockTextDocument[],
    /** Files that `openTextDocument` can load: uri string → [text, languageId]. */
    disk: new Map<string, [string, string]>(),
    visibleTextEditors: [] as MockTextEditor[],
    activeTextEditor: undefined as MockTextEditor | undefined,
    workspaceFolders: undefined as MockWorkspaceFolder[] | undefined,
    isTrusted: true,
    treeViews: [] as MockTreeView[],
    statusBarItems: [] as MockStatusBarItem[],
    diagnosticCollections: [] as MockDiagnosticCollection[],
    outputChannels: [] as MockLogOutputChannel[],
    contentProviders: new Map<string, { provideTextDocumentContent(uri: Uri): string }>(),
    codeActionProviders: [] as unknown[],
    tabGroups: [{ tabs: [] }] as MockTabGroup[],
    /** Every `applyEdit` call: the edit, its options and whether it succeeded. */
    appliedEdits: [] as Array<{ edit: WorkspaceEdit; options?: { isRefactoring?: boolean }; applied: boolean }>,
    /** Result of edits shown in Refactor Preview (`isRefactoring`): true = the user applies them. */
    acceptRefactorPreview: true,
    /** Called before an edit is applied (tests use it to simulate concurrent typing). */
    beforeApplyEdit: undefined as (() => void) | undefined,
    /** Called while a file is loaded from disk by `openTextDocument` (simulates typing during the round trip). */
    whileLoading: undefined as ((uri: Uri) => void) | undefined,
    progressCancelled: false,
  };
}

const events = {
  onDidChangeActiveTextEditor: new EventEmitter<MockTextEditor | undefined>(),
  onDidChangeVisibleTextEditors: new EventEmitter<readonly MockTextEditor[]>(),
  onDidOpenTextDocument: new EventEmitter<MockTextDocument>(),
  onDidChangeTextDocument: new EventEmitter<{ document: MockTextDocument; contentChanges: readonly MockContentChange[]; reason: undefined }>(),
  onDidSaveTextDocument: new EventEmitter<MockTextDocument>(),
  onDidCloseTextDocument: new EventEmitter<MockTextDocument>(),
  onDidChangeConfiguration: new EventEmitter<{ affectsConfiguration(section: string): boolean }>(),
  onDidGrantWorkspaceTrust: new EventEmitter<void>(),
  onDidChangeTabs: new EventEmitter<{ opened: readonly MockTab[]; closed: readonly MockTab[]; changed: readonly MockTab[] }>(),
};

let state = createState();

function findDocument(uri: Uri): MockTextDocument | undefined {
  return state.documents.find((document) => !document.isClosed && document.uri.toString() === uri.toString());
}

function showMessage(level: MockMessage['level']) {
  return async (text: string, ...items: unknown[]): Promise<string | undefined> => {
    const message: MockMessage = { level, text, items: items.filter((item): item is string => typeof item === 'string') };
    state.messages.push(message);
    return message.items.length > 0 ? state.respond(message) : undefined;
  };
}

function createTreeView(id: string, options: MockTreeView['options']): MockTreeView {
  const checkboxEmitter = new EventEmitter<{ items: ReadonlyArray<[unknown, TreeItemCheckboxState]> }>();
  const view: MockTreeView = {
    id,
    options,
    checkboxEmitter,
    onDidChangeCheckboxState: checkboxEmitter.event,
    revealed: [],
    disposed: false,
    reveal: async (element) => {
      view.revealed.push(element);
    },
    dispose: () => {
      view.disposed = true;
      checkboxEmitter.dispose();
    },
  };
  state.treeViews.push(view);
  return view;
}

function createStatusBarItem(id: string): MockStatusBarItem {
  const item: MockStatusBarItem = {
    id,
    text: '',
    visible: false,
    disposed: false,
    show: () => {
      item.visible = true;
    },
    hide: () => {
      item.visible = false;
    },
    dispose: () => {
      item.disposed = true;
      item.visible = false;
    },
  };
  state.statusBarItems.push(item);
  return item;
}

function createDiagnosticCollection(name: string): MockDiagnosticCollection {
  const entries = new Map<string, Diagnostic[]>();
  const collection: MockDiagnosticCollection = {
    name,
    entries,
    disposed: false,
    set: (uri, diagnostics) => {
      entries.set(uri.toString(), [...diagnostics]);
    },
    delete: (uri) => {
      entries.delete(uri.toString());
    },
    clear: () => entries.clear(),
    get: (uri) => entries.get(uri.toString()),
    dispose: () => {
      collection.disposed = true;
      entries.clear();
    },
  };
  state.diagnosticCollections.push(collection);
  return collection;
}

function createOutputChannel(name: string): MockLogOutputChannel {
  const lines: string[] = [];
  const record = (level: string) => (message: string) => {
    lines.push(`[${level}] ${message}`);
  };
  const channel: MockLogOutputChannel = {
    name,
    lines,
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    trace: record('trace'),
    appendLine: record('line'),
    dispose: () => undefined,
  };
  state.outputChannels.push(channel);
  return channel;
}

async function executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
  state.executed.push({ id, args });
  if (id === 'setContext') {
    state.contexts.set(String(args[0]), args[1]);
    return undefined;
  }
  if (id === 'vscode.diff') {
    const [original, modified, label] = args as [Uri, Uri, string];
    const tab: MockTab = { input: new TabInputTextDiff(original, modified), label };
    state.tabGroups[0].tabs.push(tab);
    events.onDidChangeTabs.fire({ opened: [tab], closed: [], changed: [] });
    return undefined;
  }
  const handler = state.commands.get(id);
  return handler ? handler(...args) : undefined;
}

async function openTextDocument(uri: Uri): Promise<MockTextDocument> {
  const open = findDocument(uri);
  if (open) {
    return open;
  }
  const stored = state.disk.get(uri.toString());
  if (!stored) {
    throw new Error(`cannot open ${uri.toString()}`);
  }
  await Promise.resolve();
  state.whileLoading?.(uri);
  return findDocument(uri) ?? mock.openDocument(uri, stored[0], stored[1]);
}

function applyEditNow(edit: WorkspaceEdit): boolean {
  const byUri = new Map<string, RecordedTextEdit[]>();
  for (const textEdit of edit.textEdits) {
    byUri.set(textEdit.uri.toString(), [...(byUri.get(textEdit.uri.toString()) ?? []), textEdit]);
  }
  const targets: Array<[MockTextDocument, RecordedTextEdit[]]> = [];
  for (const edits of byUri.values()) {
    const document = findDocument(edits[0].uri);
    if (!document) {
      return false;
    }
    targets.push([document, edits]);
  }
  for (const [document, edits] of targets) {
    const contentChanges = document.applyTextEdits(edits);
    events.onDidChangeTextDocument.fire({ document, contentChanges, reason: undefined });
  }
  return true;
}

async function applyEdit(edit: WorkspaceEdit, options?: { isRefactoring?: boolean }): Promise<boolean> {
  state.beforeApplyEdit?.();
  let applied = false;
  if (!options?.isRefactoring || state.acceptRefactorPreview) {
    try {
      applied = applyEditNow(edit);
    } catch {
      applied = false;
    }
  }
  state.appliedEdits.push({ edit, options, applied });
  return applied;
}

/** Minimal glob support for `languages.match({ pattern })`: `**`, `*` and `?`. */
function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      source += '.*';
      i += pattern[i + 2] === '/' ? 2 : 1;
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

function configurationFor(section?: string) {
  const prefix = section ? `${section}.` : '';
  return {
    get: <T>(key: string, fallback?: T): T | undefined => {
      const full = `${prefix}${key}`;
      for (const store of [state.workspaceConfig, state.config, state.defaultConfig]) {
        if (store.has(full)) {
          return store.get(full) as T;
        }
      }
      return fallback;
    },
    has: (key: string) => state.config.has(`${prefix}${key}`) || state.workspaceConfig.has(`${prefix}${key}`),
    inspect: <T>(key: string) => {
      const full = `${prefix}${key}`;
      return {
        key: full,
        defaultValue: state.defaultConfig.get(full) as T | undefined,
        globalValue: state.config.get(full) as T | undefined,
        workspaceValue: state.workspaceConfig.get(full) as T | undefined,
      };
    },
    update: async (key: string, value: unknown) => {
      mock.setConfig(`${prefix}${key}`, value);
    },
  };
}

function relativePath(pathOrUri: string | Uri, includeWorkspaceFolder?: boolean): string {
  const uri = typeof pathOrUri === 'string' ? Uri.file(pathOrUri) : pathOrUri;
  const input = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
  const folders = state.workspaceFolders ?? [];
  const folder = folders.find((candidate) => uri.scheme === candidate.uri.scheme && uri.path.startsWith(`${candidate.uri.path}/`));
  if (!folder) {
    return input;
  }
  const relative = uri.path.slice(folder.uri.path.length + 1);
  return includeWorkspaceFolder !== false && folders.length > 1 ? `${folder.name}/${relative}` : relative;
}

export const l10n = {
  t: (message: string, ...args: unknown[]): string =>
    message.replace(/\{(\d+)\}/g, (match, index: string) => (args[Number(index)] === undefined ? match : String(args[Number(index)]))),
};

export const commands = {
  registerCommand: (id: string, handler: CommandHandler): Disposable => {
    if (state.commands.has(id)) {
      throw new Error(`command '${id}' already exists`);
    }
    state.commands.set(id, handler);
    return new Disposable(() => state.commands.delete(id));
  },
  executeCommand,
  getCommands: async () => [...state.commands.keys()],
};

export const window = {
  get activeTextEditor(): MockTextEditor | undefined {
    return state.activeTextEditor;
  },
  get visibleTextEditors(): readonly MockTextEditor[] {
    return state.visibleTextEditors;
  },
  onDidChangeActiveTextEditor: events.onDidChangeActiveTextEditor.event,
  onDidChangeVisibleTextEditors: events.onDidChangeVisibleTextEditors.event,
  showInformationMessage: showMessage('info'),
  showWarningMessage: showMessage('warning'),
  showErrorMessage: showMessage('error'),
  showTextDocument: async (document: MockTextDocument) => mock.showDocument(document),
  createTreeView,
  createStatusBarItem,
  createOutputChannel,
  withProgress: async <R>(_options: unknown, task: (progress: { report(value: unknown): void }, token: CancellationToken) => Promise<R>): Promise<R> => {
    const cancel = new EventEmitter<void>();
    return task({ report: () => undefined }, { isCancellationRequested: state.progressCancelled, onCancellationRequested: cancel.event });
  },
  tabGroups: {
    get all(): readonly MockTabGroup[] {
      return state.tabGroups;
    },
    onDidChangeTabs: events.onDidChangeTabs.event,
    close: async (tabs: MockTab | readonly MockTab[]): Promise<boolean> => {
      const list = Array.isArray(tabs) ? tabs : [tabs as MockTab];
      for (const group of state.tabGroups) {
        group.tabs = group.tabs.filter((tab) => !list.includes(tab));
      }
      events.onDidChangeTabs.fire({ opened: [], closed: list, changed: [] });
      return true;
    },
  },
};

export const workspace = {
  get workspaceFolders(): readonly MockWorkspaceFolder[] | undefined {
    return state.workspaceFolders;
  },
  get isTrusted(): boolean {
    return state.isTrusted;
  },
  get textDocuments(): readonly MockTextDocument[] {
    return state.documents.filter((document) => !document.isClosed);
  },
  getConfiguration: configurationFor,
  asRelativePath: relativePath,
  openTextDocument,
  applyEdit,
  registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(uri: Uri): string }): Disposable => {
    state.contentProviders.set(scheme, provider);
    return new Disposable(() => state.contentProviders.delete(scheme));
  },
  fs: {
    stat: async (uri: Uri) => {
      const text = findDocument(uri)?.getText() ?? state.disk.get(uri.toString())?.[0];
      if (text === undefined) {
        throw new Error(`EntryNotFound: ${uri.toString()}`);
      }
      return { type: 1, ctime: 0, mtime: 0, size: Buffer.byteLength(text) };
    },
  },
  onDidOpenTextDocument: events.onDidOpenTextDocument.event,
  onDidChangeTextDocument: events.onDidChangeTextDocument.event,
  onDidSaveTextDocument: events.onDidSaveTextDocument.event,
  onDidCloseTextDocument: events.onDidCloseTextDocument.event,
  onDidChangeConfiguration: events.onDidChangeConfiguration.event,
  onDidGrantWorkspaceTrust: events.onDidGrantWorkspaceTrust.event,
};

export const languages = {
  createDiagnosticCollection,
  registerCodeActionsProvider: (_selector: unknown, provider: unknown): Disposable => {
    state.codeActionProviders.push(provider);
    return new Disposable(() => {
      state.codeActionProviders = state.codeActionProviders.filter((candidate) => candidate !== provider);
    });
  },
  match: (selector: { pattern?: string }, document: MockTextDocument): number =>
    selector.pattern !== undefined && globToRegExp(selector.pattern).test(document.uri.path) ? 10 : 0,
};

/** Test controls: open / show / edit / close documents, change settings and inspect UI state. */
export const mock = {
  get state() {
    return state;
  },
  events,

  /** Registers a document as open (fires `onDidOpenTextDocument`). */
  openDocument(uri: Uri, text: string, languageId: string): MockTextDocument {
    const document = new MockTextDocument(uri, text, languageId);
    state.documents.push(document);
    events.onDidOpenTextDocument.fire(document);
    return document;
  },

  /** Makes `document` the active (and a visible) editor, firing the editor events. */
  showDocument(document: MockTextDocument): MockTextEditor {
    const editor = state.visibleTextEditors.find((candidate) => candidate.document === document) ?? { document };
    if (!state.visibleTextEditors.includes(editor)) {
      state.visibleTextEditors = [...state.visibleTextEditors, editor];
      events.onDidChangeVisibleTextEditors.fire(state.visibleTextEditors);
    }
    state.activeTextEditor = editor;
    events.onDidChangeActiveTextEditor.fire(editor);
    return editor;
  },

  /** Applies a user edit (bumps the version and fires the change event). */
  type(document: MockTextDocument, range: Range, text: string): void {
    const contentChanges = document.applyTextEdits([{ range, newText: text }]);
    events.onDidChangeTextDocument.fire({ document, contentChanges, reason: undefined });
  },

  /** Closes a document: removes its editors and fires the close events. */
  closeDocument(document: MockTextDocument): void {
    const visible = state.visibleTextEditors.filter((editor) => editor.document !== document);
    if (visible.length !== state.visibleTextEditors.length) {
      state.visibleTextEditors = visible;
      if (state.activeTextEditor?.document === document) {
        state.activeTextEditor = visible[visible.length - 1];
        events.onDidChangeActiveTextEditor.fire(state.activeTextEditor);
      }
      events.onDidChangeVisibleTextEditors.fire(visible);
    }
    document.isClosed = true;
    events.onDidCloseTextDocument.fire(document);
  },

  /** Sets a user (or workspace) setting by full key and fires `onDidChangeConfiguration`. */
  setConfig(key: string, value: unknown, target: 'user' | 'workspace' = 'user'): void {
    const store = target === 'user' ? state.config : state.workspaceConfig;
    if (value === undefined) {
      store.delete(key);
    } else {
      store.set(key, value);
    }
    events.onDidChangeConfiguration.fire({ affectsConfiguration: (section) => key === section || key.startsWith(`${section}.`) });
  },

  /** Total listeners still attached to the mock's global events (leak detection). */
  listenerCount(): number {
    return Object.values(events).reduce((sum, emitter) => sum + emitter.listenerCount, 0);
  },
};

/** Restores the pristine mock state (call in `beforeEach`). */
export function resetVscodeMock(): void {
  for (const emitter of Object.values(events)) {
    emitter.dispose();
  }
  state = createState();
}
