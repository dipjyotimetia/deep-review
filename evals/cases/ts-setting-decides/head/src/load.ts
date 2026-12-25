import { settings } from "./settings";

export function load(url: string): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(settings.requestTimeout) });
}
