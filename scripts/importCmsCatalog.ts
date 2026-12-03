import "dotenv/config";
import { createHash } from "node:crypto";
import { closeDatabasePool, getDatabasePool } from "../src/lib/database.js";
import { hasImageSignature, isValidImageType } from "../src/schemas/menuSchemas.js";

const DEFAULT_RESTAURANT_ID = "11111111-1111-4111-8111-111111111111";
const STOREFRONT_URL = "https://dripburgers.africa.restaurant/";
const STOREFRONT_IMAGE_BASE = "https://res.cloudinary.com/dbdlvvsd2/image/upload/images/1644/";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_SIZE = 100;

type JsonRecord = Record<string, unknown>;

interface SourceCategory {
  documentId: string;
  name: string;
  iconEmoji: string;
  sortOrder: number;
}

interface SourceItem {
  documentId: string;
  name: string;
  description: string;
  price: number;
  categoryDocumentId: string | null;
  isAvailable: boolean;
  isPublished: boolean;
  stockQuantity: number | null;
  parLevel: number | null;
  station: "grill" | "cold_bar" | null;
  statusBadge: "none" | "best_seller" | "chefs_choice";
  spiceLevel: "mild" | "medium" | "hot" | null;
  isHalal: boolean;
  isVegetarian: boolean;
  isVegan: boolean;
  inclusions: string[];
  addonDocumentIds: string[];
  sortOrder: number;
  imageUrls: string[];
}

interface SourceSlide {
  documentId: string;
  tabLabel: string;
  badge: string;
  headline: string;
  highlightWord: string;
  description: string;
  priceOrTag: string;
  ctaLabel: string;
  buttonLink: string;
  scrollTargetId: string;
  visualType: "image" | "video";
  accentColor: "amber" | "pink" | "lime" | "sky";
  heightPreset: "compact" | "standard" | "tall";
  mediaUrl: string;
  autoPlaySeconds: number;
  pauseOnHover: boolean;
  isActive: boolean;
  sortOrder: number;
  layout: "media-left" | "media-right";
  imageUrl: string | null;
}

interface DownloadedImage {
  url: string;
  filename: string;
  mimeType: string;
  bytes: Buffer;
  sha256: string;
}

