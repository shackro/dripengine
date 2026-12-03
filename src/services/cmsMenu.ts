import { getCmsApiCredentials, normalizeCmsApiToken } from "./cmsCredentials.js";

export interface DishSelection {
  dishId: string;
  quantity: number;
  spiceLevel?: string;
  specialInstructions?: string;
  addons?: { dishId: string; quantity: number }[];
}

export interface ResolvedAddon {
  dishId: string;
  name: string;
  price: number;
  quantity: number;
}

export interface ResolvedOrderItem {
  dishId: string;
  cms_item_id: string;
  name: string;
  price: number;
  qty: number;
  spiceLevel: string | null;
  specialInstructions: string | null;
  addons: ResolvedAddon[];
}

export interface CmsMenuItem {
  documentId: string;
  name: string;
  description: string;
  price: number | null;
  restaurantId: string;
  isAvailable: boolean;
  stockQuantity: number | null;
  parLevel: number | null;
  category: string | null;
}

export interface CmsShowcaseSlide {
  documentId: string;
  restaurantId: string;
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
}

export type CmsShowcaseSlideUpdate = Omit<CmsShowcaseSlide, "documentId" | "restaurantId">;

type ResolveResult =
  | { success: true; items: ResolvedOrderItem[] }
  | { success: false; error: string };

export class CmsServiceError extends Error {
  readonly expose = true;

  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "CmsServiceError";
  }
}

async function cmsConfiguration(restaurantId: string) {
  const credentials = await getCmsApiCredentials(restaurantId);
  if (!credentials.apiBaseUrl) {
    throw new CmsServiceError("CMS API URL is not configured. Set it in the manager CMS settings.", 503);
  }
  return credentials;
}

function cmsHeaders(token: string | null): HeadersInit {
  const headers: Record<string, string> = {};
  const normalizedToken = normalizeCmsApiToken(token);
  if (normalizedToken) headers.Authorization = `Bearer ${normalizedToken}`;
  return headers;
}

function requireCmsToken(token: string | null): string {
  const normalizedToken = normalizeCmsApiToken(token);
  if (!normalizedToken) {
    throw new CmsServiceError("A Strapi API token is required. Configure it in the manager CMS settings.", 503);
  }
  return normalizedToken;
}

async function cmsFetch(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: init?.signal ?? AbortSignal.timeout(15000),
    });
  } catch (error) {
    const cause = error && typeof error === "object" && "cause" in error
      ? error.cause
      : undefined;
    const code = cause && typeof cause === "object" && "code" in cause
      ? cause.code
      : undefined;
    const safeCode = typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code)
      ? code
      : undefined;
    const reason = error instanceof Error && error.name === "TimeoutError"
      ? "timed out"
      : safeCode
        ? `could not be reached (network error ${safeCode})`
        : "could not be reached";
    throw new CmsServiceError(
      `Strapi ${reason}. Check CMS_API_URL and server availability.`,
      503,
    );
  }

  if (response.ok) return response;
  if (response.status === 401) {
    throw new CmsServiceError(
      "Strapi returned HTTP 401. The configured API token is invalid, expired, revoked, or not being sent. Replace it in manager CMS settings.",
      502,
    );
  }
  if (response.status === 403) {
    const method = (init?.method ?? "GET").toUpperCase();
    throw new CmsServiceError(
      `Strapi returned HTTP 403 for ${method} ${new URL(url).pathname}. The token is recognized but lacks this action's permission. Grant the matching find or update permission in the Strapi API token scope.`,
      502,
    );
  }
  if (response.status === 404) {
    throw new CmsServiceError(
      `Strapi route ${new URL(url).pathname} was not found. Deploy the required CMS content type and API route.`,
      502,
    );
  }
  throw new CmsServiceError(`Strapi request failed with HTTP ${response.status}.`, 502);
}

export async function verifyCmsApiConnection(
  apiBaseUrl: string,
  apiToken: string | null,
): Promise<void> {
  const token = requireCmsToken(apiToken);
  const params = new URLSearchParams({ "pagination[pageSize]": "1" });
  const response = await cmsFetch(
    `${apiBaseUrl.replace(/\/+$/, "")}/menu-items?${params}`,
    { headers: cmsHeaders(token) },
  );
  const body: any = await response.json();
  if (!Array.isArray(body?.data)) {
    throw new CmsServiceError("Strapi connected but returned an invalid menu-items response.", 502);
  }
}

