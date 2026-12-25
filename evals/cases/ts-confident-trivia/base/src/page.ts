const LIMIT = 100;

export function firstPage(names: string[]): string[] {
  const page = names.slice(0, LIMIT);
  return page;
}