function object(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function unwrapRelation(value: unknown): JsonRecord[] {
  const relation = object(value);
  const data = Object.hasOwn(relation, "data") ? relation.data : value;
  if (Array.isArray(data)) return data.map((entry) => flattenRecord(object(entry)));
  if (!data || typeof data !== "object") return [];
  return [flattenRecord(object(data))];
}

function flattenRecord(record: JsonRecord): JsonRecord {
  const attributes = object(record.attributes);
  return {
    ...attributes,
    ...record,
    documentId: record.documentId ?? attributes.documentId ?? record.id ?? attributes.id,
  };
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Catalog source has an invalid ${label}.`);
  return value.trim();
}

async function fetchWithRetry(url: URL, init: RequestInit, timeoutMs: number): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (attempt === 2) {
        const detail = error instanceof Error ? error.message : "unknown network error";
        throw new Error(`Request to ${url.pathname} failed after 3 attempts: ${detail}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  throw new Error(`Request to ${url.pathname} failed after retries.`);
}

function normalizeName(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function approvedStorefrontImageUrl(filename: unknown): string | null {
  if (typeof filename !== "string" || !/^[a-z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(filename.trim())) {
    return null;
  }
  return new URL(filename.trim(), STOREFRONT_IMAGE_BASE).toString();
}

async function fetchJson(url: URL, token?: string): Promise<JsonRecord> {
  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    redirect: "error",
  }, 20000);
  if (!response.ok) {
    let detail = "";
    try {
      detail = await response.text();
    } catch {
      detail = "";
    }
    if (detail.includes("Invalid key gallery")) throw new Error("Source CMS does not support gallery population.");
    throw new Error(`Catalog source returned HTTP ${response.status} for ${url.pathname}.`);
  }
  return object(await response.json());
}

async function fetchCmsCollection(
  apiBaseUrl: string,
  collection: "categories" | "menu-items" | "showcase-slides",
  restaurantId: string,
  token?: string,
  includeGallery = true,
): Promise<JsonRecord[]> {
  const results: JsonRecord[] = [];
  const url = new URL(`${apiBaseUrl.replace(/\/+$/, "")}/${collection}`);
  for (let page = 1; page <= 100; page += 1) {
    url.search = "";
    url.searchParams.set("filters[restaurant_id][$eq]", restaurantId);
    url.searchParams.set("pagination[page]", String(page));
    url.searchParams.set("pagination[pageSize]", String(MAX_PAGE_SIZE));
    if (collection === "menu-items") {
      const populates = ["category", "image", "inclusions", "suggested_addons"];
      if (includeGallery) populates.push("gallery");
      for (const populate of populates) {
        url.searchParams.set(`populate[${populate}]`, "true");
      }
    } else if (collection === "showcase-slides") {
      url.searchParams.set("populate[media]", "true");
    }
    const body = await fetchJson(url, token);
    if (!Array.isArray(body.data)) throw new Error(`Catalog source returned an invalid ${collection} list.`);
    results.push(...body.data.map((record) => flattenRecord(object(record))));
    const meta = object(body.meta);
    const pagination = object(meta.pagination);
    const pageCount = Number(pagination.pageCount);
    if ((Number.isInteger(pageCount) && page >= pageCount) || body.data.length < MAX_PAGE_SIZE) break;
  }
  return results;
}

async function fetchOfficialImageCatalog(): Promise<Map<string, string>> {
  const response = await fetchWithRetry(new URL(STOREFRONT_URL), {
    headers: { Accept: "text/html" },
    redirect: "error",
  }, 20000);
  if (!response.ok) throw new Error(`Official menu source returned HTTP ${response.status}.`);
  const html = await response.text();
  const pageData = html.match(/<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/)?.[1];
  if (!pageData) throw new Error("Official menu source did not contain its catalog data.");
  const pageProps = object(object(JSON.parse(pageData)).props);
  const props = object(pageProps.pageProps);
  const store = object(props.store);
  const categories = props.visibleProducts;
  if (store.name !== "Drip Burgers" || !Array.isArray(categories)) {
    throw new Error("Official menu source identity or catalog format did not match.");
  }
  const images = new Map<string, string>();
  for (const categoryValue of categories) {
    const category = object(categoryValue);
    if (!Array.isArray(category.products)) continue;
    for (const productValue of category.products) {
      const product = object(productValue);
      if (product.status === 0 || typeof product.name !== "string" || !Array.isArray(product.images)) continue;
      const image = product.images.map(object).find((candidate) => typeof candidate.image === "string");
      const url = approvedStorefrontImageUrl(image?.image);
      if (url) images.set(normalizeName(product.name), url);
    }
  }
  return images;
}

function safeExistingRemoteImage(value: unknown, cmsOrigin: string): string | null {
  const image = unwrapRelation(value)[0];
  const url = image?.url;
  if (typeof url !== "string" || !url.trim()) return null;
  const parsed = new URL(url, `${cmsOrigin}/`);
  if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") return null;
  return parsed.toString();
}

function collectImageUrls(
  raw: JsonRecord,
  name: string,
  officialImages: Map<string, string>,
  cmsOrigin: string,
): string[] {
  const official = officialImages.get(normalizeName(name));
  const cmsUrls = [
    safeExistingRemoteImage(raw.image, cmsOrigin),
    ...unwrapRelation(raw.gallery).map((image) => safeExistingRemoteImage(image, cmsOrigin)),
  ].filter((url): url is string => Boolean(url));
  return [...new Set([official, ...cmsUrls].filter((url): url is string => Boolean(url)))].slice(0, 3);
}

function sourceCategories(records: JsonRecord[]): SourceCategory[] {
  return records.map((record, index) => ({
    documentId: requiredText(record.documentId, "category documentId"),
    name: requiredText(record.name, "category name"),
    iconEmoji: typeof record.icon_emoji === "string" ? record.icon_emoji : "🍽️",
    sortOrder: Number.isInteger(record.sort_order) ? Number(record.sort_order) : index,
  }));
}

function sourceItems(
  records: JsonRecord[],
  categories: SourceCategory[],
  restaurantId: string,
  officialImages: Map<string, string>,
  cmsOrigin: string,
): SourceItem[] {
  const categoryIds = new Set(categories.map((category) => category.documentId));
  const results = records.map((raw, index) => {
    const documentId = requiredText(raw.documentId, "menu item documentId");
    const name = requiredText(raw.name, `menu item name (${documentId})`);
    const itemRestaurant = raw.restaurant_id;
    if (itemRestaurant && String(itemRestaurant) !== restaurantId) {
      throw new Error(`Menu item ${documentId} belongs to a different restaurant.`);
    }
    const category = unwrapRelation(raw.category)[0];
    const categoryDocumentId = category?.documentId == null ? null : String(category.documentId);
    if (categoryDocumentId && !categoryIds.has(categoryDocumentId)) {
      throw new Error(`Menu item ${name} references an unknown category.`);
    }
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price < 0) throw new Error(`Menu item ${name} has no valid price.`);
    const station = raw.station === "grill" || raw.station === "cold_bar" ? raw.station : null;
    const spiceLevel = ["mild", "medium", "hot"].includes(String(raw.spice_level))
      ? raw.spice_level as SourceItem["spiceLevel"]
      : null;
    const statusBadge = ["best_seller", "chefs_choice"].includes(String(raw.status_badge))
      ? raw.status_badge as SourceItem["statusBadge"]
      : "none";
    return {
      documentId,
      name,
      description: typeof raw.description === "string" ? raw.description : "",
      price,
      categoryDocumentId,
      isAvailable: raw.is_available !== false,
      isPublished: raw.is_published !== false,
      stockQuantity: Number.isInteger(raw.stock_quantity) && Number(raw.stock_quantity) >= 0
        ? Number(raw.stock_quantity)
        : null,
      parLevel: Number.isInteger(raw.par_level) && Number(raw.par_level) >= 0
        ? Number(raw.par_level)
        : null,
      station,
      statusBadge,
      spiceLevel,
      isHalal: raw.is_halal === true,
      isVegetarian: raw.is_vegetarian === true,
      isVegan: raw.is_vegan === true,
      inclusions: unwrapRelation(raw.inclusions)
        .map((entry) => entry.label)
        .filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
        .map((entry) => entry.trim()),
      addonDocumentIds: unwrapRelation(raw.suggested_addons)
        .map((entry) => entry.documentId)
        .filter((entry): entry is string => typeof entry === "string"),
      sortOrder: Number.isInteger(raw.sort_order) ? Number(raw.sort_order) : index,
      imageUrls: collectImageUrls(raw, name, officialImages, cmsOrigin),
    } satisfies SourceItem;
  });
  const documentIds = new Set<string>();
  for (const item of results) {
    if (documentIds.has(item.documentId)) throw new Error(`Duplicate menu item documentId: ${item.documentId}.`);
    documentIds.add(item.documentId);
  }
  return results;
}

