import { Router } from "express";
import { createHash } from "node:crypto";
import { query } from "../lib/database.js";
import { createOrderSchema } from "../schemas/orderSchemas.js";
import { checkoutSchema } from "../schemas/operationsSchemas.js";
import { normalizeOrder, placeOrder, OrderPlacementError } from "../services/orderPlacement.js";
import {
  getDarajaSettings,
  normalizeKenyanPhone,
  requestStkPush,
} from "../services/daraja.js";

export const ordersRouter = Router();

function idempotencyKey(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.trim().slice(0, 128);
}

ordersRouter.post("/checkout", async (req, res, next) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  if (!parsed.data.paymentMethod) {
    return res.status(400).json({ error: "Choose manual M-Pesa or an M-Pesa prompt to continue." });
  }
  try {
    let orderInput = parsed.data;
    let darajaSettings = null;
    if (parsed.data.paymentMethod === "stk_push") {
      const branchId = parsed.data.branchId ?? process.env.DEFAULT_BRANCH_ID;
      if (!branchId) {
        return res.status(503).json({ error: "Online M-Pesa is not configured for this branch." });
      }
      const { rows } = await query<{ restaurant_id: string }>(
        "select restaurant_id from branches where id = $1",
        [branchId],
      );
      if (!rows[0]) return res.status(404).json({ error: "Branch not found." });
      darajaSettings = await getDarajaSettings(rows[0].restaurant_id);
      if (!darajaSettings) {
        return res.status(503).json({ error: "M-Pesa prompt is not configured. Choose manual M-Pesa or contact the restaurant." });
      }
      try {
        orderInput = {
          ...parsed.data,
          customerPhone: normalizeKenyanPhone(parsed.data.customerPhone!),
        };
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "Enter a valid M-Pesa phone number." });
      }
    }

    const result = await placeOrder(orderInput, {
      idempotencyKey: idempotencyKey(req.header("Idempotency-Key")),
    });
    let order = result.order;
    let paymentMessage: string | undefined;
    if (parsed.data.paymentMethod === "stk_push" && !result.reused && darajaSettings) {
      try {
        const push = await requestStkPush(
          darajaSettings,
          order.id,
          order.total,
          orderInput.customerPhone!,
        );
        const { rows } = await query(
          `update orders
           set payment_phone = $1,
               daraja_merchant_request_id = $2,
               daraja_checkout_request_id = $3,
               payment_status = 'pending',
               updated_at = now()
           where id = $4
           returning *`,
          [
            orderInput.customerPhone,
            push.merchantRequestId,
            push.checkoutRequestId,
            order.id,
          ],
        );
        order = normalizeOrder(rows[0]);
        paymentMessage = push.customerMessage;
      } catch (error) {
        await query(
          "update orders set payment_status = 'failed', updated_at = now() where id = $1",
          [order.id],
        );
        order = { ...order, paymentStatus: "failed" };
        paymentMessage = error instanceof Error
          ? error.message
          : "The M-Pesa prompt could not be sent. Contact the restaurant for manual payment.";
      }
    } else if (parsed.data.paymentMethod === "stk_push" && result.reused) {
      paymentMessage = order.paymentStatus === "failed"
        ? "The previous M-Pesa prompt failed. Contact the restaurant to arrange manual payment."
        : "Check your phone for the M-Pesa prompt.";
    }
    return res.status(result.reused ? 200 : 201).json({
      ...order,
      ...(result.trackingToken ? { trackingToken: result.trackingToken } : {}),
      ...(paymentMessage ? { paymentMessage } : {}),
      ...(result.whatsappUrl ? { whatsappUrl: result.whatsappUrl } : {}),
    });
  } catch (error) {
    if (error instanceof OrderPlacementError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    return next(error);
  }
});

ordersRouter.get("/:orderId/track", async (req, res, next) => {
  const token = req.header("X-Order-Tracking-Token");
  if (!token || token.length < 32 || token.length > 128) {
    return res.status(404).json({ error: "Order not found." });
  }
  const tokenHash = createHash("sha256").update(token).digest("hex");
  try {
    const { rows } = await query(
      `select * from orders
       where id = $1 and tracking_token_hash = $2`,
      [String(req.params.orderId), tokenHash],
    );
    if (!rows[0]) return res.status(404).json({ error: "Order not found." });
    return res.json(normalizeOrder(rows[0]));
  } catch (error) {
    return next(error);
  }
});

ordersRouter.post("/", async (req, res, next) => {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const input = parsed.data;
    const result = await placeOrder(
      {
        branchId: input.branch_id,
        customerPhone: input.customer_phone,
        fulfillment: input.order_type,
        tableId: input.table_number,
        deliveryAddress: input.delivery_address,
        items: input.items.map((item) => ({
          dishId: item.cms_item_id,
          quantity: item.qty,
        })),
      },
      { idempotencyKey: idempotencyKey(req.header("Idempotency-Key")) },
    );
    const order = {
      ...result.order,
      branch_id: input.branch_id,
      order_type: input.order_type,
      table_number: input.order_type === "dine_in" ? input.table_number ?? null : null,
      delivery_address: input.order_type === "delivery" ? input.delivery_address ?? null : null,
      total_price: result.order.total,
      created_at: result.order.createdAt,
      updated_at: result.order.updatedAt,
      customer_id: result.customerId,
      whatsapp_payload: result.whatsappPayload,
      items: result.order.items.map((item) => ({
        cms_item_id: item.dishId,
        name: item.name,
        price: item.price,
        qty: item.qty,
      })),
    };
    return res.status(result.reused ? 200 : 201).json({
      order,
      whatsapp_url: result.whatsappUrl,
    });
  } catch (error) {
    if (error instanceof OrderPlacementError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    return next(error);
  }
});
