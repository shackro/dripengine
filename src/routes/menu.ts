import { createHash } from "node:crypto";
import express from "express";
import path from "node:path";
import { Router, type Request, type Response, type NextFunction } from "express";
import type { PoolClient, QueryResultRow } from "pg";
import { query, withTransaction } from "../lib/database.js";
import { allowRoles, requireStaff } from "../middleware/staffAuth.js";
import {
  hasImageSignature,
  isValidImageType,
  menuCategorySchema,
  menuItemSchema,
} from "../schemas/menuSchemas.js";
import {
  createMenuDocumentId,
  fetchMenuCatalog,
  fetchMenuItemByDocumentId,
  publicMenuApiBaseUrl,
} from "../services/menuCatalog.js";

class CatalogError extends Error {
  readonly expose = true;

  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = "CatalogError";
  }
}

function restaurantIdFromRequest(req: Request): string {
  const restaurantId = req.query.restaurantId ?? process.env.STAFF_RESTAURANT_ID;
  if (typeof restaurantId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(restaurantId)) {
    throw new CatalogError("A valid restaurantId is required.", 400);
  }
  return restaurantId;
}

function sendValidationError(res: Response, message: string): void {
  res.status(400).json({ error: message });
}

function readStaffRestaurantId(req: Request): string {
  if (!req.staff?.restaurantId) throw new CatalogError("Staff restaurant scope is missing.", 403);
  return req.staff.restaurantId;
}

async function validateCategory(
  client: PoolClient,
  restaurantId: string,
  documentId: string | null | undefined,
): Promise<string | null> {
  if (!documentId) return null;
  const { rows } = await client.query<{ id: string }>(
    "select id::text from public.menu_categories where restaurant_id = $1 and document_id = $2",
    [restaurantId, documentId],
  );
  if (!rows[0]) throw new CatalogError("Category was not found in this restaurant.", 400);
  return rows[0].id;
}

async function validateMedia(
  client: PoolClient,
  restaurantId: string,
  mediaIds: string[],
): Promise<void> {
  const uniqueIds = [...new Set(mediaIds)];
  if (!uniqueIds.length) return;
  const { rows } = await client.query<{ count: string }>(
    "select count(*)::text as count from public.menu_media where restaurant_id = $1 and id = any($2::uuid[])",
    [restaurantId, uniqueIds],
  );
  if (Number(rows[0]?.count) !== uniqueIds.length) {
    throw new CatalogError("One or more selected images are not available in this restaurant.", 400);
  }
}

async function resolveAddonIds(
  client: PoolClient,
  restaurantId: string,
  documentIds: string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(documentIds)];
  if (!uniqueIds.length) return [];
  const { rows } = await client.query<{ id: string; document_id: string }>(
    `select id::text, document_id from public.menu_items
     where restaurant_id = $1 and document_id = any($2::text[]) and is_published = true`,
    [restaurantId, uniqueIds],
  );
  if (rows.length !== uniqueIds.length) {
    throw new CatalogError("One or more suggested add-ons were not found in this restaurant.", 400);
  }
  return rows.map((row) => row.id);
}

