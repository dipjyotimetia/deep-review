export function summary(orders: number[]): string {
  if (orders.length === 0) return "No orders yet";
  return `${orders.length} orders`;
}
