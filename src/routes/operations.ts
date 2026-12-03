import { Router } from "express";
import { randomUUID } from "node:crypto";
import { query, withTransaction } from "../lib/database.js";
import { hashStaffPassword } from "../lib/staffCredentials.js";
import {
  allowRoles,
  allowWorkScreens,
  requireStaff,
  type StaffRole,
  type StaffWorkScreen,
} from "../middleware/staffAuth.js";
import {
  activeSchema,
  availabilitySchema,
  checkoutSchema,
  darajaSettingsSchema,
  paymentSchema,
  promotionSchema,
  showcaseSlideSchema,
  staffSchema,
  staffAccessSchema,
  statusSchema,
} from "../schemas/operationsSchemas.js";
import { publicMenuApiBaseUrl } from "../services/menuCatalog.js";
import { normalizeOrder, placeOrder, OrderPlacementError } from "../services/orderPlacement.js";
import { auditOperation, restaurantBranchIds } from "../services/operations.js";
import {
  getDarajaSettings,
  getDarajaSettingsMetadata,
  saveDarajaSettings,
} from "../services/daraja.js";
import {
  ensureOrderEventListener,
  subscribeToOrderChanges,
} from "../services/orderEvents.js";

export const operationsRouter = Router();
operationsRouter.use(requireStaff);

const ALL_MANAGER_WORK_SCREENS: StaffWorkScreen[] = ["admin", "staff", "kitchen"];
type StaffProfileRow = {
  id: string;
  email: string;
  display_name: string;
  role: StaffRole;
  active: boolean;
  restaurant_id: string;
  work_screens: StaffWorkScreen[];
  created_at?: string | Date;
};

function workScreensForRole(role: StaffRole, requested?: StaffWorkScreen[]): StaffWorkScreen[] {
  if (role === "owner" || role === "manager") return ALL_MANAGER_WORK_SCREENS;
  if (role === "admin") return ["admin"];
  const nonAdminScreens = requested?.filter((screen) => screen !== "admin");
  return nonAdminScreens?.length
    ? [...new Set(nonAdminScreens)]
    : role === "kitchen" ? ["kitchen"] : ["staff"];
}

function staffView(person: {
  id: string;
  email: string;
  display_name: string;
  role: StaffRole;
  active: boolean;
  restaurant_id: string;
  work_screens: StaffWorkScreen[];
  created_at?: string | Date;
}) {
  return {
    id: person.id,
    email: person.email,
    displayName: person.display_name,
    role: person.role,
    active: person.active,
    restaurantId: person.restaurant_id,
    workScreens: person.work_screens,
    ...(person.created_at ? { createdAt: person.created_at } : {}),
  };
}

operationsRouter.get("/events", allowWorkScreens("staff", "kitchen"), async (req, res, next) => {
  try {
    await ensureOrderEventListener();
  } catch (error) {
    return next(error);
  }

  const unsubscribe = subscribeToOrderChanges((event) => {
    if (event.restaurantId !== req.staff!.restaurantId || res.writableEnded || res.destroyed) return;
    res.write(`event: order\ndata: ${JSON.stringify({
      orderId: event.orderId,
      operation: event.operation,
    })}\n\n`);
  });
  const heartbeatId = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
  }, 25000);

  res.status(200).set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  res.write("event: ready\ndata: {}\n\n");

  res.on("close", () => {
    clearInterval(heartbeatId);
    unsubscribe();
  });
});

