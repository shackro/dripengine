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

app.get("/ready", async (_req, res) => {
  await query("SELECT 1");
  res.json({ status: "ok", database: "connected" });
});

app.use("/api/v1", apiRouter);
app.use(errorHandler);

app.listen(port, () => console.log(`Server listening on port ${port}`));
