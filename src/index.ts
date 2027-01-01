import type {
  ErrorRequestHandler,
} from "express";

import {
  MongoClient,
  MongoNetworkError,
  MongoServerSelectionError,
} from "mongodb";

import { authHandler } from "./auth.js";

import { createApp } from "./app.js";

import {
  attachNotifications,
} from "./notification-live.js";

// ==========================================
// Configuration
// ==========================================

const port = Number(
  process.env.PORT || 5000,
);

const uri =
  process.env.MONGODB_URI?.trim();

const frontendUrl = (
  process.env.FRONTEND_URL?.trim() ||
  "http://localhost:3000"
).replace(/\/+$/, "");

if (
  uri &&
  process.env.MONGODB_DB !== "studymate"
) {
  throw new Error(
    "Set MONGODB_DB=studymate",
  );
}

if (
  process.env.NODE_ENV === "production" &&
  !uri
) {
  throw new Error(
    "MONGODB_URI required",
  );
}

// ==========================================
// MongoDB Connection
// ==========================================

const client = uri
  ? new MongoClient(uri, {
      serverSelectionTimeoutMS: 20000,

      connectTimeoutMS: 10000,

      retryReads: true,

      retryWrites: true,
    })
  : null;

// ==========================================
// Database Health Check
// ==========================================

const ping = client
  ? async () => {
      await client
        .db("studymate")
        .command({
          ping: 1,
        });
    }
  : undefined;

// ==========================================
// Database Monitoring
// ==========================================

if (client && ping) {
  client.on(
    "topologyDescriptionChanged",
    (event) => {
      const before =
        event.previousDescription.type;

      const after =
        event.newDescription.type;

      if (before !== after) {
        console.info(
          new Date().toISOString(),
          "[MongoDB]",
          before,
          "->",
          after,
        );
      }
    },
  );

  client.on(
    "serverHeartbeatFailed",
    (event) => {
      console.warn(
        new Date().toISOString(),
        "[MongoDB] Heartbeat failed",
        event.failure?.name,
      );
    },
  );

  client.on(
    "connectionPoolCleared",
    () => {
      console.warn(
        new Date().toISOString(),
        "[MongoDB] Connection pool cleared",
      );
    },
  );

  // ========================================
  // Initial Connection
  // ========================================

  try {
    await ping();

    console.info(
      "[MongoDB] Connected successfully",
    );

    console.info(
      "[MongoDB] Database: studymate",
    );
  } catch (error) {
    await client.close();

    throw new Error(
      "MongoDB startup failed: " +
        (
          error instanceof Error
            ? error.name
            : "Unknown error"
        ),
    );
  }
} else {
  console.warn(
    "Catalogue mode. MongoDB is unconfigured.",
  );
}

// ==========================================
// Authentication Routes
// ==========================================

const routes = client
  ? authHandler(client)
  : undefined;

// ==========================================
// Upload Authorization Error Handling
// ==========================================

const unavailable: ErrorRequestHandler = (
  error,
  _req,
  res,
  next,
) => {
  if (
    res.headersSent ||
    !(
      error instanceof MongoNetworkError ||
      error instanceof MongoServerSelectionError
    )
  ) {
    return next(error);
  }

  console.warn(
    "[MongoDB] Upload authorization failed",
    error.name,
  );

  res
    .set("Retry-After", "3")
    .status(503)
    .json({
      error:
        "Database temporarily unavailable. Resume upload.",
    });
};

routes?.use(
  "/api/admin/materials/upload",
  unavailable,
);

// ==========================================
// Create Express Application
// ==========================================

const app = createApp(
  ping,
  routes,
  client?.db("studymate"),
);

// ==========================================
// Start HTTP Server
// ==========================================

const server = app.listen(
  port,
  () => {
    console.log(
      "StudyMate API on port",
      port,
    );

    console.log(
      "[Server] API URL:",
      `http://localhost:${port}`,
    );
  },
);

// ==========================================
// Socket.IO Notification Server
// ==========================================

const notificationServer = client
  ? attachNotifications(
      server,
      frontendUrl,
    )
  : null;

if (notificationServer) {
  console.info(
    "[Socket.IO] Notification server ready.",
  );

  console.info(
    "[Socket.IO] Allowed origin:",
    frontendUrl,
  );

  console.info(
    "[Socket.IO] Real-time notifications enabled.",
  );
} else {
  console.warn(
    "[Socket.IO] Notifications disabled in catalogue mode.",
  );
}

// ==========================================
// Graceful Shutdown
// ==========================================

let stopping = false;

// ==========================================
// Close MongoDB Connection
// ==========================================

async function closeDatabase() {
  if (!client) return;

  try {
    await client.close();

    console.info(
      "[MongoDB] Connection closed.",
    );
  } catch (error) {
    console.error(
      "[MongoDB] Close failed",
      error instanceof Error
        ? error.name
        : "Unknown error",
    );

    process.exitCode = 1;
  }
}

// ==========================================
// Shutdown Handler
// ==========================================

async function shutdown() {
  if (stopping) return;

  stopping = true;

  console.log(
    "[Server] Shutting down...",
  );

  try {
    // ======================================
    // Close Socket.IO and HTTP Server
    // ======================================

    if (notificationServer) {
      await notificationServer.close();

      console.info(
        "[Socket.IO] Notification server closed.",
      );

      console.info(
        "[Server] HTTP server closed.",
      );
    } else {
      // Catalogue mode

      await new Promise<void>(
        (resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);

              return;
            }

            resolve();
          });
        },
      );

      console.info(
        "[Server] HTTP server closed.",
      );
    }
  } catch (error) {
    console.error(
      "[Server] Shutdown failed",
      error instanceof Error
        ? error.name
        : "Unknown error",
    );

    process.exitCode = 1;
  } finally {
    await closeDatabase();

    console.info(
      "[Server] Shutdown completed.",
    );
  }
}

// ==========================================
// Operating System Shutdown Signals
// ==========================================

for (const signal of [
  "SIGINT",
  "SIGTERM",
] as const) {
  process.once(signal, () => {
    void shutdown();
  });
}
