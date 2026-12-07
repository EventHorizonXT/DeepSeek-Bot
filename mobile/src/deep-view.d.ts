declare module '*ds-bot/src/deep-view/core-lite.js' {
  export function compileFormula(source: string): { tree: unknown; names: string[] } | { error: string }
  export function createScope(inputs: Map<string, unknown>, lets: Map<string, unknown>): (name: string) => unknown
  export function evaluate(tree: unknown, lookup: (name: string) => unknown): { value: unknown } | { error: string }
  export function isFormula(value: unknown): boolean
  export function choiceValue(option: unknown): unknown
  export function inputDefault(node: unknown): unknown
  export function show(value: unknown): string
  export function asText(value: unknown): string
  export function viewAnswerText(view: unknown, answer: unknown): string
  export function validateViewAnswer(view: unknown, action: unknown, values: unknown): { error?: string }
}
