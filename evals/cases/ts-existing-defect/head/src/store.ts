export async function saveOrder(order: { id: string }): Promise<void> {
  await fetch(`https://store.internal/orders/${order.id}`, { method: "PUT", signal: AbortSignal.timeout(5000) });
}