operationsRouter.get("/payments/daraja", allowRoles("owner", "manager"), async (req, res, next) => {
  try {
    return res.json(await getDarajaSettingsMetadata(req.staff!.restaurantId));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.put("/payments/daraja", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = darajaSettingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const hasAllCredentials = parsed.data.consumerKey
      && parsed.data.consumerSecret
      && parsed.data.passkey;
    const previous = hasAllCredentials
      ? null
      : await getDarajaSettings(req.staff!.restaurantId);
    const consumerKey = parsed.data.consumerKey ?? previous?.consumerKey;
    const consumerSecret = parsed.data.consumerSecret ?? previous?.consumerSecret;
    const passkey = parsed.data.passkey ?? previous?.passkey;
    if (!consumerKey || !consumerSecret || !passkey) {
      return res.status(400).json({ error: "Enter the consumer key, consumer secret, and passkey to configure Daraja." });
    }
    await saveDarajaSettings(req.staff!.restaurantId, req.staff!.id, {
      consumerKey,
      consumerSecret,
      passkey,
      shortcode: parsed.data.shortcode,
      accountType: parsed.data.accountType,
      environment: parsed.data.environment,
      callbackUrl: parsed.data.callbackUrl,
    });
    await auditOperation(req.staff!, "payment.daraja_configured", "payment_provider", req.staff!.restaurantId);
    return res.json(await getDarajaSettingsMetadata(req.staff!.restaurantId));
  } catch (error) {
    return next(error);
  }
});

function parseIdempotencyKey(value: unknown): string | undefined {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 128)
    : undefined;
}

function promotionView(row: any) {
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    title: row.title,
    description: row.description ?? null,
    imageUrl: row.image_url ?? null,
    active: row.active,
    startsAt: row.starts_at ?? null,
    endsAt: row.ends_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

operationsRouter.get(
  "/orders",
  allowRoles("owner", "manager", "cashier", "kitchen"),
  allowWorkScreens("staff", "kitchen"),
  async (req, res, next) => {
  try {
    const branchIds = await restaurantBranchIds(req.staff!.restaurantId);
    if (req.query.branchId && !branchIds.includes(String(req.query.branchId))) {
      return res.status(403).json({ error: "Branch is outside this restaurant" });
    }
    if (!branchIds.length) return res.json([]);
    const selectedBranchIds = req.query.branchId ? [String(req.query.branchId)] : branchIds;
    const values: unknown[] = [selectedBranchIds];
    let statusFilter = "";
    if (req.query.status) {
      values.push(String(req.query.status));
      statusFilter = "and status = $2";
    }
    const kitchenPaymentFilter = req.staff!.role === "kitchen"
      ? "and (payment_method is null or payment_status = 'paid')"
      : "";
    const { rows } = await query(
      `select * from orders
       where branch_id = any($1::uuid[]) ${statusFilter} ${kitchenPaymentFilter}
       order by created_at desc
       limit 200`,
      values,
    );
    return res.json(rows.map(normalizeOrder));
  } catch (error) {
    return next(error);
  }
  },
);

operationsRouter.post(
  "/orders",
  allowRoles("owner", "manager", "cashier"),
  allowWorkScreens("staff"),
  async (req, res, next) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const result = await placeOrder(
      { ...parsed.data, restaurantId: req.staff!.restaurantId },
      { idempotencyKey: parseIdempotencyKey(req.header("Idempotency-Key")), channel: "staff" },
    );
    if (!result.reused) {
      await auditOperation(req.staff!, "order.created", "order", result.order.id);
    }
    return res.status(result.reused ? 200 : 201).json(result.order);
  } catch (error) {
    if (error instanceof OrderPlacementError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    return next(error);
  }
  },
);