async function replaceItemRelations(
  client: PoolClient,
  restaurantId: string,
  itemId: string,
  data: {
    primaryImageId?: string | null;
    galleryMediaIds?: string[];
    suggestedAddonIds?: string[];
  },
): Promise<void> {
  if (data.primaryImageId !== undefined || data.galleryMediaIds !== undefined) {
    const primaryImageId = data.primaryImageId ?? null;
    const galleryIds = (data.galleryMediaIds ?? []).filter((id) => id !== primaryImageId);
    await validateMedia(client, restaurantId, [primaryImageId, ...galleryIds].filter((id): id is string => Boolean(id)));
    await client.query("delete from public.menu_item_gallery where menu_item_id = $1", [itemId]);
    for (const [sortOrder, mediaId] of galleryIds.entries()) {
      await client.query(
        `insert into public.menu_item_gallery (menu_item_id, media_id, sort_order)
         values ($1, $2, $3)`,
        [itemId, mediaId, sortOrder],
      );
    }
    if (data.primaryImageId !== undefined) {
      await client.query(
        "update public.menu_items set primary_image_id = $1 where id = $2",
        [primaryImageId, itemId],
      );
    }
  }

  if (data.suggestedAddonIds !== undefined) {
    const addonIds = await resolveAddonIds(client, restaurantId, data.suggestedAddonIds);
    if (addonIds.includes(itemId)) {
      throw new CatalogError("A menu item cannot be suggested as its own add-on.", 400);
    }
    await client.query("delete from public.menu_item_addons where menu_item_id = $1", [itemId]);
    for (const [sortOrder, addonId] of addonIds.entries()) {
      await client.query(
        `insert into public.menu_item_addons (menu_item_id, addon_item_id, sort_order)
         values ($1, $2, $3)`,
        [itemId, addonId, sortOrder],
      );
    }
  }
}

async function saveMenuItem(
  req: Request,
  data: Record<string, unknown>,
  isCreate: boolean,
): Promise<string> {
  const restaurantId = readStaffRestaurantId(req);
  const staffId = req.staff!.id;
  return withTransaction(async (client) => {
    const categoryId = Object.hasOwn(data, "categoryId")
      ? await validateCategory(client, restaurantId, data.categoryId as string | null)
      : undefined;
    const shared = [
      data.name,
      data.description,
      data.price,
      data.isAvailable,
      data.isPublished,
      data.stockQuantity,
      data.parLevel,
      data.station,
      data.statusBadge,
      data.spiceLevel,
      data.isHalal,
      data.isVegetarian,
      data.isVegan,
      JSON.stringify(data.inclusions),
      data.sortOrder,
      staffId,
    ];
    let itemId: string;
    let documentId: string;
    if (isCreate) {
      documentId = await createMenuDocumentId("item");
      const { rows } = await client.query<{ id: string }>(
        `insert into public.menu_items (
          document_id, restaurant_id, category_id, name, description, price,
          is_available, is_published, stock_quantity, par_level, station,
          status_badge, spice_level, is_halal, is_vegetarian, is_vegan,
          inclusions, sort_order, updated_by_staff_id
        ) values (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          $16, $17::jsonb, $18, $19
        ) returning id::text`,
        [documentId, restaurantId, categoryId ?? null, ...shared],
      );
      itemId = rows[0]!.id;
    } else {
      const requestDocumentId = req.params.documentId;
      if (typeof requestDocumentId !== "string") {
        throw new CatalogError("A menu item identifier is required.", 400);
      }
      documentId = requestDocumentId;
      const { rows } = await client.query<{ id: string }>(
        "select id::text from public.menu_items where restaurant_id = $1 and document_id = $2 for update",
        [restaurantId, documentId],
      );
      if (!rows[0]) throw new CatalogError("Menu item was not found in this restaurant.", 404);
      itemId = rows[0].id;

      const fields: Record<string, string> = {
        name: "name",
        description: "description",
        price: "price",
        isAvailable: "is_available",
        isPublished: "is_published",
        stockQuantity: "stock_quantity",
        parLevel: "par_level",
        station: "station",
        statusBadge: "status_badge",
        spiceLevel: "spice_level",
        isHalal: "is_halal",
        isVegetarian: "is_vegetarian",
        isVegan: "is_vegan",
        inclusions: "inclusions",
        sortOrder: "sort_order",
      };
      const updateValues: unknown[] = [];
      const updates: string[] = [];
      for (const [inputKey, column] of Object.entries(fields)) {
        if (!Object.hasOwn(data, inputKey)) continue;
        updateValues.push(inputKey === "inclusions" ? JSON.stringify(data[inputKey]) : data[inputKey]);
        const index = updateValues.length;
        updates.push(`${column} = $${index}${inputKey === "inclusions" ? "::jsonb" : ""}`);
      }
      if (categoryId !== undefined) {
        updateValues.push(categoryId);
        updates.push(`category_id = $${updateValues.length}`);
      }
      if (updates.length) {
        updateValues.push(staffId, itemId);
        await client.query(
          `update public.menu_items set ${updates.join(", ")}, updated_at = now(),
             updated_by_staff_id = $${updateValues.length - 1}
           where id = $${updateValues.length}`,
          updateValues,
        );
      }
    }

    await replaceItemRelations(client, restaurantId, itemId, {
      ...(Object.hasOwn(data, "primaryImageId") && { primaryImageId: data.primaryImageId as string | null }),
      ...(Object.hasOwn(data, "galleryMediaIds") && { galleryMediaIds: data.galleryMediaIds as string[] }),
      ...(Object.hasOwn(data, "suggestedAddonIds") && { suggestedAddonIds: data.suggestedAddonIds as string[] }),
    });
    await client.query(
      "update public.menu_items set updated_at = now(), updated_by_staff_id = $1 where id = $2",
      [staffId, itemId],
    );
    return documentId;
  });
}

