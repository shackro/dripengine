import { z } from "zod";

const fulfillmentSchema = z
  .enum(["dine_in", "dine-in", "takeaway", "delivery"])
  .transform((value) => (value === "dine-in" ? "dine_in" : value));

const checkoutItemSchema = z.object({
  dishId: z.string().min(1),
  quantity: z.number().int().positive(),
  spiceLevel: z.string().max(80).optional(),
  specialInstructions: z.string().max(1000).optional(),
  addons: z
    .array(
      z.object({
        dishId: z.string().min(1),
        quantity: z.number().int().positive(),
      }),
    )
    .optional(),
});

export const checkoutSchema = z
  .object({
    branchId: z.string().uuid().optional(),
    customerName: z.string().trim().max(120).optional(),
    customerPhone: z.string().trim().min(7).max(30).optional(),
    fulfillment: fulfillmentSchema,
    tableId: z.string().trim().max(80).optional(),
    deliveryAddress: z.string().trim().max(1000).optional(),
    paymentMethod: z.enum(["manual_mpesa", "stk_push"]).optional(),
    paymentReference: z.string().trim().regex(/^[a-z\d]{6,20}$/i).optional(),
    items: z.array(checkoutItemSchema).min(1),
  })
  .superRefine((data, ctx) => {
    if (data.fulfillment === "dine_in" && !data.tableId) {
      ctx.addIssue({ code: "custom", path: ["tableId"], message: "tableId is required for dine-in" });
    }
    if (data.fulfillment === "delivery" && !data.deliveryAddress) {
      ctx.addIssue({ code: "custom", path: ["deliveryAddress"], message: "deliveryAddress is required for delivery" });
    }
    if (data.paymentMethod === "manual_mpesa" && !data.paymentReference) {
      ctx.addIssue({ code: "custom", path: ["paymentReference"], message: "paymentReference is required for manual M-Pesa" });
    }
    if (data.paymentMethod !== "manual_mpesa" && data.paymentReference) {
      ctx.addIssue({ code: "custom", path: ["paymentReference"], message: "paymentReference is only accepted for manual M-Pesa" });
    }
    if (data.paymentMethod === "stk_push" && !data.customerPhone) {
      ctx.addIssue({ code: "custom", path: ["customerPhone"], message: "customerPhone is required for an M-Pesa prompt" });
    }
  });

export const openDineInTabSchema = z.object({
  branchId: z.string().uuid().optional(),
  tableId: z.string().trim().min(1).max(80),
  customerName: z.string().trim().max(120).optional(),
  customerPhone: z.string().trim().min(7).max(30).optional(),
  items: z.array(checkoutItemSchema).min(1),
});

export const appendDineInTabSchema = z.object({
  items: z.array(checkoutItemSchema).min(1),
});

export const settleDineInTabSchema = z.object({
  paymentMethod: z.enum(["stk_push", "manual_mpesa", "cash"]),
  customerPhone: z.string().trim().min(7).max(30).optional(),
  paymentReference: z.string().trim().regex(/^[a-z\d]{6,20}$/i).optional(),
}).superRefine((data, ctx) => {
  if (data.paymentMethod === "stk_push" && !data.customerPhone) {
    ctx.addIssue({
      code: "custom",
      path: ["customerPhone"],
      message: "customerPhone is required for an M-Pesa prompt",
    });
  }
  if (data.paymentMethod === "manual_mpesa" && !data.paymentReference) {
    ctx.addIssue({
      code: "custom",
      path: ["paymentReference"],
      message: "paymentReference is required for manual M-Pesa",
    });
  }
  if (data.paymentMethod !== "manual_mpesa" && data.paymentReference) {
    ctx.addIssue({
      code: "custom",
      path: ["paymentReference"],
      message: "paymentReference is only accepted for manual M-Pesa",
    });
  }
});

export const statusSchema = z.object({
  status: z.enum(["pending", "confirmed", "preparing", "ready", "out_for_delivery", "delivered", "served", "cancelled"]),
  riderName: z.string().trim().min(1).max(120).optional(),
  riderPhone: z.string().trim().min(7).max(30).optional(),
}).superRefine((data, ctx) => {
  if (data.status === "out_for_delivery" && (!data.riderName || !data.riderPhone)) {
    ctx.addIssue({
      code: "custom",
      path: ["riderName"],
      message: "Assign a rider name and phone number before dispatch.",
    });
  }
});

export const paymentSchema = z.object({
  method: z.enum(["cash", "manual_mpesa"]),
  receiptReference: z.string().trim().max(120).optional(),
});

const staffWorkScreenSchema = z.enum(["admin", "staff", "kitchen"]);