operationsRouter.patch(
  "/orders/:id/status",
  allowRoles("owner", "manager", "cashier", "kitchen"),
  allowWorkScreens("staff", "kitchen"),
  async (req, res, next) => {
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
    try {
      const result = await withTransaction(async (client) => {
        const { rows } = await client.query(
          `select orders.*
           from orders
           join branches on branches.id = orders.branch_id
           where orders.id = $1 and branches.restaurant_id = $2
           for update of orders`,
          [String(req.params.id), req.staff!.restaurantId],
        );
        const order = rows[0];
        if (!order) return { error: "not_found" as const };

        const nextStatuses: Record<string, string[]> = {
          pending: ["preparing", "cancelled"],
          confirmed: ["preparing", "cancelled"],
          preparing: ["ready", "cancelled"],
          ready: [order.fulfillment === "delivery" ? "out_for_delivery" : "served"],
          out_for_delivery: ["delivered"],
        };
        if (!nextStatuses[order.status]?.includes(parsed.data.status)) {
          return { error: "invalid_transition" as const };
        }
        if (
          parsed.data.status === "preparing"
          && ["manual_mpesa", "stk_push"].includes(order.payment_method)
          && order.payment_status !== "paid"
        ) {
          return { error: "payment_required" as const };
        }
        if (req.staff!.role === "kitchen" && !(
          (order.status === "pending" && parsed.data.status === "preparing")
          || (order.status === "preparing" && parsed.data.status === "ready")
        )) {
          return { error: "forbidden" as const };
        }

        const { rows: updated } = await client.query(
          `update orders
           set status = $1,
               rider_name = coalesce($2, rider_name),
               rider_phone = coalesce($3, rider_phone),
               served_at = case when $1 in ('served', 'delivered') then now() else served_at end,
               updated_at = now()
           where id = $4
           returning *`,
          [parsed.data.status, parsed.data.riderName ?? null, parsed.data.riderPhone ?? null, order.id],
        );
        return { order: updated[0] };
      });
      if ("error" in result) {
        if (result.error === "not_found") return res.status(404).json({ error: "Order not found" });
        if (result.error === "forbidden") return res.status(403).json({ error: "Kitchen staff cannot dispatch or deliver orders." });
        if (result.error === "payment_required") return res.status(409).json({ error: "Confirm payment before sending this order to the kitchen." });
        return res.status(409).json({ error: "Order cannot move to that status from its current stage." });
      }
      const data = result.order;
      await auditOperation(req.staff!, "order.status_changed", "order", String(req.params.id), {
        status: parsed.data.status,
      });
      return res.json(normalizeOrder(data));
    } catch (error) {
      return next(error);
    }
  },
);