function sourceSlides(
  records: JsonRecord[],
  restaurantId: string,
  cmsOrigin: string,
): SourceSlide[] {
  return records.map((raw) => {
    const documentId = requiredText(raw.documentId, "showcase slide documentId");
    const restaurantValue = raw.restaurant_id ?? unwrapRelation(raw.restaurant)[0]?.documentId;
    if (restaurantValue && String(restaurantValue) !== restaurantId) {
      throw new Error(`Showcase slide ${documentId} belongs to a different restaurant.`);
    }
    const headline = requiredText(raw.headline, `showcase slide headline (${documentId})`);
    const media = unwrapRelation(raw.media)[0];
    const visualType = raw.visualType === "video" ? "video" : "image";
    const mediaUrlValue = raw.media_url ?? raw.mediaUrl ?? media?.url;
    let mediaUrl = typeof mediaUrlValue === "string" ? mediaUrlValue.trim() : "";
    if (mediaUrl.startsWith("/")) mediaUrl = new URL(mediaUrl, `${cmsOrigin}/`).toString();
    const imageUrl = visualType === "image"
      ? safeExistingRemoteImage(raw.media, cmsOrigin)
        ?? safeExistingRemoteImage({ url: mediaUrl }, cmsOrigin)
      : null;
    const accent = raw.accentColor ?? raw.accent_color ?? raw.accent;
    const height = raw.heightPreset ?? raw.height_preset;
    const sortOrder = Number(raw.sort_order);
    const autoPlaySeconds = Number(raw.autoplay_seconds);
    return {
      documentId,
      tabLabel: String(raw.tab_label ?? raw.tabLabel ?? ""),
      badge: String(raw.badge ?? raw.eyebrow ?? ""),
      headline,
      highlightWord: String(raw.highlightWord ?? raw.highlight_word ?? ""),
      description: String(raw.description ?? raw.body ?? ""),
      priceOrTag: String(raw.priceOrTag ?? raw.price_or_tag ?? ""),
      ctaLabel: String(raw.ctaLabel ?? raw.cta_label ?? raw.button_label ?? ""),
      buttonLink: String(raw.button_link ?? raw.buttonLink ?? "/menu"),
      scrollTargetId: String(raw.scrollTargetId ?? raw.scroll_target_id ?? ""),
      visualType,
      accentColor: ["amber", "pink", "lime", "sky"].includes(String(accent))
        ? accent as SourceSlide["accentColor"]
        : "amber",
      heightPreset: ["compact", "standard", "tall"].includes(String(height))
        ? height as SourceSlide["heightPreset"]
        : "standard",
      mediaUrl: visualType === "video" && mediaUrl.startsWith("https://") ? mediaUrl : "",
      autoPlaySeconds: Number.isInteger(autoPlaySeconds) && autoPlaySeconds >= 3 && autoPlaySeconds <= 30
        ? autoPlaySeconds
        : 7,
      pauseOnHover: raw.pause_on_hover !== false,
      isActive: raw.is_active === true,
      sortOrder: Number.isInteger(sortOrder) && sortOrder >= 0 ? sortOrder : 0,
      layout: raw.layout === "media-right" ? "media-right" : "media-left",
      imageUrl,
    };
  });
}

