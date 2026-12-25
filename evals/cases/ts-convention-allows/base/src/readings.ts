export interface Reading {
  sensor: string;
  value: number;
}

export function store(readings: Map<string, Reading>, next: Reading): void {
  if (readings.has(next.sensor)) throw new Error("duplicate reading");
  readings.set(next.sensor, next);
}
