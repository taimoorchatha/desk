import { subtotalPence, totalPence } from "./cart.ts";
import { discountPence } from "./discount.ts";
import { formatPence } from "./money.ts";
import type { Cart } from "./types.ts";

export function receipt(cart: Cart): string[] {
  const lines = cart.lines.map((line) => `${line.quantity} x ${line.sku}  ${formatPence(line.pence * line.quantity)}`);
  const discount = discountPence(subtotalPence(cart), cart.coupon);
  if (discount > 0) lines.push(`Discount  -${formatPence(discount)}`);
  lines.push(`Shipping  ${formatPence(cart.shippingPence)}`);
  lines.push(`Total  ${formatPence(totalPence(cart))}`);
  return lines;
}
