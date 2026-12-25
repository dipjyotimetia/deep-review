export interface Reading {
  sensor: string;
  value: number;
}

export function store(readings: Map<string, Reading>, next: Reading): void {
  readings.set(next.sensor, next);
}
