import { z } from "zod";

const nullableUuid = z.string().uuid().nullable().optional();

export const menuCategorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  iconEmoji: z.string().trim().max(16).default("🍽️"),
  sortOrder: z.number().int().min(0).max(10000).default(0),
  isPublished: z.boolean().default(true),
});

export const menuItemSchema = z.object({
  name: z.string().trim().min(1).max(180),
  description: z.string().trim().max(4000).default(""),
  price: z.number().finite().min(0).max(10000000),
  categoryId: z.string().trim().min(1).max(128).nullable().optional(),
  isAvailable: z.boolean().default(true),
  isPublished: z.boolean().default(true),
  stockQuantity: z.number().int().min(0).nullable().default(null),
  parLevel: z.number().int().min(0).nullable().default(null),
  station: z.enum(["grill", "cold_bar"]).nullable().default(null),
  statusBadge: z.enum(["none", "best_seller", "chefs_choice"]).default("none"),
  spiceLevel: z.enum(["mild", "medium", "hot"]).nullable().default(null),
  isHalal: z.boolean().default(false),
  isVegetarian: z.boolean().default(false),
  isVegan: z.boolean().default(false),
  inclusions: z.array(z.string().trim().min(1).max(160)).max(30).default([]),
  primaryImageId: nullableUuid,
  galleryMediaIds: z.array(z.string().uuid()).max(2).default([]),
  suggestedAddonIds: z.array(z.string().trim().min(1).max(128)).max(30).default([]),
  sortOrder: z.number().int().min(0).max(10000).default(0),
});

export const showcaseSlideSchema = z.object({
  tabLabel: z.string().trim().min(1).max(80),
  badge: z.string().trim().max(80).default(""),
  headline: z.string().trim().min(1).max(200),
  highlightWord: z.string().trim().max(80).default(""),
  description: z.string().trim().max(2000).default(""),
  priceOrTag: z.string().trim().max(100).default(""),
  ctaLabel: z.string().trim().max(80).default(""),
  buttonLink: z.string().trim().min(1).max(2048).default("/menu"),
  scrollTargetId: z.string().trim().max(64).regex(/^(?:[A-Za-z][A-Za-z\d_-]{0,63})?$/).default(""),
  visualType: z.enum(["image", "video"]).default("image"),
  accentColor: z.enum(["amber", "pink", "lime", "sky"]).default("amber"),
  heightPreset: z.enum(["compact", "standard", "tall"]).default("standard"),
  mediaId: nullableUuid,
  mediaUrl: z.string().trim().max(2048).default(""),
  autoPlaySeconds: z.number().int().min(3).max(30).default(7),
  pauseOnHover: z.boolean().default(true),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(10000).default(0),
  layout: z.enum(["media-left", "media-right"]).default("media-left"),
});

export function isValidImageType(mimeType: string): mimeType is "image/jpeg" | "image/png" | "image/webp" {
  return ["image/jpeg", "image/png", "image/webp"].includes(mimeType);
}

export function hasImageSignature(mimeType: string, bytes: Buffer): boolean {
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === "image/png") {
    return bytes.length >= 8
      && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === "image/webp") {
    return bytes.length >= 12
      && bytes.toString("ascii", 0, 4) === "RIFF"
      && bytes.toString("ascii", 8, 12) === "WEBP";
  }
  return false;
}
