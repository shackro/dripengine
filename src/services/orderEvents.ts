import { EventEmitter } from "node:events";
import { Client } from "pg";

const ORDER_EVENT_CHANNEL = "operations_order_changes";

export interface OrderChangeEvent {
  restaurantId: string;
  orderId: string;
  operation: "INSERT" | "UPDATE" | "DELETE";
}

const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(50);

let listenerClient: Client | null = null;
let connecting: Promise<void> | null = null;
let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectDelay = 1000;

function isOrderChangeEvent(value: unknown): value is OrderChangeEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.restaurantId === "string"
    && typeof event.orderId === "string"
    && ["INSERT", "UPDATE", "DELETE"].includes(String(event.operation))
  );
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void ensureOrderEventListener().catch((error: unknown) => {
      console.error(
        "PostgreSQL order event listener reconnect failed",
        error instanceof Error ? error.name : "UnknownError",
      );
    });
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
}

export function subscribeToOrderChanges(
  callback: (event: OrderChangeEvent) => void,
): () => void {
  orderEvents.on("change", callback);
  return () => orderEvents.off("change", callback);
}

export async function ensureOrderEventListener(): Promise<void> {
  if (listenerClient) return;
  if (connecting) return connecting;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required for live order updates.");
  }

  const client = new Client({ connectionString, keepAlive: true });
  client.on("notification", (notification) => {
    if (notification.channel !== ORDER_EVENT_CHANNEL || !notification.payload) return;
    try {
      const event: unknown = JSON.parse(notification.payload);
      if (!isOrderChangeEvent(event)) {
        console.error("Received an invalid PostgreSQL order event payload");
        return;
      }
      orderEvents.emit("change", event);
    } catch (error) {
      console.error(
        "Could not decode PostgreSQL order event",
        error instanceof Error ? error.name : "UnknownError",
      );
    }
  });
  client.on("error", (error: Error) => {
    if (listenerClient !== client) return;
    listenerClient = null;
    console.error("PostgreSQL order event listener failed", error.name);
    scheduleReconnect();
  });
  client.on("end", () => {
    if (listenerClient !== client) return;
    listenerClient = null;
    scheduleReconnect();
  });

  connecting = (async () => {
    try {
      await client.connect();
      await client.query(`listen ${ORDER_EVENT_CHANNEL}`);
      listenerClient = client;
      reconnectDelay = 1000;
    } catch (error) {
      try {
        await client.end();
      } catch (closeError) {
        console.error(
          "Could not close failed PostgreSQL order event listener",
          closeError instanceof Error ? closeError.name : "UnknownError",
        );
      }
      throw error;
    }
  })();

  try {
    await connecting;
  } catch (error) {
    scheduleReconnect();
    throw error;
  } finally {
    connecting = null;
  }
}
