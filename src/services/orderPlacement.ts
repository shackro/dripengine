import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { query, withTransaction } from "../lib/database.js";
import { findOrCreateCustomer } from "./customers.js";
import { resolveCheckoutItems, type DishSelection, type ResolvedOrderItem } from "./menuCheckout.js";

export interface CheckoutInput {
  branchId?: string;
  restaurantId?: string;
  customerName?: string;
  customerPhone?: string;
  fulfillment: "dine_in" | "takeaway" | "delivery";
  tableId?: string;
  deliveryAddress?: string;
  paymentMethod?: "manual_mpesa" | "stk_push";
  paymentReference?: string;
  items: DishSelection[];
}

export interface NormalizedOrder {
  id: string;
  createdAt: string;
  updatedAt: string;
  customerName: string | null;
  customerPhone: string | null;
  fulfillment: "dine-in" | "takeaway" | "delivery";
  tableId: string | null;
  deliveryAddress: string | null;
  status: string;
  servedAt: string | null;
  paymentStatus: string;
  paymentMethod: string | null;
  paymentReference: string | null;
  tabStatus: string | null;
  riderName: string | null;
  riderPhone: string | null;
  channel: string;
  total: number;
  items: {
    dishId: string;
    name: string;
    qty: number;
    price: number;
    spiceLevel: string | null;
    specialInstructions: string | null;
    addons: { dishId: string; name: string; price: number; quantity: number }[];
  }[];
}

export class OrderPlacementError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export function normalizeOrder(row: any): NormalizedOrder {
  const rawItems = Array.isArray(row.items) ? row.items : [];
  return {
    id: String(row.id),
    createdAt: row.created_at ?? row.createdAt ?? "",
    updatedAt: row.updated_at ?? row.updatedAt ?? row.created_at ?? "",
    customerName: row.customer_name ?? null,
    customerPhone: row.customer_phone ?? null,
    fulfillment: (row.fulfillment ?? row.order_type) === "dine_in"
      ? "dine-in"
      : row.fulfillment ?? row.order_type,
    tableId: row.table_id ?? row.table_number ?? null,
    deliveryAddress: row.delivery_address ?? null,
    status: row.status ?? "pending",
    servedAt: row.served_at ?? null,
    paymentStatus: row.payment_status ?? "pending",
    paymentMethod: row.payment_method ?? null,
    paymentReference: row.payment_reference ?? null,
    tabStatus: row.tab_status ?? null,
    riderName: row.rider_name ?? null,
    riderPhone: row.rider_phone ?? null,
    channel: row.channel ?? "guest",
    total: Number(row.total ?? row.total_price ?? 0),
    items: rawItems.map((item: any) => ({
      dishId: item.dishId ?? item.cms_item_id,
      name: item.name,
      qty: Number(item.qty),
      price: Number(item.price),
      spiceLevel: item.spiceLevel ?? null,
      specialInstructions: item.specialInstructions ?? null,
      addons: Array.isArray(item.addons)
        ? item.addons.map((addon: any) => ({
            dishId: addon.dishId,
            name: addon.name,
            price: Number(addon.price),
            quantity: Number(addon.quantity),
          }))
        : [],
    })),
  };
}

export function calculateOrderTotal(items: ResolvedOrderItem[]): number {
  return Number(
    items
      .reduce(
        (sum, item) =>
          sum +
          item.qty *
            (item.price +
              item.addons.reduce(
                (addonSum, addon) => addonSum + addon.price * addon.quantity,
                0,
              )),
        0,
      )
      .toFixed(2),
  );
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "23505";
}