export const publicMenuRouter = Router();

publicMenuRouter.get("/menu", async (req, res, next) => {
  try {
    const restaurantId = restaurantIdFromRequest(req);
    const availableOnly = req.query.availableOnly === "true";
    res.json(await fetchMenuCatalog(restaurantId, publicMenuApiBaseUrl(req), { availableOnly }));
  } catch (error) {
    next(error);
  }
});

publicMenuRouter.get("/showcase", async (req, res, next) => {
  try {
    const restaurantId = restaurantIdFromRequest(req);
    const { items } = await fetchMenuCatalog(restaurantId, publicMenuApiBaseUrl(req));
    res.json(items.filter((item) => item.image).slice(0, 6));
  } catch (error) {
    next(error);
  }
});

publicMenuRouter.get("/homepage-showcase", async (req, res, next) => {
  try {
    const restaurantId = restaurantIdFromRequest(req);
    const { rows } = await query(
      `select slide.document_id as "documentId", slide.restaurant_id::text as "restaurantId",
              slide.tab_label as "tabLabel", slide.badge, slide.headline,
              slide.highlight_word as "highlightWord", slide.description,
              slide.price_or_tag as "priceOrTag", slide.cta_label as "ctaLabel",
              slide.button_link as "buttonLink", slide.scroll_target_id as "scrollTargetId",
              slide.visual_type as "visualType", slide.accent_color as "accentColor",
              slide.height_preset as "heightPreset", slide.media_url as "mediaUrl",
              slide.autoplay_seconds as "autoPlaySeconds", slide.pause_on_hover as "pauseOnHover",
              slide.is_active as "isActive", slide.sort_order as "sortOrder", slide.layout,
              slide.media_id::text as "mediaId"
       from public.showcase_slides slide
       where slide.restaurant_id = $1 and slide.is_active = true
       order by slide.sort_order, slide.created_at`,
      [restaurantId],
    );
    const baseUrl = publicMenuApiBaseUrl(req);
    res.json(rows.map((slide) => ({
      ...slide,
      mediaUrl: slide.mediaId
        ? `${baseUrl.replace(/\/+$/, "")}/media/${encodeURIComponent(String(slide.mediaId))}`
        : slide.mediaUrl,
    })));
  } catch (error) {
    next(error);
  }
});

publicMenuRouter.get("/media/:mediaId", async (req, res, next) => {
  try {
    const { rows } = await query<QueryResultRow & {
      mime_type: string;
      byte_length: number;
      sha256: string;
      file_bytes: Buffer;
    }>(
      `select mime_type, byte_length, sha256, file_bytes
       from public.menu_media where id = $1`,
      [req.params.mediaId],
    );
    const media = rows[0];
    if (!media) {
      res.status(404).json({ error: "Image not found" });
      return;
    }
    res.set({
      "Content-Type": media.mime_type,
      "Content-Length": String(media.byte_length),
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: `"${media.sha256}"`,
      "X-Content-Type-Options": "nosniff",
    });
    res.send(media.file_bytes);
  } catch (error) {
    next(error);
  }
});

