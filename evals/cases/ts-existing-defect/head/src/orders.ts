import { saveOrder } from "./store";

export async function createOrder(order: { id: string }): Promise<string> {
  saveOrder(order);
  console.info("order created", order.id);
  return order.id;
}
