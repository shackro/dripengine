import { Router } from "express";
import { ordersRouter } from "./orders.js";
import { customersRouter } from "./customers.js";
import { authRouter } from "./auth.js";
import { operationsRouter, publicPromotionsRouter } from "./operations.js";
import { paymentsRouter } from "./payments.js";
import { tabsRouter } from "./tabs.js";
import { adminCatalogRouter, publicMenuRouter } from "./menu.js";

export const apiRouter = Router();

apiRouter.use("/orders", ordersRouter);
apiRouter.use("/customers", customersRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/ops", operationsRouter);
apiRouter.use("/ops/catalog", adminCatalogRouter);
apiRouter.use(publicMenuRouter);
apiRouter.use("/promotions", publicPromotionsRouter);
apiRouter.use(paymentsRouter);
apiRouter.use("/tabs", tabsRouter);
