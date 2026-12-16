import type { Coupon } from "./types.ts";

// What a coupon takes off the goods. Shipping is never discounted.
export function discountPence(subtotal: number, coupon: Coupon | undefined): number {
  if (!coupon) return 0;
  if (coupon.kind === "percent") return Math.round((subtotal * coupon.percent) / 100);
  return coupon.pence;
}
