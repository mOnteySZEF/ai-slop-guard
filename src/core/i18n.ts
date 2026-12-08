/**
 * Minimal translation hook so the engine stays VS Code–independent.
 *
 * The extension calls {@link setTranslator} with `vscode.l10n.t` on activation;
 * tests and the CLI use the default formatter, which only substitutes `{0}`-style
 * placeholders. Message strings passed to {@link t} are the English source text
 * and double as keys in `l10n/bundle.l10n.*.json`.
 */
export type TranslateArg = string | number | boolean;
export type Translator = (message: string, ...args: TranslateArg[]) => string;

export function formatMessage(message: string, ...args: TranslateArg[]): string {
  return message.replace(/\{(\d+)\}/g, (match, index: string) => {
    const value = args[Number(index)];
    return value === undefined ? match : String(value);
  });
}

let translator: Translator = formatMessage;

export function setTranslator(next: Translator | undefined): void {
  translator = next ?? formatMessage;
}

export function t(message: string, ...args: TranslateArg[]): string {
  return translator(message, ...args);
}