operationsRouter.post(
  "/orders/:id/payment",
  allowRoles("owner", "manager", "cashier"),
  allowWorkScreens("staff"),
  async (req, res, next) => {
    const parsed = paymentSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
    try {
      const result = await withTransaction(async (client) => {
        const { rows } = await client.query(
          `select orders.*
           from orders
           join branches on branches.id = orders.branch_id
           where orders.id = $1
             and branches.restaurant_id = $2
           for update of orders`,
          [String(req.params.id), req.staff!.restaurantId],
        );
        const order = rows[0];
        if (!order) return null;
        if (order.payment_status === "paid") return { order, alreadyPaid: true };
        const submittedReference = parsed.data.receiptReference?.trim() || null;
        if (
          parsed.data.method === "manual_mpesa"
          && order.payment_method === "manual_mpesa"
          && order.payment_reference
          && submittedReference?.toUpperCase() !== String(order.payment_reference).toUpperCase()
        ) {
          return { referenceMismatch: true as const };
        }

        const now = new Date().toISOString();
        const { rows: updatedOrders } = await client.query(
          `update orders
           set payment_status = 'paid',
               payment_method = $1,
               payment_reference = coalesce($2, payment_reference),
                 tab_status = case when tab_status is not null then 'settled' else tab_status end,
               updated_at = $3
           where id = $4
           returning *`,
          [parsed.data.method, submittedReference, now, order.id],
        );
        await client.query(
          `insert into manual_payment_records
            (restaurant_id, branch_id, order_id, actor_staff_id, method, receipt_reference, amount)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            req.staff!.restaurantId,
            order.branch_id,
            order.id,
            req.staff!.id,
            parsed.data.method,
            submittedReference ?? order.payment_reference ?? null,
            Number(order.total ?? order.total_price ?? 0),
          ],
        );
        return { order: updatedOrders[0], alreadyPaid: false };
      });
      if (!result) return res.status(404).json({ error: "Order not found or payment could not be recorded" });
      if ("referenceMismatch" in result) {
        return res.status(400).json({ error: "The submitted receipt code does not match the customer's code." });
      }
      const data = result.order;
      if (result.alreadyPaid) return res.json(normalizeOrder(data));
      await auditOperation(req.staff!, "payment.recorded", "order", String(req.params.id), {
        method: parsed.data.method,
      });
      return res.status(201).json(normalizeOrder(data));
    } catch (error) {
      return next(error);
    }
  },
);

operationsRouter.get("/inventory", allowRoles("owner", "manager"), async (req, res, next) => {
  try {
    const { rows } = await query(
      `select item.document_id as id, item.document_id as "documentId",
              item.name, item.description, category.name as category,
              item.price, item.is_available as "isAvailable",
              item.stock_quantity as "stockQuantity", item.par_level as "parLevel"
       from public.menu_items item
       left join public.menu_categories category
         on category.id = item.category_id and category.restaurant_id = item.restaurant_id
       where item.restaurant_id = $1
       order by category.sort_order nulls last, item.sort_order, item.name`,
      [req.staff!.restaurantId],
    );
    return res.json(rows);
  } catch (error) {
    return next(error);
  }
});

operationsRouter.patch("/inventory/:documentId", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = availabilitySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const currentResult = await query(
      `select id, is_available, stock_quantity, par_level
       from public.menu_items
       where restaurant_id = $1 and document_id = $2`,
      [req.staff!.restaurantId, String(req.params.documentId)],
    );
    const current = currentResult.rows[0];
    if (!current) return res.status(404).json({ error: "Menu item not found" });
    const stockQuantity = parsed.data.stockQuantity === undefined
      ? current.stock_quantity
      : parsed.data.stockQuantity;
    const isAvailable = parsed.data.stockQuantity === 0
      ? false
      : parsed.data.isAvailable ?? current.is_available;
    if (isAvailable && stockQuantity === 0) {
      return res.status(400).json({ error: "A menu item cannot be made available while its stock is zero." });
    }
    const { rows } = await query(
      `update public.menu_items
       set is_available = $1, stock_quantity = $2, par_level = $3,
           updated_at = now(), updated_by_staff_id = $4
       where id = $5
       returning document_id, name, is_available, stock_quantity, par_level`,
      [
        isAvailable,
        stockQuantity,
        parsed.data.parLevel === undefined ? current.par_level : parsed.data.parLevel,
        req.staff!.id,
        current.id,
      ],
    );
    const updated = rows[0];
    await auditOperation(req.staff!, "inventory.updated", "menu_item", String(req.params.documentId), {
      isAvailable: updated.is_available,
      stockQuantity: updated.stock_quantity,
      parLevel: updated.par_level,
    });
    return res.json({
      id: updated.document_id,
      documentId: updated.document_id,
      name: updated.name,
      isAvailable: updated.is_available,
      stockQuantity: updated.stock_quantity,
      parLevel: updated.par_level,
    });
  } catch (error) {
    return next(error);
  }
});

operationsRouter.get("/content/showcase", allowRoles("owner", "manager"), async (req, res, next) => {
  try {
    const { rows } = await query(
      `select document_id as "documentId", restaurant_id::text as "restaurantId",
              tab_label as "tabLabel", badge, headline, highlight_word as "highlightWord",
              description, price_or_tag as "priceOrTag", cta_label as "ctaLabel",
              button_link as "buttonLink", scroll_target_id as "scrollTargetId",
              visual_type as "visualType", accent_color as "accentColor",
              height_preset as "heightPreset", media_url as "mediaUrl",
              autoplay_seconds as "autoPlaySeconds", pause_on_hover as "pauseOnHover",
              is_active as "isActive", sort_order as "sortOrder", layout,
              media_id::text as "mediaId"
       from public.showcase_slides
       where restaurant_id = $1
       order by sort_order, created_at`,
      [req.staff!.restaurantId],
    );
    const baseUrl = publicMenuApiBaseUrl(req).replace(/\/+$/, "");
    return res.json(rows.map((slide) => ({
      ...slide,
      mediaUrl: slide.mediaId
        ? `${baseUrl}/media/${encodeURIComponent(String(slide.mediaId))}`
        : slide.mediaUrl,
    })));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.post("/content/showcase", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = showcaseSlideSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const data = parsed.data;
    if (data.mediaId) {
      const { rowCount } = await query(
        "select 1 from public.menu_media where id = $1 and restaurant_id = $2",
        [data.mediaId, req.staff!.restaurantId],
      );
      if (!rowCount) return res.status(400).json({ error: "Selected image is not in this restaurant." });
    }
    const { rows } = await query(
      `insert into public.showcase_slides (
        document_id, restaurant_id, tab_label, badge, headline, highlight_word,
        description, price_or_tag, cta_label, button_link, scroll_target_id,
        visual_type, accent_color, height_preset, media_id, media_url,
        autoplay_seconds, pause_on_hover, is_active, sort_order, layout,
        updated_by_staff_id
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
        $16, $17, $18, $19, $20, $21, $22
      )
      returning document_id as "documentId", restaurant_id::text as "restaurantId",
                tab_label as "tabLabel", badge, headline, highlight_word as "highlightWord",
                description, price_or_tag as "priceOrTag", cta_label as "ctaLabel",
                button_link as "buttonLink", scroll_target_id as "scrollTargetId",
                visual_type as "visualType", accent_color as "accentColor",
                height_preset as "heightPreset", media_id::text as "mediaId",
                media_url as "mediaUrl", autoplay_seconds as "autoPlaySeconds",
                pause_on_hover as "pauseOnHover", is_active as "isActive",
                sort_order as "sortOrder", layout`,
      [
        `slide_${randomUUID().replaceAll("-", "")}`,
        req.staff!.restaurantId,
        data.tabLabel,
        data.badge,
        data.headline,
        data.highlightWord,
        data.description,
        data.priceOrTag,
        data.ctaLabel,
        data.buttonLink,
        data.scrollTargetId,
        data.visualType,
        data.accentColor,
        data.heightPreset,
        data.mediaId ?? null,
        data.mediaId ? "" : data.mediaUrl,
        data.autoPlaySeconds,
        data.pauseOnHover,
        data.isActive,
        data.sortOrder,
        data.layout,
        req.staff!.id,
      ],
    );
    const slide = rows[0];
    if (slide.mediaId) {
      slide.mediaUrl = `${publicMenuApiBaseUrl(req).replace(/\/+$/, "")}/media/${encodeURIComponent(String(slide.mediaId))}`;
    }
    await auditOperation(req.staff!, "content.showcase_created", "showcase_slide", slide.documentId);
    return res.status(201).json(slide);
  } catch (error) {
    return next(error);
  }
});

operationsRouter.patch(
  "/content/showcase/:documentId",
  allowRoles("owner", "manager"),
  async (req, res, next) => {
  const parsed = showcaseSlideSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const data = parsed.data;
    if (data.mediaId) {
      const { rowCount } = await query(
        "select 1 from public.menu_media where id = $1 and restaurant_id = $2",
        [data.mediaId, req.staff!.restaurantId],
      );
      if (!rowCount) return res.status(400).json({ error: "Selected image is not in this restaurant." });
    }
    const { rows } = await query(
      `update public.showcase_slides
       set tab_label = $1, badge = $2, headline = $3, highlight_word = $4,
           description = $5, price_or_tag = $6, cta_label = $7, button_link = $8,
           scroll_target_id = $9, visual_type = $10, accent_color = $11,
             height_preset = $12, media_id = $13, media_url = $14, autoplay_seconds = $15,
             pause_on_hover = $16, is_active = $17, sort_order = $18, layout = $19,
             updated_at = now(), updated_by_staff_id = $20
         where restaurant_id = $21 and document_id = $22
       returning document_id as "documentId", restaurant_id::text as "restaurantId",
                 tab_label as "tabLabel", badge, headline, highlight_word as "highlightWord",
                 description, price_or_tag as "priceOrTag", cta_label as "ctaLabel",
                 button_link as "buttonLink", scroll_target_id as "scrollTargetId",
                 visual_type as "visualType", accent_color as "accentColor",
                 height_preset as "heightPreset", media_id::text as "mediaId",
                 media_url as "mediaUrl",
                 autoplay_seconds as "autoPlaySeconds", pause_on_hover as "pauseOnHover",
                 is_active as "isActive", sort_order as "sortOrder", layout`,
      [
        data.tabLabel,
        data.badge,
        data.headline,
        data.highlightWord,
        data.description,
        data.priceOrTag,
        data.ctaLabel,
        data.buttonLink,
        data.scrollTargetId,
        data.visualType,
        data.accentColor,
        data.heightPreset,
        data.mediaId ?? null,
        data.mediaUrl,
        data.autoPlaySeconds,
        data.pauseOnHover,
        data.isActive,
        data.sortOrder,
        data.layout,
        req.staff!.id,
        req.staff!.restaurantId,
        String(req.params.documentId),
      ],
    );
    const updated = rows[0];
    if (!updated) return res.status(404).json({ error: "Showcase slide not found" });
    if (updated.mediaId) {
      updated.mediaUrl = `${publicMenuApiBaseUrl(req).replace(/\/+$/, "")}/media/${encodeURIComponent(String(updated.mediaId))}`;
    }
    await auditOperation(req.staff!, "content.showcase_updated", "showcase_slide", updated.documentId, {
      isActive: updated.isActive,
      sortOrder: updated.sortOrder,
    });
    return res.json(updated);
  } catch (error) {
    return next(error);
  }
  },
);

operationsRouter.delete("/content/showcase/:documentId", allowRoles("owner", "manager"), async (req, res, next) => {
  try {
    const { rowCount } = await query(
      "delete from public.showcase_slides where restaurant_id = $1 and document_id = $2",
      [req.staff!.restaurantId, String(req.params.documentId)],
    );
    if (!rowCount) return res.status(404).json({ error: "Showcase slide not found" });
    await auditOperation(req.staff!, "content.showcase_deleted", "showcase_slide", String(req.params.documentId));
    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
});

operationsRouter.get("/promotions", allowRoles("owner", "manager"), async (req, res, next) => {
  try {
    const { rows } = await query(
      `select * from promotions
       where restaurant_id = $1
       order by created_at desc`,
      [req.staff!.restaurantId],
    );
    return res.json(rows.map(promotionView));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.post("/promotions", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = promotionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const { rows } = await query(
      `insert into promotions
        (restaurant_id, title, description, image_url, active, starts_at, ends_at)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning *`,
      [
        req.staff!.restaurantId,
        parsed.data.title,
        parsed.data.description ?? null,
        parsed.data.imageUrl ?? null,
        parsed.data.active ?? true,
        parsed.data.startsAt ?? null,
        parsed.data.endsAt ?? null,
      ],
    );
    const data = rows[0];
    await auditOperation(req.staff!, "promotion.created", "promotion", data.id);
    return res.status(201).json(promotionView(data));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.patch("/promotions/:id", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = promotionSchema.partial().safeParse(req.body);
  if (!parsed.success || !Object.keys(req.body ?? {}).length) {
    return res.status(400).json({ error: parsed.success ? "At least one field is required" : parsed.error.issues });
  }
  try {
    const { rows } = await query(
      `update promotions
       set title = coalesce($1, title),
           description = case when $2::boolean then $3 else description end,
           image_url = case when $4::boolean then $5 else image_url end,
           active = coalesce($6, active),
           starts_at = case when $7::boolean then $8::timestamptz else starts_at end,
           ends_at = case when $9::boolean then $10::timestamptz else ends_at end,
           updated_at = now()
       where id = $11 and restaurant_id = $12
       returning *`,
      [
        parsed.data.title ?? null,
        parsed.data.description !== undefined,
        parsed.data.description ?? null,
        parsed.data.imageUrl !== undefined,
        parsed.data.imageUrl ?? null,
        parsed.data.active ?? null,
        parsed.data.startsAt !== undefined,
        parsed.data.startsAt ?? null,
        parsed.data.endsAt !== undefined,
        parsed.data.endsAt ?? null,
        String(req.params.id),
        req.staff!.restaurantId,
      ],
    );
    const data = rows[0];
    if (!data) return res.status(404).json({ error: "Promotion not found" });
    await auditOperation(req.staff!, "promotion.updated", "promotion", String(req.params.id));
    return res.json(promotionView(data));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.get("/payments", allowRoles("owner", "manager", "cashier"), async (req, res, next) => {
  try {
    const branchIds = await restaurantBranchIds(req.staff!.restaurantId);
    if (!branchIds.length) return res.json([]);
    const { rows } = await query(
      `select payments.id, payments.order_id, payments.branch_id, payments.method,
              payments.receipt_reference, payments.amount, payments.created_at,
              payments.actor_staff_id, orders.customer_name, orders.customer_phone,
              staff.display_name as actor_name
       from manual_payment_records payments
       join orders on orders.id = payments.order_id
       left join staff_profiles staff on staff.id = payments.actor_staff_id
       where payments.restaurant_id = $1 and payments.branch_id = any($2::uuid[])
       order by payments.created_at desc
       limit 200`,
      [req.staff!.restaurantId, branchIds],
    );
    return res.json(
      rows.map((payment) => ({
        id: payment.id,
        orderId: payment.order_id,
        branchId: payment.branch_id,
        method: payment.method,
        receiptReference: payment.receipt_reference,
        amount: Number(payment.amount),
        recordedAt: payment.created_at,
        customerName: payment.customer_name,
        customerPhone: payment.customer_phone,
        actorStaffId: payment.actor_staff_id,
        recordedBy: payment.actor_name,
      })),
    );
  } catch (error) {
    return next(error);
  }
});

operationsRouter.get("/staff", allowRoles("owner", "manager"), async (req, res, next) => {
  try {
    const { rows } = await query<StaffProfileRow>(
      `select id, email, display_name, role, active, restaurant_id, work_screens, created_at
       from staff_profiles
       where restaurant_id = $1
       order by created_at asc`,
      [req.staff!.restaurantId],
    );
    return res.json(rows.map(staffView));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.post("/staff", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = staffSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  if (parsed.data.role === "owner" && req.staff!.role !== "owner") {
    return res.status(403).json({ error: "Only an owner can grant owner access." });
  }
  try {
    const passwordHash = await hashStaffPassword(parsed.data.password);
    const workScreens = workScreensForRole(parsed.data.role, parsed.data.workScreens);
    const { rows } = await query<StaffProfileRow>(
      `insert into staff_profiles
        (restaurant_id, email, password_hash, display_name, role, active, work_screens)
       values ($1, $2, $3, $4, $5, true, $6)
       returning id, email, display_name, role, active, restaurant_id, work_screens, created_at`,
      [
        req.staff!.restaurantId,
        parsed.data.email.toLowerCase(),
        passwordHash,
        parsed.data.displayName,
        parsed.data.role,
        workScreens,
      ],
    );
    const data = rows[0];
    await auditOperation(req.staff!, "staff.created", "staff", data.id, { role: data.role });
    return res.status(201).json(staffView(data));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.patch("/staff/:id/access", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = staffAccessSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `select id, role, active, work_screens
         from staff_profiles
         where id = $1 and restaurant_id = $2
         for update`,
        [String(req.params.id), req.staff!.restaurantId],
      );
      const target = rows[0];
      if (!target) return { error: "not_found" as const };
      if (
        (target.role === "owner" || parsed.data.role === "owner")
        && req.staff!.role !== "owner"
      ) {
        return { error: "owner_access" as const };
      }

      const role = parsed.data.role ?? target.role as StaffRole;
      const workScreens = workScreensForRole(
        role,
        parsed.data.workScreens ?? (role === target.role ? target.work_screens : undefined),
      );
      if (target.id === req.staff!.id && role !== req.staff!.role) {
        return { error: "self_demotion" as const };
      }
      if (
        ["owner", "manager"].includes(target.role)
        && !["owner", "manager"].includes(role)
      ) {
        const { rows: managers } = await client.query(
          `select count(*)::int as count
           from staff_profiles
           where restaurant_id = $1 and role in ('owner', 'manager') and active = true`,
          [req.staff!.restaurantId],
        );
        if (Number(managers[0]?.count) <= 1) return { error: "last_manager" as const };
      }

      const { rows: updated } = await client.query<StaffProfileRow>(
        `update staff_profiles
         set role = $1, work_screens = $2, updated_at = now()
         where id = $3 and restaurant_id = $4
         returning id, email, display_name, role, active, restaurant_id, work_screens`,
        [role, workScreens, target.id, req.staff!.restaurantId],
      );
      return { staff: updated[0] };
    });

    if ("error" in result) {
      if (result.error === "not_found") return res.status(404).json({ error: "Staff member not found" });
      if (result.error === "self_demotion") {
        return res.status(409).json({ error: "You cannot change your own owner or manager role." });
      }
      if (result.error === "owner_access") {
        return res.status(403).json({ error: "Only an owner can change owner access." });
      }
      return res.status(409).json({ error: "At least one active manager must remain for this restaurant." });
    }
    await auditOperation(req.staff!, "staff.access_updated", "staff", result.staff.id, {
      role: result.staff.role,
      workScreens: result.staff.work_screens,
    });
    return res.json(staffView(result.staff));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.patch("/staff/:id/active", allowRoles("owner", "manager"), async (req, res, next) => {
  const parsed = activeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `select id, role
         from staff_profiles
         where id = $1 and restaurant_id = $2
         for update`,
        [String(req.params.id), req.staff!.restaurantId],
      );
      const target = rows[0];
      if (!target) return { error: "not_found" as const };
      if (target.role === "owner" && req.staff!.role !== "owner") {
        return { error: "owner_access" as const };
      }
      if (!parsed.data.active && target.id === req.staff!.id) return { error: "self_disable" as const };
      if (!parsed.data.active && ["owner", "manager"].includes(target.role)) {
        const { rows: managers } = await client.query(
          `select count(*)::int as count
           from staff_profiles
           where restaurant_id = $1 and role in ('owner', 'manager') and active = true`,
          [req.staff!.restaurantId],
        );
        if (Number(managers[0]?.count) <= 1) return { error: "last_manager" as const };
      }
      const { rows: updated } = await client.query<StaffProfileRow>(
        `update staff_profiles
         set active = $1, updated_at = now()
         where id = $2 and restaurant_id = $3
         returning id, email, display_name, role, active, restaurant_id, work_screens`,
        [parsed.data.active, target.id, req.staff!.restaurantId],
      );
      return { staff: updated[0] };
    });
    if ("error" in result) {
      if (result.error === "not_found") return res.status(404).json({ error: "Staff member not found" });
      if (result.error === "self_disable") return res.status(409).json({ error: "You cannot disable your own account." });
      if (result.error === "owner_access") return res.status(403).json({ error: "Only an owner can deactivate owner accounts." });
      return res.status(409).json({ error: "At least one active manager must remain for this restaurant." });
    }
    const data = result.staff;
    await auditOperation(req.staff!, parsed.data.active ? "staff.activated" : "staff.deactivated", "staff", data.id);
    return res.json(staffView(data));
  } catch (error) {
    return next(error);
  }
});

export const publicPromotionsRouter = Router();
publicPromotionsRouter.get("/", async (req, res, next) => {
  try {
    const now = new Date().toISOString();
    const values: unknown[] = [now];
    let restaurantFilter = "";
    if (typeof req.query.restaurantId === "string") {
      values.push(req.query.restaurantId);
      restaurantFilter = "and restaurant_id = $2";
    }
    const { rows } = await query(
      `select id, restaurant_id, title, description, image_url, active,
              starts_at, ends_at, created_at, updated_at
       from promotions
       where active = true
         and (starts_at is null or starts_at <= $1)
         and (ends_at is null or ends_at >= $1)
         ${restaurantFilter}
       order by created_at desc`,
      values,
    );
    return res.json(rows.map(promotionView));
  } catch (error) {
    return next(error);
  }
});
