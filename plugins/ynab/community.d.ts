// Types for the helpers BB reuses from the pinned community package, which ships JavaScript only.
declare module 'ynab-mcp-server/dist/tools/match.js' {
  export function resolveName<T extends { name: string }>(query: string, candidates: T[], kind: string): T;
}

declare module 'ynab-mcp-server/dist/tools/money.js' {
  export function toMilliunits(amount: number): number;
  export function toDollars(milliunits: number, decimalDigits?: number): number;
}