function refineStaffWorkScreens(
  data: { role?: "manager" | "admin" | "cashier" | "kitchen"; workScreens?: ("admin" | "staff" | "kitchen")[] },
  ctx: z.RefinementCtx,
) {
  if (!data.role || data.role === "manager" || !data.workScreens) return;
  if (data.role === "admin") {
    if (data.workScreens.length !== 1 || data.workScreens[0] !== "admin") {
      ctx.addIssue({
        code: "custom",
        path: ["workScreens"],
        message: "CMS admins can only be assigned the admin screen.",
      });
    }
    return;
  }
  if (data.workScreens.includes("admin")) {
    ctx.addIssue({
      code: "custom",
      path: ["workScreens"],
      message: "Only managers and CMS admins can use the admin screen.",
    });
  }
}

export const availabilitySchema = z.object({
  isAvailable: z.boolean().optional(),
  stockQuantity: z.number().int().min(0).nullable().optional(),
  parLevel: z.number().int().min(0).nullable().optional(),
}).refine((data) => Object.values(data).some((value) => value !== undefined), {
  message: "At least one inventory field is required",
});

export const showcaseSlideSchema = z.object({
  tabLabel: z.string().trim().min(1).max(80),
  badge: z.string().trim().max(80),
  headline: z.string().trim().min(1).max(200),
  highlightWord: z.string().trim().max(80),
  description: z.string().trim().max(2000),
  priceOrTag: z.string().trim().max(100),
  ctaLabel: z.string().trim().max(80),
  buttonLink: z.string().trim().min(1).max(2048),
  scrollTargetId: z.string().trim().max(64).regex(/^(?:[A-Za-z][A-Za-z\d_-]{0,63})?$/),
  visualType: z.enum(["image", "video"]),
  accentColor: z.enum(["amber", "pink", "lime", "sky"]),
  heightPreset: z.enum(["compact", "standard", "tall"]),
  mediaUrl: z.string().trim().max(2048),
  autoPlaySeconds: z.number().int().min(3).max(30),
  pauseOnHover: z.boolean(),
  isActive: z.boolean(),
  sortOrder: z.number().int().min(0).max(10000),
  layout: z.enum(["media-left", "media-right"]),
});

export const promotionSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).optional().nullable(),
  imageUrl: z.string().url().max(2000).optional().nullable(),
  active: z.boolean().optional(),
  startsAt: z.string().datetime().optional().nullable(),
  endsAt: z.string().datetime().optional().nullable(),
});

export const staffSchema = z.object({
  email: z.string().trim().max(320).refine(
    (value) => z.email().safeParse(value).success || /^[a-z\d][a-z\d._-]{2,63}$/i.test(value),
    "Enter a valid work email or a username (3-64 letters, numbers, dots, underscores, or hyphens).",
  ),
  password: z.string().min(12).max(128),
  displayName: z.string().trim().min(1).max(120),
  role: z.enum(["manager", "admin", "cashier", "kitchen"]),
  workScreens: z.array(staffWorkScreenSchema).min(1).max(3).optional(),
}).superRefine(refineStaffWorkScreens);

export const activeSchema = z.object({ active: z.boolean() });

export const staffAccessSchema = z.object({
  role: z.enum(["manager", "admin", "cashier", "kitchen"]).optional(),
  workScreens: z.array(staffWorkScreenSchema).min(1).max(3).optional(),
}).refine((data) => data.role !== undefined || data.workScreens !== undefined, {
  message: "Role or work-screen permissions are required",
}).superRefine(refineStaffWorkScreens);

export const darajaSettingsSchema = z.object({
  consumerKey: z.string().trim().min(1).max(512).optional(),
  consumerSecret: z.string().trim().min(1).max(512).optional(),
  passkey: z.string().trim().min(1).max(512).optional(),
  shortcode: z.string().trim().regex(/^\d{5,10}$/),
  accountType: z.enum(["paybill", "till"]),
  environment: z.enum(["sandbox", "production"]),
  callbackUrl: z.string().url()
    .refine((value) => new URL(value).protocol === "https:", {
      message: "Callback URL must use HTTPS.",
    })
    .refine((value) => (
      new URL(value).pathname.replace(/\/+$/, "").endsWith("/api/v1/payments/daraja/callback")
    ), {
      message: "Callback URL must end with /api/v1/payments/daraja/callback.",
    }),
});

export const cmsApiSettingsSchema = z.object({
  apiBaseUrl: z.string().trim().url().max(512).refine((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    const secureProtocol = url.protocol === "https:";
    const localDevelopmentUrl = url.protocol === "http:"
      && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const isApiPath = url.pathname.replace(/\/+$/, "").endsWith("/api");
    return (secureProtocol || localDevelopmentUrl)
      && isApiPath
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  }, {
    message: "Use an HTTPS Strapi URL ending in /api (HTTP is allowed only for localhost).",
  }),
  apiToken: z.string().trim().min(1).max(2048).optional(),
});
