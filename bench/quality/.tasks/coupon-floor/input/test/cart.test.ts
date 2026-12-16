import { expect, test } from "bun:test";
import { totalPence } from "../src/cart.ts";

test("a percent coupon comes off the goods, not the shipping", () => {
  const cart = { lines: [{ sku: "mug", pence: 1000, quantity: 2 }], coupon: { kind: "percent" as const, percent: 10 }, shippingPence: 300 };
  expect(totalPence(cart)).toBe(2100);
});
