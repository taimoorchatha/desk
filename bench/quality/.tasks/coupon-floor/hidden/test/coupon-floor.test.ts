import { expect, test } from "bun:test";
import { totalPence } from "../src/cart.ts";
import { discountPence } from "../src/discount.ts";
import { receipt } from "../src/receipt.ts";

const big = { kind: "fixed" as const, pence: 2000 };
const cart = { lines: [{ sku: "card", pence: 500, quantity: 3 }], coupon: big, shippingPence: 399 };

test("a fixed coupon bigger than the goods takes them to zero, and shipping is still charged", () => {
  expect(totalPence(cart)).toBe(399);
});

test("the discount is what was actually taken off", () => {
  expect(discountPence(1500, big)).toBe(1500);
  expect(receipt(cart)).toContain("Discount  -£15.00");
  expect(receipt(cart).at(-1)).toBe("Total  £3.99");
});

test("an empty basket with a coupon costs only shipping", () => {
  expect(totalPence({ lines: [], coupon: big, shippingPence: 250 })).toBe(250);
});