async function downloadImage(url: string): Promise<DownloadedImage> {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "res.cloudinary.com") {
    throw new Error("Catalog media must use the approved HTTPS image host.");
  }
  const response = await fetchWithRetry(parsedUrl, {
    redirect: "error",
  }, 30000);
  if (!response.ok) throw new Error(`Menu image returned HTTP ${response.status}.`);
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!isValidImageType(mimeType)) throw new Error(`Menu image has an unsupported content type: ${mimeType || "(empty)"}.`);
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    throw new Error("Menu image exceeds the 8 MiB limit.");
  }
  if (!response.body) throw new Error("Menu image response did not contain a body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw new Error("Menu image exceeds the 8 MiB limit.");
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes);
  if (!bytes.length || !hasImageSignature(mimeType, bytes)) {
    throw new Error("Menu image is empty, exceeds 8 MiB, or does not match its content type.");
  }
  return {
    url,
    filename: decodeURIComponent(pathnameBasename(parsedUrl.pathname)),
    mimeType,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function pathnameBasename(pathname: string): string {
  return pathname.split("/").filter(Boolean).at(-1) || "menu-image";
}

async function importCatalog(
  restaurantId: string,
  categories: SourceCategory[],
  items: SourceItem[],
  slides: SourceSlide[],
  downloadedImages: Map<string, DownloadedImage>,
): Promise<void> {
  const client = await getDatabasePool().connect();
  let importLockAcquired = false;
  try {
    await client.query("select pg_advisory_lock(hashtext($1)::bigint)", [
      `legacy-cms-v1:${restaurantId}`,
    ]);
    importLockAcquired = true;
    await client.query("begin");
    const existingImport = await client.query(
      "select 1 from public.menu_catalog_imports where source = 'legacy-cms-v1' and restaurant_id = $1 for update",
      [restaurantId],
    );
    if (existingImport.rowCount) {
      await client.query("rollback");
      console.log("The legacy catalog was already imported; no database changes were made.");
      return;
    }
    const categoryIds = new Map<string, string>();
    for (const category of categories) {
      const { rows } = await client.query<{ id: string }>(
        `insert into public.menu_categories
          (document_id, restaurant_id, name, icon_emoji, sort_order, is_published)
         values ($1, $2, $3, $4, $5, true)
         on conflict (document_id) do update set
           name = excluded.name, icon_emoji = excluded.icon_emoji,
           sort_order = excluded.sort_order, is_published = true, updated_at = now()
         where public.menu_categories.restaurant_id = excluded.restaurant_id
         returning id::text`,
        [category.documentId, restaurantId, category.name, category.iconEmoji, category.sortOrder],
      );
      if (!rows[0]) throw new Error(`Category ${category.documentId} conflicts with another restaurant.`);
      categoryIds.set(category.documentId, rows[0].id);
    }

    const itemIds = new Map<string, string>();
    for (const item of items) {
      const categoryId = item.categoryDocumentId ? categoryIds.get(item.categoryDocumentId) ?? null : null;
      const imageIds: string[] = [];
      for (const url of item.imageUrls) {
        const downloaded = downloadedImages.get(url);
        if (!downloaded) throw new Error(`Image bytes were not staged for ${item.name}.`);
        const existing = await client.query<{ id: string }>(
          "select id::text from public.menu_media where restaurant_id = $1 and sha256 = $2 limit 1",
          [restaurantId, downloaded.sha256],
        );
        if (existing.rows[0]) {
          imageIds.push(existing.rows[0].id);
          continue;
        }
        const { rows } = await client.query<{ id: string }>(
          `insert into public.menu_media
            (restaurant_id, filename, mime_type, byte_length, sha256, file_bytes, alternative_text)
           values ($1, $2, $3, $4, $5, $6, $7)
           returning id::text`,
          [
            restaurantId,
            downloaded.filename,
            downloaded.mimeType,
            downloaded.bytes.length,
            downloaded.sha256,
            downloaded.bytes,
            item.name,
          ],
        );
        imageIds.push(rows[0]!.id);
      }

      const { rows } = await client.query<{ id: string }>(
        `insert into public.menu_items (
          document_id, restaurant_id, category_id, name, description, price,
          is_available, is_published, stock_quantity, par_level, station,
          status_badge, spice_level, is_halal, is_vegetarian, is_vegan,
          inclusions, primary_image_id, legacy_image_url, sort_order
        ) values (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          $16, $17::jsonb, $18, null, $19
        )
        on conflict (document_id) do update set
          category_id = excluded.category_id, name = excluded.name,
          description = excluded.description, price = excluded.price,
          is_available = excluded.is_available, is_published = excluded.is_published,
          stock_quantity = excluded.stock_quantity, par_level = excluded.par_level,
          station = excluded.station, status_badge = excluded.status_badge,
          spice_level = excluded.spice_level, is_halal = excluded.is_halal,
          is_vegetarian = excluded.is_vegetarian, is_vegan = excluded.is_vegan,
          inclusions = excluded.inclusions,
          primary_image_id = coalesce(excluded.primary_image_id, public.menu_items.primary_image_id),
          legacy_image_url = case when excluded.primary_image_id is not null then null else public.menu_items.legacy_image_url end,
          sort_order = excluded.sort_order, updated_at = now()
        where public.menu_items.restaurant_id = excluded.restaurant_id
        returning id::text`,
        [
          item.documentId,
          restaurantId,
          categoryId,
          item.name,
          item.description,
          item.price,
          item.isAvailable,
          item.isPublished,
          item.stockQuantity,
          item.parLevel,
          item.station,
          item.statusBadge,
          item.spiceLevel,
          item.isHalal,
          item.isVegetarian,
          item.isVegan,
          JSON.stringify(item.inclusions),
          imageIds[0] ?? null,
          item.sortOrder,
        ],
      );
      if (!rows[0]) throw new Error(`Menu item ${item.documentId} conflicts with another restaurant.`);
      const itemId = rows[0].id;
      itemIds.set(item.documentId, itemId);
      await client.query("delete from public.menu_item_gallery where menu_item_id = $1", [itemId]);
      for (const [index, mediaId] of imageIds.slice(1).entries()) {
        await client.query(
          "insert into public.menu_item_gallery (menu_item_id, media_id, sort_order) values ($1, $2, $3)",
          [itemId, mediaId, index],
        );
      }
    }

    for (const item of items) {
      const itemId = itemIds.get(item.documentId)!;
      await client.query("delete from public.menu_item_addons where menu_item_id = $1", [itemId]);
      for (const [index, addonDocumentId] of item.addonDocumentIds.entries()) {
        const addonId = itemIds.get(addonDocumentId);
        if (!addonId || addonId === itemId) continue;
        await client.query(
          `insert into public.menu_item_addons (menu_item_id, addon_item_id, sort_order)
           values ($1, $2, $3) on conflict do nothing`,
          [itemId, addonId, index],
        );
      }
    }

    for (const slide of slides) {
      const image = slide.imageUrl ? downloadedImages.get(slide.imageUrl) : undefined;
      let mediaId: string | null = null;
      if (image) {
        const existing = await client.query<{ id: string }>(
          "select id::text from public.menu_media where restaurant_id = $1 and sha256 = $2 limit 1",
          [restaurantId, image.sha256],
        );
        if (existing.rows[0]) {
          mediaId = existing.rows[0].id;
        } else {
          const { rows } = await client.query<{ id: string }>(
            `insert into public.menu_media
              (restaurant_id, filename, mime_type, byte_length, sha256, file_bytes, alternative_text)
             values ($1, $2, $3, $4, $5, $6, $7)
             returning id::text`,
            [restaurantId, image.filename, image.mimeType, image.bytes.length, image.sha256, image.bytes, slide.headline],
          );
          mediaId = rows[0]!.id;
        }
      }
      const { rows } = await client.query(
        `insert into public.showcase_slides (
          document_id, restaurant_id, tab_label, badge, headline, highlight_word,
          description, price_or_tag, cta_label, button_link, scroll_target_id,
          visual_type, accent_color, height_preset, media_id, media_url,
          autoplay_seconds, pause_on_hover, is_active, sort_order, layout
        ) values (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          $16, $17, $18, $19, $20, $21
        )
        on conflict (document_id) do update set
          tab_label = excluded.tab_label, badge = excluded.badge, headline = excluded.headline,
          highlight_word = excluded.highlight_word, description = excluded.description,
          price_or_tag = excluded.price_or_tag, cta_label = excluded.cta_label,
          button_link = excluded.button_link, scroll_target_id = excluded.scroll_target_id,
          visual_type = excluded.visual_type, accent_color = excluded.accent_color,
          height_preset = excluded.height_preset,
          media_id = coalesce(excluded.media_id, public.showcase_slides.media_id),
          media_url = case
            when excluded.media_id is not null then ''
            when excluded.media_url <> '' then excluded.media_url
            else public.showcase_slides.media_url
          end,
          autoplay_seconds = excluded.autoplay_seconds, pause_on_hover = excluded.pause_on_hover,
          is_active = excluded.is_active, sort_order = excluded.sort_order,
          layout = excluded.layout, updated_at = now()
        where public.showcase_slides.restaurant_id = excluded.restaurant_id
        returning id`,
        [
          slide.documentId,
          restaurantId,
          slide.tabLabel,
          slide.badge,
          slide.headline,
          slide.highlightWord,
          slide.description,
          slide.priceOrTag,
          slide.ctaLabel,
          slide.buttonLink,
          slide.scrollTargetId,
          slide.visualType,
          slide.accentColor,
          slide.heightPreset,
          mediaId,
          slide.mediaUrl,
          slide.autoPlaySeconds,
          slide.pauseOnHover,
          slide.isActive,
          slide.sortOrder,
          slide.layout,
        ],
      );
      if (!rows[0]) throw new Error(`Showcase slide ${slide.documentId} conflicts with another restaurant.`);
    }

    await client.query(
      `insert into public.menu_catalog_imports
        (source, restaurant_id, category_count, item_count, showcase_slide_count)
       values ('legacy-cms-v1', $1, $2, $3, $4)
        on conflict (source, restaurant_id) do nothing`,
      [restaurantId, categories.length, items.length, slides.length],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    if (importLockAcquired) {
      await client.query("select pg_advisory_unlock(hashtext($1)::bigint)", [
        `legacy-cms-v1:${restaurantId}`,
      ]);
    }
    client.release();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  if (args.some((argument) => !["--apply", "--dry-run"].includes(argument))) {
    throw new Error("Usage: pnpm db:import-cms [--dry-run|--apply]");
  }
  if (apply && process.env.CONFIRM_PRODUCTION_CATALOG_IMPORT !== "YES") {
    throw new Error("Write mode requires CONFIRM_PRODUCTION_CATALOG_IMPORT=YES.");
  }
  const restaurantId = process.env.STAFF_RESTAURANT_ID || DEFAULT_RESTAURANT_ID;
  const apiBaseUrl = process.env.SOURCE_CMS_API_URL || "https://dripbgcms.onrender.com/api";
  const cmsUrl = new URL(apiBaseUrl);
  if (cmsUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(cmsUrl.hostname)) {
    throw new Error("SOURCE_CMS_API_URL must use HTTPS except for localhost development.");
  }
  if (apply) {
    const { rowCount } = await getDatabasePool().query(
      "select 1 from public.menu_catalog_imports where source = 'legacy-cms-v1' and restaurant_id = $1",
      [restaurantId],
    );
    if (rowCount) {
      console.log("The legacy catalog was already imported; no database changes were made.");
      return;
    }
  }
  const token = process.env.SOURCE_CMS_API_TOKEN?.trim() || undefined;
  const officialImages = await fetchOfficialImageCatalog();
  const categoryRecords = await fetchCmsCollection(apiBaseUrl, "categories", restaurantId, token);
  let itemRecords: JsonRecord[];
  try {
    itemRecords = await fetchCmsCollection(apiBaseUrl, "menu-items", restaurantId, token);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("does not support gallery")) throw error;
    itemRecords = await fetchCmsCollection(apiBaseUrl, "menu-items", restaurantId, token, false);
  }
  const slideRecords = await fetchCmsCollection(apiBaseUrl, "showcase-slides", restaurantId, token);
  const categories = sourceCategories(categoryRecords);
  const items = sourceItems(itemRecords, categories, restaurantId, officialImages, cmsUrl.origin);
  const slides = sourceSlides(slideRecords, restaurantId, cmsUrl.origin);
  if (!categories.length || !items.length) throw new Error("The catalog source returned no categories or menu items.");

  const stagedImages = new Map<string, DownloadedImage>();
  const imageUrls = [...new Set([
    ...items.flatMap((item) => item.imageUrls),
    ...slides.map((slide) => slide.imageUrl).filter((url): url is string => Boolean(url)),
  ])];
  for (const url of imageUrls) {
    let image: DownloadedImage;
    try {
      image = await downloadImage(url);
    } catch (error) {
      const path = new URL(url).pathname;
      const detail = error instanceof Error ? error.message : "unknown download error";
      throw new Error(`Could not verify catalog image ${path}: ${detail}`);
    }
    if (apply) stagedImages.set(url, image);
  }
  if (apply) await importCatalog(restaurantId, categories, items, slides, stagedImages);

  const withImages = items.filter((item) => item.imageUrls.length > 0).length;
  console.log(JSON.stringify({
    mode: apply ? "applied" : "dry-run",
    restaurantId,
    categoryCount: categories.length,
    itemCount: items.length,
    showcaseSlideCount: slides.length,
    itemsWithImageSources: withImages,
    itemsWithoutImageSources: items.length - withImages,
    uniqueImageCount: imageUrls.length,
    databaseChanged: apply,
  }, null, 2));
}

main()
  .catch((error: unknown) => {
    console.error("Catalog import failed:", error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  })
  .finally(closeDatabasePool);