function flattenCmsItem(record: any): CmsMenuItem | undefined {
  const item = record?.attributes
    ? { ...record.attributes, documentId: record.documentId ?? record.id }
    : record;
  const restaurantRelation = item?.restaurant?.data ?? item?.restaurant;
  const restaurantValue =
    item?.restaurant_id ?? restaurantRelation?.documentId ?? restaurantRelation?.id;
  const restaurantId =
    typeof restaurantValue === "string" || typeof restaurantValue === "number"
      ? String(restaurantValue)
      : restaurantValue?.documentId ?? restaurantValue?.id;
  const category = item?.category?.data ?? item?.category;
  const categoryAttributes = category?.attributes ?? category;
  const stockQuantity = item?.stock_quantity;
  const parLevel = item?.par_level;
  if (
    typeof item?.documentId !== "string" ||
    typeof item?.name !== "string" ||
    (item?.price != null && typeof item.price !== "number") ||
    !restaurantId
  ) {
    return undefined;
  }
  return {
    documentId: item.documentId,
    name: item.name,
    description: typeof item.description === "string" ? item.description : "",
    price: typeof item.price === "number" ? item.price : null,
    restaurantId: String(restaurantId),
    isAvailable: item.is_available === true,
    stockQuantity: Number.isInteger(stockQuantity) ? stockQuantity : null,
    parLevel: Number.isInteger(parLevel) ? parLevel : null,
    category: typeof categoryAttributes?.name === "string" ? categoryAttributes.name : null,
  };
}

export async function fetchCmsMenuItems(
  documentIds: string[] | undefined,
  restaurantId: string,
): Promise<Map<string, CmsMenuItem>> {
  const { apiBaseUrl, apiToken } = await cmsConfiguration(restaurantId);
  const items = new Map<string, CmsMenuItem>();
  const uniqueIds = documentIds ? [...new Set(documentIds)] : undefined;
  for (let page = 1; page <= 100; page += 1) {
    const params = new URLSearchParams();
    uniqueIds?.forEach((id, index) =>
      params.append(`filters[documentId][$in][${index}]`, id),
    );
    params.set("pagination[page]", String(page));
    params.set("pagination[pageSize]", "100");
    const response = await cmsFetch(`${apiBaseUrl}/menu-items?${params}`, {
      headers: cmsHeaders(apiToken),
    });
    const body: any = await response.json();
    if (!Array.isArray(body?.data)) throw new Error("CMS returned an invalid menu response");
    for (const record of body.data) {
      const item = flattenCmsItem(record);
      if (item) items.set(item.documentId, item);
    }
    const pageCount = body.meta?.pagination?.pageCount;
    if (
      (typeof pageCount === "number" && page >= pageCount) ||
      (typeof pageCount !== "number" && body.data.length < 100) ||
      body.data.length === 0
    ) {
      break;
    }
  }
  return items;
}

export async function updateCmsInventory(
  documentId: string,
  restaurantId: string,
  changes: {
    isAvailable?: boolean;
    stockQuantity?: number | null;
    parLevel?: number | null;
  },
): Promise<CmsMenuItem> {
  const { apiBaseUrl, apiToken } = await cmsConfiguration(restaurantId);
  const token = requireCmsToken(apiToken);
  const current = (await fetchCmsMenuItems([documentId], restaurantId)).get(documentId);
  if (!current) throw new Error("CMS menu item not found");
  if (current.restaurantId !== restaurantId) throw new Error("CMS menu item is outside this restaurant");

  const stockQuantity = changes.stockQuantity === undefined
    ? current.stockQuantity
    : changes.stockQuantity;
  const isAvailable = changes.stockQuantity === 0
    ? false
    : changes.isAvailable ?? current.isAvailable;
  if (isAvailable && stockQuantity === 0) {
    throw new Error("A menu item cannot be made available while its stock is zero.");
  }
  const data: Record<string, unknown> = {};
  if (changes.stockQuantity !== undefined) data.stock_quantity = changes.stockQuantity;
  if (changes.parLevel !== undefined) data.par_level = changes.parLevel;
  if (changes.isAvailable !== undefined || changes.stockQuantity === 0) {
    data.is_available = isAvailable;
  }

  const response = await cmsFetch(
    `${apiBaseUrl}/menu-items/${encodeURIComponent(documentId)}?status=published`,
    {
      method: "PUT",
      headers: { ...cmsHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ data }),
    },
  );
  return {
    ...current,
    stockQuantity,
    parLevel: changes.parLevel === undefined ? current.parLevel : changes.parLevel,
    isAvailable,
  };
}

