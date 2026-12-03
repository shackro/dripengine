import { createHash, randomBytes } from "node:crypto";
import { Router } from "express";
import type { PoolClient } from "pg";
import { query, withTransaction } from "../lib/database.js";
import {
  appendDineInTabSchema,
  openDineInTabSchema,
  settleDineInTabSchema,
} from "../schemas/operationsSchemas.js";
import {
  calculateOrderTotal,
  normalizeOrder,
  OrderPlacementError,
  placeOrder,
} from "../services/orderPlacement.js";
import { resolveCheckoutItems } from "../services/menuCheckout.js";
import {
  getDarajaSettings,
  normalizeKenyanPhone,
  requestStkPush,
} from "../services/daraja.js";

export const tabsRouter = Router();

function getTrackingToken(value: unknown): string | null {
  return typeof value === "string" && value.length >= 32 && value.length <= 128
    ? value
    : null;
}

function hashTrackingToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function getIdempotencyKey(value: unknown): string | null {
  return typeof value === "string" && value.length >= 32 && value.length <= 128
    ? value
    : null;
}

function tabView(order: any, rounds: any[]) {
  const normalized = normalizeOrder(order);
  const settled = order.tab_status === "settled" || order.payment_status === "paid";
  return {
    ...normalized,
    tabStatus: order.tab_status,
    totalUnpaidAmount: settled ? 0 : normalized.total,
    rounds: rounds.map((round) => ({
      roundNumber: Number(round.round_number),
      items: round.items,
      amount: Number(round.amount),
      createdAt: round.created_at,
    })),
  };
}

async function getTabRounds(orderId: string, client?: PoolClient) {
  const sql = `select round_number, items, amount, created_at
               from dine_in_tab_rounds
               where order_id = $1
               order by round_number`;
  const { rows } = client
    ? await client.query(sql, [orderId])
    : await query(sql, [orderId]);
  return rows;
}

tabsRouter.post("/open", async (req, res, next) => {
  const parsed = openDineInTabSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });

  const suppliedKey = req.header("Idempotency-Key");
  if (suppliedKey && !getIdempotencyKey(suppliedKey)) {
    return res.status(400).json({ error: "Idempotency-Key must contain 32–128 characters." });
  }
  const trackingToken = getIdempotencyKey(suppliedKey) ?? randomBytes(32).toString("base64url");
  const branchId = parsed.data.branchId ?? process.env.DEFAULT_BRANCH_ID;
  if (!branchId) return res.status(503).json({ error: "No branch is configured for dine-in orders." });
  const tableId = parsed.data.tableId.toUpperCase();

  try {
    const result = await withTransaction(async (client) => {
      await client.query(
        "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [branchId, tableId],
      );
      const { rows: existingRows } = await client.query(
        `select *
         from orders
         where branch_id = $1
           and fulfillment = 'dine_in'
           and upper(table_id) = $2
           and tab_status in ('open', 'payment_requested')
         for update`,
        [branchId, tableId],
      );
      const existing = existingRows[0];
      if (existing) {
        if (
          existing.idempotency_key === trackingToken
          && existing.tracking_token_hash === hashTrackingToken(trackingToken)
        ) {
          return {
            order: existing,
            rounds: await getTabRounds(existing.id, client),
            reused: true,
          };
        }
        return { conflict: true as const };
      }

      const placed = await placeOrder(
        {
          ...parsed.data,
          fulfillment: "dine_in",
          tableId,
        },
        { idempotencyKey: trackingToken, dineInTab: true },
      );
      if (placed.reused && placed.order.tabStatus !== "open") {
        return { conflict: true as const };
      }
      const { rows: orderRows } = await client.query(
        "select * from orders where id = $1 for update",
        [placed.order.id],
      );
      if (!orderRows[0]) throw new Error("New dine-in tab could not be loaded.");
      return {
        order: orderRows[0],
        rounds: await getTabRounds(placed.order.id, client),
        reused: placed.reused,
      };
    });

    if ("conflict" in result) {
      return res.status(409).json({ error: "There is already an open tab for this table." });
    }
    return res.status(result.reused ? 200 : 201).json({
      success: true,
      ...tabView(result.order, result.rounds),
      trackingToken,
      message: `Tab opened for Table ${tableId}.`,
    });
  } catch (error) {
    if (error instanceof OrderPlacementError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    return next(error);
  }
});

