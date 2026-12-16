import { discountPence } from "./discount.ts";
import type { Cart } from "./types.ts";

export function subtotalPence(cart: Cart): number {
  let total = 0;
  for (const line of cart.lines) total += line.pence * line.quantity;
  return total;
}

export function totalPence(cart: Cart): number {
  const subtotal = subtotalPence(cart);
  return subtotal - discountPence(subtotal, cart.coupon) + cart.shippingPence;
}
