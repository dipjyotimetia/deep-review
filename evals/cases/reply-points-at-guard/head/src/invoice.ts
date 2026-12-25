export interface Line {
  price: number;
  quantity: number;
}

export function averagePrice(lines: Line[]): number {
  const total = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  return total / lines.length;
}
