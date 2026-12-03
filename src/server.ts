import express from "express";
import { apiRouter } from "./routes/index.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { corsMiddleware } from "./middleware/cors.js";
import { query } from "./lib/database.js";

const app = express();
const port = Number(process.env.PORT ?? 4000);

app.use(corsMiddleware);
app.use(express.json());

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/ready", async (_req, res, next) => {
  try {
    await query("SELECT 1");
    const { rows } = await query<{ catalog_schema_ready: boolean }>(
      `with required(table_name, column_name) as (
         values
           ('menu_categories', 'document_id'),
           ('menu_categories', 'restaurant_id'),
           ('menu_categories', 'name'),
           ('menu_categories', 'icon_emoji'),
           ('menu_categories', 'sort_order'),
           ('menu_categories', 'is_published'),
           ('menu_items', 'document_id'),
           ('menu_items', 'restaurant_id'),
           ('menu_items', 'category_id'),
           ('menu_items', 'price'),
           ('menu_items', 'stock_quantity'),
           ('menu_items', 'primary_image_id'),
           ('menu_items', 'legacy_image_url'),
           ('menu_item_gallery', 'menu_item_id'),
           ('menu_item_gallery', 'media_id'),
           ('menu_item_addons', 'menu_item_id'),
           ('menu_item_addons', 'addon_item_id'),
           ('menu_media', 'mime_type'),
           ('menu_media', 'file_bytes'),
           ('showcase_slides', 'media_id')
       )
       select not exists (
         select 1
         from required
         where not exists (
           select 1
           from information_schema.columns
           where table_schema = 'public'
             and table_name = required.table_name
             and column_name = required.column_name
         )
       ) as catalog_schema_ready`,
    );
    if (!rows[0]?.catalog_schema_ready) {
      res.status(503).json({ status: "error", database: "connected", catalog: "not_ready" });
      return;
    }
    res.json({ status: "ok", database: "connected", catalog: "ready" });
  } catch (error) {
    next(error);
  }
});

app.use("/api/v1", apiRouter);
app.use(errorHandler);

app.listen(port, () => console.log(`Server listening on port ${port}`));
