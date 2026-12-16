import { expect, test } from "bun:test";
import { totalPence } from "../src/cart.ts";
import { discountPence } from "../src/discount.ts";
import { formatPence } from "../src/money.ts";
import { receipt } from "../src/receipt.ts";

const lines = [{ sku: "pen", pence: 250, quantity: 4 }];

test("a fixed coupon smaller than the goods comes off whole", () => {
  expect(totalPence({ lines, coupon: { kind: "fixed", pence: 300 }, shippingPence: 100 })).toBe(800);
});

test("percent coupons round to whole pence, and no coupon takes nothing", () => {
  expect(discountPence(999, { kind: "percent", percent: 15 })).toBe(150);
  expect(discountPence(999, undefined)).toBe(0);
});

test("a receipt without a coupon has no discount line", () => {
  expect(receipt({ lines, shippingPence: 0 })).toEqual(["4 x pen  £10.00", "Shipping  £0.00", "Total  £10.00"]);
  expect(formatPence(-5)).toBe("-£0.05");
});