tabsRouter.get("/:orderId", async (req, res, next) => {
  const trackingToken = getTrackingToken(req.header("X-Order-Tracking-Token"));
  if (!trackingToken) return res.status(404).json({ error: "Tab not found." });
  try {
    const { rows } = await query(
      `select * from orders
       where id = $1 and tracking_token_hash = $2 and tab_status is not null`,
      [String(req.params.orderId), hashTrackingToken(trackingToken)],
    );
    if (!rows[0]) return res.status(404).json({ error: "Tab not found." });
    return res.json(tabView(rows[0], await getTabRounds(rows[0].id)));
  } catch (error) {
    return next(error);
  }
});

tabsRouter.post("/:orderId/append", async (req, res, next) => {
  const trackingToken = getTrackingToken(req.header("X-Order-Tracking-Token"));
  if (!trackingToken) return res.status(404).json({ error: "Tab not found." });
  const idempotencyKey = getIdempotencyKey(req.header("Idempotency-Key"));
  if (!idempotencyKey) {
    return res.status(400).json({ error: "A 32–128 character Idempotency-Key is required for each round." });
  }
  const parsed = appendDineInTabSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  const orderId = String(req.params.orderId);
  const tokenHash = hashTrackingToken(trackingToken);

  try {
    const { rows: tabRows } = await query(
      `select orders.*, branches.restaurant_id
       from orders
       join branches on branches.id = orders.branch_id
       where orders.id = $1 and orders.tracking_token_hash = $2
         and orders.tab_status = 'open'`,
      [orderId, tokenHash],
    );
    const tab = tabRows[0];
    if (!tab) return res.status(404).json({ error: "Active tab not found." });

    const resolved = await resolveCheckoutItems(parsed.data.items, tab.restaurant_id);
    if (!resolved.success) return res.status(400).json({ error: resolved.error });
    const addedAmount = calculateOrderTotal(resolved.items);
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `select orders.*, branches.restaurant_id
         from orders
         join branches on branches.id = orders.branch_id
         where orders.id = $1 and orders.tracking_token_hash = $2
         for update of orders`,
        [orderId, tokenHash],
      );
      const order = rows[0];
      if (!order || order.tab_status !== "open") return { error: "inactive" as const };
      if (order.payment_status === "paid") return { error: "paid" as const };

      const { rows: existingRounds } = await client.query(
        `select round_number, amount
         from dine_in_tab_rounds
         where order_id = $1 and idempotency_key = $2`,
        [orderId, idempotencyKey],
      );
      if (existingRounds[0]) {
        const { rows: roundRows } = await client.query(
          "select * from orders where id = $1",
          [orderId],
        );
        return {
          order: roundRows[0],
          addedAmount: Number(existingRounds[0].amount),
          reused: true,
          roundNumber: Number(existingRounds[0].round_number),
        };
      }

      const { rows: roundCount } = await client.query(
        "select coalesce(max(round_number), 0) + 1 as next_round from dine_in_tab_rounds where order_id = $1",
        [orderId],
      );
      const roundNumber = Number(roundCount[0].next_round);
      const items = resolved.items.map((item) => ({ ...item, cms_item_id: item.dishId }));
      const { rows: updatedRows } = await client.query(
        `update orders
         set items = items || $1::jsonb,
             total = coalesce(total, total_price) + $2,
             total_price = coalesce(total, total_price) + $2,
            status = 'pending',
            served_at = null,
             updated_at = now()
         where id = $3
         returning *`,
        [JSON.stringify(items), addedAmount, orderId],
      );
      await client.query(
        `insert into dine_in_tab_rounds
          (order_id, round_number, idempotency_key, items, amount)
         values ($1, $2, $3, $4::jsonb, $5)`,
        [orderId, roundNumber, idempotencyKey, JSON.stringify(items), addedAmount],
      );
      return {
        order: updatedRows[0],
        addedAmount,
        reused: false,
        roundNumber,
      };
    });

    if ("error" in result) {
      return res.status(result.error === "paid" ? 409 : 404).json({
        error: result.error === "paid" ? "This tab has already been paid." : "Active tab not found.",
      });
    }
    const rounds = await getTabRounds(orderId);
    return res.status(result.reused ? 200 : 201).json({
      success: true,
      orderId,
      roundNumber: result.roundNumber,
      addedAmount: result.addedAmount,
      newRunningTotal: Number(result.order.total ?? result.order.total_price),
      tabStatus: result.order.tab_status,
      rounds,
      message: result.reused
        ? "This order round was already added."
        : "Items added to your tab and sent to the kitchen.",
    });
  } catch (error) {
    return next(error);
  }
});

