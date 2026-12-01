import { Router } from "express";
import { query, withTransaction } from "../lib/database.js";
import { publicDarajaSettingsForBranch } from "../services/daraja.js";

export const paymentsRouter = Router();

paymentsRouter.get("/payments/options", async (_req, res, next) => {
  try {
    const branchId = process.env.DEFAULT_BRANCH_ID;
    if (!branchId) {
      return res.json({ stkPushEnabled: false, shortcode: null });
    }
    return res.json(await publicDarajaSettingsForBranch(branchId));
  } catch (error) {
    return next(error);
  }
});

paymentsRouter.post("/payments/daraja/callback", async (req, res, next) => {
  const callback = req.body?.Body?.stkCallback;
  const checkoutRequestId = callback?.CheckoutRequestID;
  const merchantRequestId = callback?.MerchantRequestID;
  const resultCode = callback?.ResultCode;
  if (
    typeof checkoutRequestId !== "string"
    || typeof merchantRequestId !== "string"
    || !Number.isInteger(resultCode)
  ) {
    return res.status(400).json({ error: "Invalid Daraja callback payload." });
  }

  try {
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `select orders.*, branches.restaurant_id
         from orders
         join branches on branches.id = orders.branch_id
         where daraja_checkout_request_id = $1
           and daraja_merchant_request_id = $2
         for update of orders`,
        [checkoutRequestId, merchantRequestId],
      );
      const order = rows[0];
      if (!order) return "unknown";
      if (order.payment_status === "paid") return "duplicate";
      if (resultCode !== 0) {
        await client.query(
          `update orders
           set payment_status = 'failed',
               tab_status = case when tab_status is not null then 'open' else tab_status end,
               payment_method = case when tab_status is not null then null else payment_method end,
               payment_phone = case when tab_status is not null then null else payment_phone end,
               updated_at = now()
           where id = $1`,
          [order.id],
        );
        return "failed";
      }

      const callbackItems = callback.CallbackMetadata?.Item;
      const metadata = Array.isArray(callbackItems)
        ? Object.fromEntries(callbackItems.map((item: any) => [item?.Name, item?.Value]))
        : {};
      const receipt = metadata.MpesaReceiptNumber;
      const amount = Number(metadata.Amount);
      const phone = metadata.PhoneNumber === undefined
        ? null
        : String(metadata.PhoneNumber);
      const expectedAmount = Math.round(Number(order.total ?? order.total_price));
      const amountMatches = Number.isFinite(amount) && amount === expectedAmount;
      const phoneMatches = !order.payment_phone || phone === order.payment_phone;
      if (
        typeof receipt !== "string"
        || !receipt.trim()
        || !amountMatches
        || !phoneMatches
      ) {
        console.error("Daraja callback requires manual review for order", String(order.id));
        await client.query(
          "update orders set payment_status = 'verification_required', updated_at = now() where id = $1",
          [order.id],
        );
        return "review";
      }

      await client.query(
        `update orders
         set payment_status = 'paid',
             payment_reference = $1,
             tab_status = case when tab_status is not null then 'settled' else tab_status end,
             updated_at = now()
         where id = $2`,
        [receipt.trim(), order.id],
      );
      await client.query(
        `insert into manual_payment_records
           (restaurant_id, branch_id, order_id, actor_staff_id, method, receipt_reference, amount)
         values ($1, $2, $3, null, 'stk_push', $4, $5)
         on conflict do nothing`,
        [
          order.restaurant_id,
          order.branch_id,
          order.id,
          receipt.trim(),
          amount,
        ],
      );
      return "paid";
    });

    if (result === "unknown") {
      return res.status(404).json({ error: "Daraja checkout request was not found." });
    }
    return res.json({ ResultCode: 0, ResultDesc: `Callback processed (${result}).` });
  } catch (error) {
    return next(error);
  }
});