export async function placeOrder(input: CheckoutInput, options: {
  idempotencyKey?: string;
  channel?: "guest" | "staff";
  dineInTab?: boolean;
} = {}): Promise<{
  order: NormalizedOrder;
  restaurantId: string;
  trackingToken: string | null;
  whatsappUrl: string | null;
  customerId: string | null;
  whatsappPayload: string | null;
  reused: boolean;
}> {
  const branchId = input.branchId ?? process.env.DEFAULT_BRANCH_ID;
  if (!branchId) {
    throw new OrderPlacementError("No branch selected; configure DEFAULT_BRANCH_ID or send branchId", 503);
  }

  const { rows: branches } = await query<{
    id: string;
    restaurant_id: string;
    whatsapp_number: string | null;
  }>(
    `select branches.id, branches.restaurant_id, restaurants.whatsapp_number
     from branches
     join restaurants on restaurants.id = branches.restaurant_id
     where branches.id = $1`,
    [branchId],
  );
  const branch = branches[0];
  if (!branch) throw new OrderPlacementError("Branch not found", 404);
  if (input.restaurantId && branch.restaurant_id !== input.restaurantId) {
    throw new OrderPlacementError("Branch is outside this restaurant", 403);
  }

  const idempotencyKey = options.idempotencyKey?.trim();
  if (options.channel !== "staff" && idempotencyKey && idempotencyKey.length < 32) {
    throw new OrderPlacementError("A secure checkout token is required to place a customer order.", 400);
  }
  const trackingToken = options.channel === "staff"
    ? null
    : idempotencyKey ?? randomBytes(32).toString("base64url");
  const trackingTokenHash = trackingToken
    ? createHash("sha256").update(trackingToken).digest("hex")
    : null;
  if (idempotencyKey) {
    const { rows } = await query(
      "select * from orders where branch_id = $1 and idempotency_key = $2",
      [branchId, idempotencyKey],
    );
    const previous = rows[0];
    if (previous) {
      const whatsappPayload = previous.whatsapp_payload ?? null;
      return {
        order: normalizeOrder(previous),
        restaurantId: branch.restaurant_id,
        trackingToken: previous.tracking_token_hash === trackingTokenHash ? trackingToken : null,
        whatsappUrl:
          branch.whatsapp_number && whatsappPayload
            ? `https://wa.me/${branch.whatsapp_number}?text=${encodeURIComponent(whatsappPayload)}`
            : null,
        customerId: previous.customer_id ?? null,
        whatsappPayload,
        reused: true,
      };
    }
  }

  const resolved = await resolveCheckoutItems(input.items, branch.restaurant_id);
  if (!resolved.success) throw new OrderPlacementError(resolved.error, 400);
  const total = calculateOrderTotal(resolved.items);
  let customerId: string | null = null;
  if (input.customerPhone) customerId = await findOrCreateCustomer(input.customerPhone);

  const legacyItems = resolved.items.map((item) => ({
    ...item,
    cms_item_id: item.dishId,
  }));
  const whatsappText = `New ${input.fulfillment} order: ${resolved.items.map((item) => `${item.qty}x ${item.name}`).join(", ")}. Total KES ${total}`;
  const whatsappUrl = branch.whatsapp_number
    ? `https://wa.me/${branch.whatsapp_number}?text=${encodeURIComponent(whatsappText)}`
    : null;
  let created;
  const insertValues = [
    branchId,
    customerId,
    input.customerName ?? null,
    input.customerPhone ?? null,
    input.fulfillment,
    input.fulfillment,
    input.fulfillment === "dine_in" ? input.tableId ?? null : null,
    input.fulfillment === "dine_in" ? input.tableId ?? null : null,
    input.fulfillment === "delivery" ? input.deliveryAddress ?? null : null,
    JSON.stringify(legacyItems),
    total,
    total,
    options.channel ?? "guest",
    "pending",
    input.paymentMethod === "manual_mpesa" ? "verification_pending" : "pending",
    whatsappText,
    idempotencyKey ?? null,
    input.paymentMethod ?? null,
    input.paymentReference ?? null,
    trackingTokenHash,
    options.dineInTab ? "open" : null,
  ];
  const insertOrder = async (client?: PoolClient) => {
    const sql = `insert into orders (
         branch_id, customer_id, customer_name, customer_phone, order_type,
         fulfillment, table_number, table_id, delivery_address, items,
         total_price, total, channel, status, payment_status, whatsapp_payload,
         idempotency_key, payment_method, payment_reference, tracking_token_hash,
         tab_status
       )
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       returning *`;
    const { rows } = client
      ? await client.query(sql, insertValues)
      : await query(sql, insertValues);
    return rows[0];
  };
  try {
    if (options.dineInTab) {
      created = await withTransaction(async (client) => {
        const order = await insertOrder(client);
        await client.query(
          `insert into dine_in_tab_rounds
            (order_id, round_number, idempotency_key, items, amount)
           values ($1, 1, $2, $3::jsonb, $4)`,
          [
            order.id,
            `open:${idempotencyKey ?? order.id}`,
            JSON.stringify(legacyItems),
            total,
          ],
        );
        return order;
      });
    } else {
      created = await insertOrder();
    }
  } catch (error) {
    if (idempotencyKey && isUniqueViolation(error)) {
      const { rows } = await query(
        "select * from orders where branch_id = $1 and idempotency_key = $2",
        [branchId, idempotencyKey],
      );
      const duplicate = rows[0];
      if (duplicate) {
        const whatsappPayload = duplicate.whatsapp_payload ?? null;
        return {
          order: normalizeOrder(duplicate),
          restaurantId: branch.restaurant_id,
          trackingToken: duplicate.tracking_token_hash === trackingTokenHash ? trackingToken : null,
          whatsappUrl:
            branch.whatsapp_number && whatsappPayload
              ? `https://wa.me/${branch.whatsapp_number}?text=${encodeURIComponent(whatsappPayload)}`
              : null,
          customerId: duplicate.customer_id ?? null,
          whatsappPayload,
          reused: true,
        };
      }
    }
    if (
      typeof error === "object"
      && error !== null
      && "constraint" in error
      && error.constraint === "orders_one_open_dine_in_tab_per_table_uidx"
    ) {
      throw new OrderPlacementError("There is already an open tab for this table.", 409);
    }
    throw error;
  }

  return {
    order: normalizeOrder(created),
    restaurantId: branch.restaurant_id,
    trackingToken,
    whatsappUrl,
    customerId,
    whatsappPayload: whatsappText,
    reused: false,
  };
}