tabsRouter.post("/:orderId/settle", async (req, res, next) => {
  const trackingToken = getTrackingToken(req.header("X-Order-Tracking-Token"));
  if (!trackingToken) return res.status(404).json({ error: "Tab not found." });
  const parsed = settleDineInTabSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  const orderId = String(req.params.orderId);
  const tokenHash = hashTrackingToken(trackingToken);

  try {
    const { rows: tabRows } = await query(
      `select orders.*, branches.restaurant_id
       from orders
       join branches on branches.id = orders.branch_id
       where orders.id = $1 and orders.tracking_token_hash = $2
         and orders.tab_status is not null`,
      [orderId, tokenHash],
    );
    const tab = tabRows[0];
    if (!tab) return res.status(404).json({ error: "Tab not found." });
    if (tab.payment_status === "paid" || tab.tab_status === "settled") {
      return res.json({ success: true, orderId, status: "SETTLED", total: Number(tab.total), message: "This tab is already settled." });
    }

    let phone: string | null = null;
    let darajaSettings = null;
    if (parsed.data.paymentMethod === "stk_push") {
      try {
        phone = normalizeKenyanPhone(parsed.data.customerPhone!);
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "Enter a valid M-Pesa phone number." });
      }
      darajaSettings = await getDarajaSettings(tab.restaurant_id);
      if (!darajaSettings) {
        return res.status(503).json({ error: "M-Pesa prompt is not configured for this restaurant." });
      }
    }

    const claim = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `select * from orders
         where id = $1 and tracking_token_hash = $2
         for update`,
        [orderId, tokenHash],
      );
      const order = rows[0];
      if (!order || !order.tab_status) return { error: "not_found" as const };
      if (order.tab_status === "settled" || order.payment_status === "paid") {
        return { alreadyPaid: true as const, order };
      }
      if (order.tab_status === "payment_requested") {
        return { error: "payment_pending" as const };
      }
      const nextPaymentStatus = parsed.data.paymentMethod === "manual_mpesa"
        ? "verification_pending"
        : parsed.data.paymentMethod === "stk_push" ? "initiating" : "pending";
      const { rows: updated } = await client.query(
        `update orders
         set tab_status = 'payment_requested',
             payment_method = $1,
             payment_status = $2,
             payment_reference = $3,
             payment_phone = $4,
             daraja_merchant_request_id = null,
             daraja_checkout_request_id = null,
             updated_at = now()
         where id = $5
         returning *`,
        [
          parsed.data.paymentMethod,
          nextPaymentStatus,
          parsed.data.paymentReference?.toUpperCase() ?? null,
          phone,
          orderId,
        ],
      );
      return { order: updated[0] };
    });

    if ("error" in claim) {
      return claim.error === "not_found"
        ? res.status(404).json({ error: "Tab not found." })
        : res.status(409).json({ error: "Payment is already being processed for this tab." });
    }
    if ("alreadyPaid" in claim) {
      return res.json({ success: true, orderId, status: "SETTLED", total: Number(claim.order.total), message: "This tab is already settled." });
    }

    if (parsed.data.paymentMethod === "stk_push" && darajaSettings && phone) {
      try {
        const push = await requestStkPush(
          darajaSettings,
          orderId,
          Number(claim.order.total ?? claim.order.total_price),
          phone,
        );
        await query(
          `update orders
           set payment_status = 'pending',
               daraja_merchant_request_id = $1,
               daraja_checkout_request_id = $2,
               updated_at = now()
           where id = $3 and tab_status = 'payment_requested'`,
          [push.merchantRequestId, push.checkoutRequestId, orderId],
        );
        return res.status(202).json({
          success: true,
          orderId,
          status: "STK_SENT",
          total: Number(claim.order.total ?? claim.order.total_price),
          message: push.customerMessage,
        });
      } catch (error) {
        await query(
          `update orders
           set tab_status = 'open',
               payment_status = 'failed',
               payment_method = null,
               payment_phone = null,
               updated_at = now()
           where id = $1 and tab_status = 'payment_requested'`,
          [orderId],
        );
        return res.status(502).json({
          error: error instanceof Error ? error.message : "The M-Pesa prompt could not be sent.",
        });
      }
    }

    const status = parsed.data.paymentMethod === "manual_mpesa"
      ? "MANUAL_VERIFY"
      : "CASH_REQUESTED";
    return res.status(202).json({
      success: true,
      orderId,
      status,
      total: Number(claim.order.total ?? claim.order.total_price),
      message: parsed.data.paymentMethod === "manual_mpesa"
        ? "M-Pesa receipt submitted. Staff must verify payment before the tab is closed."
        : "Cash settlement requested. Staff must record the payment before the tab is closed.",
    });
  } catch (error) {
    return next(error);
  }
});
