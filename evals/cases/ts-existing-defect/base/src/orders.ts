import { saveOrder } from "./store";

export async function createOrder(order: { id: string }): Promise<string> {
  saveOrder(order);
  return order.id;
}