function flattenCmsShowcaseSlide(
  record: any,
  restaurantId: string,
  apiBaseUrl: string,
): CmsShowcaseSlide | undefined {
  const item = record?.attributes
    ? { ...record.attributes, documentId: record.documentId ?? record.id }
    : record;
  const relatedRestaurant = item?.restaurant?.data ?? item?.restaurant;
  const relatedRestaurantId = item?.restaurant_id
    ?? relatedRestaurant?.documentId
    ?? relatedRestaurant?.id;
  const media = item?.media?.data ?? item?.media;
  const mediaAttributes = media?.attributes ?? media;
  const mediaSource = item?.mediaUrl ?? item?.media_url ?? mediaAttributes?.url ?? "";
  let mediaUrl = typeof mediaSource === "string" ? mediaSource.trim() : "";
  if (mediaUrl.startsWith("/")) {
    mediaUrl = new URL(mediaUrl, `${new URL(apiBaseUrl).origin}/`).toString();
  }
  if (
    typeof item?.documentId !== "string"
    || String(relatedRestaurantId ?? "") !== restaurantId
  ) {
    return undefined;
  }
  const visualType = item.visualType === "video" ? "video" : "image";
  const accentColor = ["amber", "pink", "lime", "sky"].includes(item.accentColor ?? item.accent)
    ? item.accentColor ?? item.accent
    : "amber";
  const heightPreset = ["compact", "standard", "tall"].includes(item.heightPreset)
    ? item.heightPreset
    : "standard";
  const layout = item.layout === "media-right" ? "media-right" : "media-left";
  const autoPlaySeconds = Number(item.autoplay_seconds);
  const sortOrder = Number(item.sort_order);
  return {
    documentId: item.documentId,
    restaurantId,
    tabLabel: String(item.tabLabel ?? item.tab_label ?? ""),
    badge: String(item.badge ?? item.eyebrow ?? ""),
    headline: String(item.headline ?? ""),
    highlightWord: String(item.highlightWord ?? ""),
    description: String(item.description ?? item.body ?? ""),
    priceOrTag: String(item.priceOrTag ?? ""),
    ctaLabel: String(item.ctaLabel ?? item.button_label ?? ""),
    buttonLink: String(item.button_link ?? "/menu"),
    scrollTargetId: String(item.scrollTargetId ?? item.scroll_target_id ?? ""),
    visualType,
    accentColor,
    heightPreset,
    mediaUrl,
    autoPlaySeconds: Number.isInteger(autoPlaySeconds) && autoPlaySeconds >= 3 && autoPlaySeconds <= 30
      ? autoPlaySeconds
      : 7,
    pauseOnHover: item.pause_on_hover !== false,
    isActive: item.is_active === true,
    sortOrder: Number.isInteger(sortOrder) && sortOrder >= 0 ? sortOrder : 0,
    layout,
  };
}

export async function fetchCmsShowcaseSlides(restaurantId: string): Promise<CmsShowcaseSlide[]> {
  const { apiBaseUrl, apiToken } = await cmsConfiguration(restaurantId);
  const slides: CmsShowcaseSlide[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const params = new URLSearchParams({
      "filters[restaurant_id][$eq]": restaurantId,
      "pagination[page]": String(page),
      "pagination[pageSize]": "100",
      "sort[0]": "sort_order:asc",
      "status": "published",
      "populate[media]": "true",
    });
    const response = await cmsFetch(`${apiBaseUrl}/showcase-slides?${params}`, {
      headers: cmsHeaders(apiToken),
    });
    const body: any = await response.json();
    if (!Array.isArray(body?.data)) throw new Error("CMS returned an invalid showcase response");
    for (const record of body.data) {
      const slide = flattenCmsShowcaseSlide(record, restaurantId, apiBaseUrl);
      if (slide) slides.push(slide);
    }
    const pageCount = body.meta?.pagination?.pageCount;
    if (
      (typeof pageCount === "number" && page >= pageCount)
      || (typeof pageCount !== "number" && body.data.length < 100)
      || body.data.length === 0
    ) {
      break;
    }
  }
  return slides;
}