export const adminCatalogRouter = Router();
adminCatalogRouter.use(requireStaff);
adminCatalogRouter.use(allowRoles("owner", "manager", "admin"));

adminCatalogRouter.get("/", async (req, res, next) => {
  try {
    const restaurantId = readStaffRestaurantId(req);
    res.json(await fetchMenuCatalog(restaurantId, publicMenuApiBaseUrl(req), { includeUnpublished: true }));
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.post("/categories", async (req, res, next) => {
  const parsed = menuCategorySchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues[0]?.message ?? "Invalid category data");
    return;
  }
  try {
    const restaurantId = readStaffRestaurantId(req);
    const documentId = await createMenuDocumentId("cat");
    const { rows } = await query(
      `insert into public.menu_categories
        (document_id, restaurant_id, name, icon_emoji, sort_order, is_published, updated_by_staff_id)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning document_id as "documentId", name, icon_emoji as "icon_emoji",
                 sort_order as "sort_order", is_published as "is_published"`,
      [documentId, restaurantId, parsed.data.name, parsed.data.iconEmoji, parsed.data.sortOrder, parsed.data.isPublished, req.staff!.id],
    );
    res.status(201).json(rows[0]);
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.patch("/categories/:documentId", async (req, res, next) => {
  const parsed = menuCategorySchema.partial().safeParse(req.body);
  if (!parsed.success || Object.keys(parsed.data ?? {}).length === 0) {
    sendValidationError(res, parsed.success ? "At least one category field is required" : parsed.error.issues[0]?.message ?? "Invalid category data");
    return;
  }
  try {
    const restaurantId = readStaffRestaurantId(req);
    const fields: Record<string, string> = { name: "name", iconEmoji: "icon_emoji", sortOrder: "sort_order", isPublished: "is_published" };
    const values: unknown[] = [];
    const updates: string[] = [];
    for (const [key, column] of Object.entries(fields)) {
      if (!Object.hasOwn(parsed.data, key)) continue;
      values.push(parsed.data[key as keyof typeof parsed.data]);
      updates.push(`${column} = $${values.length}`);
    }
    values.push(req.staff!.id, restaurantId, req.params.documentId);
    const { rows } = await query(
      `update public.menu_categories set ${updates.join(", ")}, updated_at = now(),
         updated_by_staff_id = $${values.length - 2}
       where restaurant_id = $${values.length - 1} and document_id = $${values.length}
       returning document_id as "documentId", name, icon_emoji as "icon_emoji",
                 sort_order as "sort_order", is_published as "is_published"`,
      values,
    );
    if (!rows[0]) throw new CatalogError("Category was not found in this restaurant.", 404);
    res.json(rows[0]);
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.delete("/categories/:documentId", async (req, res, next) => {
  try {
    const { rowCount } = await query(
      "delete from public.menu_categories where restaurant_id = $1 and document_id = $2",
      [readStaffRestaurantId(req), req.params.documentId],
    );
    if (!rowCount) throw new CatalogError("Category was not found in this restaurant.", 404);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.post("/items", async (req, res, next) => {
  const parsed = menuItemSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues[0]?.message ?? "Invalid menu item data");
    return;
  }
  try {
    const documentId = await saveMenuItem(req, parsed.data as Record<string, unknown>, true);
    const item = await fetchMenuItemByDocumentId(documentId, readStaffRestaurantId(req), publicMenuApiBaseUrl(req), true);
    if (!item) throw new Error("Saved item could not be reloaded.");
    res.status(201).json(item);
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.patch("/items/:documentId", async (req, res, next) => {
  const parsed = menuItemSchema.partial().safeParse(req.body);
  if (!parsed.success || Object.keys(parsed.data ?? {}).length === 0) {
    sendValidationError(res, parsed.success ? "At least one menu item field is required" : parsed.error.issues[0]?.message ?? "Invalid menu item data");
    return;
  }
  try {
    const documentId = await saveMenuItem(req, parsed.data as Record<string, unknown>, false);
    const item = await fetchMenuItemByDocumentId(documentId, readStaffRestaurantId(req), publicMenuApiBaseUrl(req), true);
    if (!item) throw new Error("Saved item could not be reloaded.");
    res.json(item);
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.delete("/items/:documentId", async (req, res, next) => {
  try {
    const { rowCount } = await query(
      "delete from public.menu_items where restaurant_id = $1 and document_id = $2",
      [readStaffRestaurantId(req), req.params.documentId],
    );
    if (!rowCount) throw new CatalogError("Menu item was not found in this restaurant.", 404);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.post(
  "/media",
  express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "8mb" }),
  async (req, res, next) => {
  try {
    const mimeType = req.header("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const bytes = Buffer.isBuffer(req.body) ? req.body : undefined;
    if (!isValidImageType(mimeType)) throw new CatalogError("Upload a JPEG, PNG, or WebP image.", 415);
    if (!bytes?.length || bytes.length > 8 * 1024 * 1024) {
      throw new CatalogError("Image must be between 1 byte and 8 MiB.", 413);
    }
    if (!hasImageSignature(mimeType, bytes)) {
      throw new CatalogError("The uploaded bytes do not match the declared image type.", 415);
    }
    const encodedFilename = req.header("x-file-name") ?? "menu-image";
    let rawFilename = encodedFilename;
    try {
      rawFilename = decodeURIComponent(encodedFilename);
    } catch {
      throw new CatalogError("The uploaded filename is invalid.", 400);
    }
    const filename = path.basename(rawFilename).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 180) || "menu-image";
    const altText = String(req.query.alt ?? "").trim().slice(0, 500);
    const { rows } = await query(
      `insert into public.menu_media
        (restaurant_id, filename, mime_type, byte_length, sha256, file_bytes, alternative_text, created_by_staff_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning id::text`,
      [
        readStaffRestaurantId(req),
        filename,
        mimeType,
        bytes.length,
        createHash("sha256").update(bytes).digest("hex"),
        bytes,
        altText,
        req.staff!.id,
      ],
    );
    const id = String(rows[0]!.id);
    res.status(201).json({
      id,
      filename,
      mimeType,
      byteLength: bytes.length,
      url: `${publicMenuApiBaseUrl(req).replace(/\/+$/, "")}/media/${encodeURIComponent(id)}`,
      },
    );
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.delete("/media/:mediaId", async (req, res, next) => {
  try {
    const mediaId = req.params.mediaId;
    if (
      typeof mediaId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(mediaId)
    ) {
      throw new CatalogError("A valid image identifier is required.", 400);
    }
    const restaurantId = readStaffRestaurantId(req);
    const { rows: usage } = await query(
      `select
        exists(select 1 from public.menu_items where restaurant_id = $1 and primary_image_id = $2) as used_by_item,
        exists(
          select 1 from public.menu_item_gallery gallery
          join public.menu_items item on item.id = gallery.menu_item_id
          where item.restaurant_id = $1 and gallery.media_id = $2
        ) as used_in_gallery,
        exists(select 1 from public.showcase_slides where restaurant_id = $1 and media_id = $2) as used_in_showcase`,
      [restaurantId, mediaId],
    );
    if (usage[0]?.used_by_item || usage[0]?.used_in_gallery || usage[0]?.used_in_showcase) {
      throw new CatalogError("Remove this image from menu items and showcase slides before deleting it.", 409);
    }
    const { rowCount } = await query(
      "delete from public.menu_media where restaurant_id = $1 and id = $2",
      [restaurantId, mediaId],
    );
    if (!rowCount) throw new CatalogError("Image was not found in this restaurant or is still in use.", 404);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

adminCatalogRouter.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
  if (error instanceof CatalogError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  next(error);
});
