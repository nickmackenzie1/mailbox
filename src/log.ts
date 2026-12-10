export function log(scope: string, ...args: unknown[]) {
  console.log(new Date().toISOString(), `[${scope}]`, ...args);
}
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
