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
      `select to_regclass('public.menu_categories') is not null
        and to_regclass('public.menu_items') is not null
        and to_regclass('public.menu_media') is not null
        and to_regclass('public.showcase_slides') is not null as catalog_schema_ready`,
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
