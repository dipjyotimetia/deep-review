export function summary(orders: number[]): string {
  if (orders.length === 0) return "No orders yet";
  return `${orders.length} orders, average ${average(orders).toFixed(2)}`;
}

/** Only called with at least one order. */
function average(orders: number[]): number {
  const sum = orders.reduce((a, b) => a + b, 0);
  return sum / orders.length;
}