export async function updateCmsShowcaseSlide(
  documentId: string,
  restaurantId: string,
  data: CmsShowcaseSlideUpdate,
): Promise<CmsShowcaseSlide> {
  const { apiBaseUrl, apiToken } = await cmsConfiguration(restaurantId);
  const token = requireCmsToken(apiToken);
  const current = (await fetchCmsShowcaseSlides(restaurantId))
    .find((slide) => slide.documentId === documentId);
  if (!current) throw new Error("CMS showcase slide not found in this restaurant");

  const strapiData = {
    tab_label: data.tabLabel,
    badge: data.badge,
    headline: data.headline,
    highlightWord: data.highlightWord,
    description: data.description,
    priceOrTag: data.priceOrTag,
    ctaLabel: data.ctaLabel,
    button_label: data.ctaLabel,
    button_link: data.buttonLink,
    scrollTargetId: data.scrollTargetId,
    visualType: data.visualType,
    accentColor: data.accentColor,
    heightPreset: data.heightPreset,
    media_url: data.mediaUrl,
    autoplay_seconds: data.autoPlaySeconds,
    pause_on_hover: data.pauseOnHover,
    is_active: data.isActive,
    sort_order: data.sortOrder,
    layout: data.layout,
  };
  const response = await cmsFetch(
    `${apiBaseUrl}/showcase-slides/${encodeURIComponent(documentId)}?status=published`,
    {
      method: "PUT",
      headers: { ...cmsHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ data: strapiData }),
    },
  );

  const updated = (await fetchCmsShowcaseSlides(restaurantId))
    .find((slide) => slide.documentId === documentId);
  if (!updated) throw new Error("CMS saved the slide, but it could not be reloaded");
  return updated;
}

export async function resolveCheckoutItems(
  selections: DishSelection[],
  restaurantId: string,
): Promise<ResolveResult> {
  const ids = selections.flatMap((item) => [
    item.dishId,
    ...(item.addons ?? []).map((addon) => addon.dishId),
  ]);
  const menuItems = await fetchCmsMenuItems(ids, restaurantId);
  const resolved: ResolvedOrderItem[] = [];

  for (const selection of selections) {
    const menuItem = menuItems.get(selection.dishId);
    if (!menuItem) return { success: false, error: "A selected menu item was not found" };
    if (menuItem.restaurantId !== restaurantId) {
      return { success: false, error: "A selected menu item does not belong to this restaurant" };
    }
    if (!menuItem.isAvailable) {
      return { success: false, error: `${menuItem.name} is currently unavailable` };
    }
    if (menuItem.price === null) {
      return { success: false, error: `The price for ${menuItem.name} has not been set by the branch` };
    }

    const addons: ResolvedAddon[] = [];
    for (const addonSelection of selection.addons ?? []) {
      const addon = menuItems.get(addonSelection.dishId);
      if (!addon || addon.restaurantId !== restaurantId || !addon.isAvailable) {
        return { success: false, error: "A selected add-on is unavailable" };
      }
      if (addon.price === null) {
        return { success: false, error: `The price for ${addon.name} has not been set by the branch` };
      }
      addons.push({
        dishId: addon.documentId,
        name: addon.name,
        price: addon.price,
        quantity: addonSelection.quantity,
      });
    }
    resolved.push({
      dishId: menuItem.documentId,
      cms_item_id: menuItem.documentId,
      name: menuItem.name,
      price: menuItem.price,
      qty: selection.quantity,
      spiceLevel: selection.spiceLevel ?? null,
      specialInstructions: selection.specialInstructions ?? null,
      addons,
    });
  }
  return { success: true, items: resolved };
}

export async function resolveOrderItems(
  items: { cms_item_id: string; qty: number }[],
  restaurantId: string,
): Promise<ResolveResult> {
  return resolveCheckoutItems(
    items.map((item) => ({ dishId: item.cms_item_id, quantity: item.qty })),
    restaurantId,
  );
}
