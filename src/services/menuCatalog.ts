import { randomUUID } from "node:crypto";
import type { Request } from "express";
import type { QueryResultRow } from "pg";
import { query } from "../lib/database.js";

type CategoryRow = QueryResultRow & {
  id: string;
  document_id: string;
  restaurant_id: string;
  name: string;
  icon_emoji: string;
  sort_order: number;
};

type MenuItemRow = QueryResultRow & {
  id: string;
  document_id: string;
  restaurant_id: string;
  category_id: string | null;
  category_document_id: string | null;
  category_name: string | null;
  category_icon_emoji: string | null;
  category_sort_order: number | null;
  sort_order: number;
  name: string;
  description: string;
  price: string | number;
  is_available: boolean;
  is_published: boolean;
  stock_quantity: number | null;
  par_level: number | null;
  station: string | null;
  status_badge: string;
  spice_level: string | null;
  is_halal: boolean;
  is_vegetarian: boolean;
  is_vegan: boolean;
  inclusions: (string | { label: string })[];
  primary_image_id: string | null;
  primary_image_alt: string | null;
  legacy_image_url: string | null;
  gallery: { mediaId: string; alternativeText: string; sortOrder: number }[];
  addons: {
    documentId: string;
    name: string;
    price: string | number;
    primaryImageId: string | null;
    legacyImageUrl: string | null;
  }[];
};

const MENU_IMAGE_FALLBACKS: Record<string, string> = {
  burgers: "photo-1568901346375-23c9450c58cd",
  chicken: "photo-1606755962773-d324e0a13086",
  wings: "photo-1527477396000-e27163b481c2",
  fries: "photo-1573080496219-bb080dd4f877",
  sides: "photo-1639024471283-03518883512d",
  shakes: "photo-1572490122747-3968b75cc699",
  drinks: "photo-1544145945-f90425340c7e",
  sauces: "photo-1472476443507-c7a5948772fc",
  coffee: "photo-1495474472287-4d71bcdd2085",
  waffles: "photo-1562376552-0d160a2f238d",
  food: "photo-1504674900247-0877df9cc836",
};

export function fallbackMenuImageUrl(categoryName: string | null): string {
  const category = categoryName?.toLowerCase() ?? "";
  const imageId = category.includes("waffle")
    ? MENU_IMAGE_FALLBACKS.waffles
    : category.includes("shake")
      ? MENU_IMAGE_FALLBACKS.shakes
      : category.includes("wing")
        ? MENU_IMAGE_FALLBACKS.wings
        : category.includes("chicken")
          ? MENU_IMAGE_FALLBACKS.chicken
          : category.includes("burger")
            ? MENU_IMAGE_FALLBACKS.burgers
            : category.includes("fries")
              ? MENU_IMAGE_FALLBACKS.fries
              : category.includes("sauce")
                ? MENU_IMAGE_FALLBACKS.sauces
                : category.includes("side")
                  ? MENU_IMAGE_FALLBACKS.sides
                  : category.includes("coffee") || category.includes("hot")
                    ? MENU_IMAGE_FALLBACKS.coffee
                    : category.includes("drink") || category.includes("water")
                      || category.includes("soda") || category.includes("minute maid")
                      ? MENU_IMAGE_FALLBACKS.drinks
                    : MENU_IMAGE_FALLBACKS.food;
  return `https://images.unsplash.com/${imageId}?auto=format&fit=crop&w=1200&q=85`;
}

