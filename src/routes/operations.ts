import { Router } from "express";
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
  cmsApiSettingsSchema,
  darajaSettingsSchema,
  paymentSchema,
  promotionSchema,
  showcaseSlideSchema,
  staffSchema,
  staffAccessSchema,
  statusSchema,
} from "../schemas/operationsSchemas.js";
import {
  fetchCmsMenuItems,
  fetchCmsShowcaseSlides,
  updateCmsInventory,
  updateCmsShowcaseSlide,
  verifyCmsApiConnection,
} from "../services/cmsMenu.js";
import { normalizeOrder, placeOrder, OrderPlacementError } from "../services/orderPlacement.js";
import { auditOperation, restaurantBranchIds } from "../services/operations.js";
import {
  getCmsApiCredentials,
  getCmsApiSettingsMetadata,
  saveCmsApiSettings,
} from "../services/cmsCredentials.js";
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
  if (role === "manager") return ALL_MANAGER_WORK_SCREENS;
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

operationsRouter.get("/payments/daraja", allowRoles("manager"), async (req, res, next) => {
  try {
    return res.json(await getDarajaSettingsMetadata(req.staff!.restaurantId));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.put("/payments/daraja", allowRoles("manager"), async (req, res, next) => {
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

operationsRouter.get("/settings/cms", allowRoles("manager", "admin"), async (req, res, next) => {
  try {
    return res.json(await getCmsApiSettingsMetadata(req.staff!.restaurantId));
  } catch (error) {
    return next(error);
  }
});

operationsRouter.put("/settings/cms", allowRoles("manager", "admin"), async (req, res, next) => {
  const parsed = cmsApiSettingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const restaurantId = req.staff!.restaurantId;
    const currentCredentials = await getCmsApiCredentials(restaurantId);
    const apiToken = parsed.data.apiToken ?? currentCredentials.apiToken;
    await verifyCmsApiConnection(parsed.data.apiBaseUrl, apiToken);
    await saveCmsApiSettings(
      restaurantId,
      req.staff!.id,
      parsed.data.apiBaseUrl,
      parsed.data.apiToken,
    );
    await auditOperation(req.staff!, "cms.credentials_configured", "cms_api_settings", req.staff!.restaurantId, {
      apiBaseUrl: parsed.data.apiBaseUrl,
    });
    return res.json(await getCmsApiSettingsMetadata(req.staff!.restaurantId));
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
  allowRoles("manager", "cashier", "kitchen"),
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
  allowRoles("manager", "cashier"),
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
  allowRoles("manager", "cashier", "kitchen"),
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
  allowRoles("manager", "cashier"),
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

operationsRouter.get("/inventory", allowRoles("manager"), async (req, res, next) => {
  try {
    const items = await fetchCmsMenuItems(undefined, req.staff!.restaurantId);
    return res.json(
      [...items.values()]
        .filter((item) => item.restaurantId === req.staff!.restaurantId)
        .map((item) => ({
          id: item.documentId,
          documentId: item.documentId,
          name: item.name,
          description: item.description,
          category: item.category,
          price: item.price,
          isAvailable: item.isAvailable,
          stockQuantity: item.stockQuantity,
          parLevel: item.parLevel,
        })),
    );
  } catch (error) {
    return next(error);
  }
});

operationsRouter.patch("/inventory/:documentId", allowRoles("manager"), async (req, res, next) => {
  const parsed = availabilitySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const updated = await updateCmsInventory(
      String(req.params.documentId),
      req.staff!.restaurantId,
      parsed.data,
    );
    await auditOperation(req.staff!, "inventory.updated", "menu_item", String(req.params.documentId), {
      isAvailable: updated.isAvailable,
      stockQuantity: updated.stockQuantity,
      parLevel: updated.parLevel,
    });
    return res.json({
      id: updated.documentId,
      documentId: updated.documentId,
      name: updated.name,
      isAvailable: updated.isAvailable,
      stockQuantity: updated.stockQuantity,
      parLevel: updated.parLevel,
    });
  } catch (error) {
    return next(error);
  }
});

operationsRouter.get("/content/showcase", allowRoles("manager"), async (req, res, next) => {
  try {
  return res.json(await fetchCmsShowcaseSlides(req.staff!.restaurantId));
  } catch (error) {
  return next(error);
  }
});

operationsRouter.patch(
  "/content/showcase/:documentId",
  allowRoles("manager"),
  async (req, res, next) => {
  const parsed = showcaseSlideSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
  try {
    const updated = await updateCmsShowcaseSlide(
      String(req.params.documentId),
      req.staff!.restaurantId,
      parsed.data,
    );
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

operationsRouter.get("/promotions", allowRoles("manager"), async (req, res, next) => {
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

operationsRouter.post("/promotions", allowRoles("manager"), async (req, res, next) => {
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

operationsRouter.patch("/promotions/:id", allowRoles("manager"), async (req, res, next) => {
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

operationsRouter.get("/payments", allowRoles("manager", "cashier"), async (req, res, next) => {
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

operationsRouter.get("/staff", allowRoles("manager"), async (req, res, next) => {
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

operationsRouter.post("/staff", allowRoles("manager"), async (req, res, next) => {
  const parsed = staffSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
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

operationsRouter.patch("/staff/:id/access", allowRoles("manager"), async (req, res, next) => {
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

      const role = parsed.data.role ?? target.role as StaffRole;
      const workScreens = workScreensForRole(
        role,
        parsed.data.workScreens ?? (role === target.role ? target.work_screens : undefined),
      );
      if (target.id === req.staff!.id && role !== "manager") {
        return { error: "self_demotion" as const };
      }
      if (target.role === "manager" && role !== "manager") {
        const { rows: managers } = await client.query(
          `select count(*)::int as count
           from staff_profiles
           where restaurant_id = $1 and role = 'manager' and active = true`,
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
        return res.status(409).json({ error: "You cannot remove your own manager access." });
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

operationsRouter.patch("/staff/:id/active", allowRoles("manager"), async (req, res, next) => {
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
      if (!parsed.data.active && target.id === req.staff!.id) return { error: "self_disable" as const };
      if (!parsed.data.active && target.role === "manager") {
        const { rows: managers } = await client.query(
          `select count(*)::int as count
           from staff_profiles
           where restaurant_id = $1 and role = 'manager' and active = true`,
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
    console.error("Public promotions unavailable:", error instanceof Error ? error.message : "DatabaseError");
    return res.json([]);
  }
});
