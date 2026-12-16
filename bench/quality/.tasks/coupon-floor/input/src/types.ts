export type Line = { sku: string; pence: number; quantity: number };

export type Coupon = { kind: "percent"; percent: number } | { kind: "fixed"; pence: number };

export type Cart = { lines: Line[]; coupon?: Coupon; shippingPence: number };