const itemSelect = `
  select
    item.id::text,
    item.document_id,
    item.restaurant_id::text,
    item.category_id::text,
    category.document_id as category_document_id,
    category.name as category_name,
    category.icon_emoji as category_icon_emoji,
    category.sort_order as category_sort_order,
    item.name,
    item.description,
    item.price,
    item.is_available,
    item.is_published,
    item.stock_quantity,
    item.par_level,
    item.station,
    item.status_badge,
    item.spice_level,
    item.is_halal,
    item.is_vegetarian,
    item.is_vegan,
    item.inclusions,
    item.sort_order,
    item.primary_image_id::text,
    primary_media.alternative_text as primary_image_alt,
    item.legacy_image_url,
    coalesce((
      select json_agg(json_build_object(
        'mediaId', media.id::text,
        'alternativeText', media.alternative_text,
        'sortOrder', gallery.sort_order
      ) order by gallery.sort_order)
      from public.menu_item_gallery gallery
      join public.menu_media media on media.id = gallery.media_id
      where gallery.menu_item_id = item.id
        and media.restaurant_id = item.restaurant_id
    ), '[]'::json) as gallery,
    coalesce((
      select json_agg(json_build_object(
        'documentId', addon.document_id,
        'name', addon.name,
        'price', addon.price,
        'primaryImageId', addon.primary_image_id::text,
        'legacyImageUrl', addon.legacy_image_url
      ) order by relation.sort_order, addon.name)
      from public.menu_item_addons relation
      join public.menu_items addon on addon.id = relation.addon_item_id
      where relation.menu_item_id = item.id
        and addon.restaurant_id = item.restaurant_id
        and addon.is_published = true
    ), '[]'::json) as addons
  from public.menu_items item
  left join public.menu_categories category
    on category.id = item.category_id
   and category.restaurant_id = item.restaurant_id
  left join public.menu_media primary_media
    on primary_media.id = item.primary_image_id
   and primary_media.restaurant_id = item.restaurant_id
`;

function imageUrl(mediaId: string | null, baseUrl: string, legacyUrl?: string | null): string | null {
  if (mediaId) return `${baseUrl.replace(/\/+$/, "")}/media/${encodeURIComponent(mediaId)}`;
  return legacyUrl || null;
}

function mapCategory(category: CategoryRow) {
  return {
    id: category.document_id,
    documentId: category.document_id,
    name: category.name,
    icon_emoji: category.icon_emoji,
    sort_order: category.sort_order,
    restaurant_id: category.restaurant_id,
  };
}

function mapItem(item: MenuItemRow, baseUrl: string) {
  const primaryUrl = imageUrl(item.primary_image_id, baseUrl, item.legacy_image_url);
  const gallery = item.gallery
    .map((image) => ({
      url: imageUrl(image.mediaId, baseUrl),
      label: `View ${image.sortOrder + 1}`,
      alternative_text: image.alternativeText || null,
    }))
    .filter((image): image is { url: string; label: string; alternative_text: string | null } => Boolean(image.url));
  const images = [
    ...(primaryUrl
      ? [{
          url: primaryUrl,
          label: "Main View",
          alternative_text: item.primary_image_alt || item.name,
        }]
      : []),
    ...gallery,
  ].slice(0, 3);
  if (images.length === 0) {
    images.push({
      url: fallbackMenuImageUrl(item.category_name),
      label: "Illustrative image",
      alternative_text: `Illustrative image for ${item.name}`,
    });
  }

  return {
    id: item.document_id,
    documentId: item.document_id,
    name: item.name,
    description: item.description,
    price: Number(item.price),
    is_available: item.is_available && (item.stock_quantity === null || item.stock_quantity > 0),
    isPublished: item.is_published,
    status_badge: item.status_badge,
    spice_level: item.spice_level,
    is_halal: item.is_halal,
    is_vegetarian: item.is_vegetarian,
    is_vegan: item.is_vegan,
    restaurant_id: item.restaurant_id,
    category: item.category_document_id
      ? {
          id: item.category_document_id,
          documentId: item.category_document_id,
          name: item.category_name,
          icon_emoji: item.category_icon_emoji,
          sort_order: item.category_sort_order,
          restaurant_id: item.restaurant_id,
        }
      : null,
    image: images[0] ?? null,
    images,
    primaryImageId: item.primary_image_id,
    galleryMediaIds: item.gallery.map((image) => image.mediaId),
    inclusions: item.inclusions.map((inclusion) => (
      typeof inclusion === "string" ? { label: inclusion } : inclusion
    )),
    suggestedAddonIds: item.addons.map((addon) => addon.documentId),
    suggested_addons: item.addons.map((addon) => {
      const addonImageUrl = imageUrl(addon.primaryImageId, baseUrl, addon.legacyImageUrl);
      return {
        id: addon.documentId,
        documentId: addon.documentId,
        name: addon.name,
        price: Number(addon.price),
        image: addonImageUrl
          ? { url: addonImageUrl, label: "Main View", alternative_text: addon.name }
          : null,
      };
    }),
    stockQuantity: item.stock_quantity,
    parLevel: item.par_level,
    station: item.station,
    sortOrder: item.sort_order ?? 0,
  };
}

