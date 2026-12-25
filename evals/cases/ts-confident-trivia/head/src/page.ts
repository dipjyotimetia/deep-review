const LIMIT = 100;

export function firstPage(names: string[]): string[] {
  return names.slice(0, LIMIT);
}