export function publicMenuApiBaseUrl(req: Request): string {
  const configured = process.env.PUBLIC_API_BASE_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const protocol = req.get("x-forwarded-proto")?.split(",")[0]?.trim() || req.protocol;
  return `${protocol}://${req.get("host")}/api/v1`;
}

export async function fetchMenuCatalog(
  restaurantId: string,
  baseUrl: string,
  options: { availableOnly?: boolean; includeUnpublished?: boolean } = {},
) {
  const categoryPublishedFilter = options.includeUnpublished ? "" : "and is_published = true";
  const { rows: categories } = await query<CategoryRow>(
    `select id::text, document_id, restaurant_id::text, name, icon_emoji, sort_order
     from public.menu_categories
     where restaurant_id = $1 ${categoryPublishedFilter}
     order by sort_order, name`,
    [restaurantId],
  );
  const availableFilter = options.availableOnly
    ? "and item.is_available = true and (item.stock_quantity is null or item.stock_quantity > 0)"
    : "";
  const publishedFilter = options.includeUnpublished
    ? ""
    : "and item.is_published = true and (category.id is null or category.is_published = true)";
  const { rows: items } = await query<MenuItemRow>(
    `${itemSelect}
     where item.restaurant_id = $1
       ${publishedFilter}
       ${availableFilter}
     order by category.sort_order nulls last, item.sort_order, item.name`,
    [restaurantId],
  );
  return {
    categories: categories.map(mapCategory),
    items: items.map((item) => mapItem(item, baseUrl)),
  };
}

export async function fetchMenuItemByDocumentId(
  documentId: string,
  restaurantId: string,
  baseUrl: string,
  includeUnpublished = false,
) {
  const publishedFilter = includeUnpublished
    ? ""
    : "and item.is_published = true and (category.id is null or category.is_published = true)";
  const { rows } = await query<MenuItemRow>(
    `${itemSelect}
     where item.restaurant_id = $1 and item.document_id = $2 ${publishedFilter}`,
    [restaurantId, documentId],
  );
  return rows[0] ? mapItem(rows[0], baseUrl) : null;
}

export async function resolveMenuItems(
  documentIds: string[] | undefined,
  restaurantId: string,
): Promise<Map<string, {
  documentId: string;
  name: string;
  description: string;
  price: number | null;
  restaurantId: string;
  isAvailable: boolean;
  stockQuantity: number | null;
  parLevel: number | null;
  category: string | null;
}>> {
  const values: unknown[] = [restaurantId];
  let documentFilter = "";
  if (documentIds) {
    values.push([...new Set(documentIds)]);
    documentFilter = "and item.document_id = any($2::text[])";
  }
  const { rows } = await query(
    `select item.document_id, item.name, item.description, item.price,
            item.restaurant_id::text, item.is_available, item.stock_quantity,
            item.par_level, category.name as category_name
     from public.menu_items item
     left join public.menu_categories category
       on category.id = item.category_id and category.restaurant_id = item.restaurant_id
     where item.restaurant_id = $1
       and item.is_published = true
       ${documentFilter}`,
    values,
  );
  return new Map(rows.map((row) => [String(row.document_id), {
    documentId: String(row.document_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    price: row.price === null ? null : Number(row.price),
    restaurantId: String(row.restaurant_id),
    isAvailable: row.is_available === true && (row.stock_quantity === null || Number(row.stock_quantity) > 0),
    stockQuantity: row.stock_quantity === null ? null : Number(row.stock_quantity),
    parLevel: row.par_level === null ? null : Number(row.par_level),
    category: typeof row.category_name === "string" ? row.category_name : null,
  }]));
}

export async function createMenuDocumentId(prefix: "cat" | "item" | "slide" = "item"): Promise<string> {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}
