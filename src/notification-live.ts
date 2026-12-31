import { randomUUID } from "node:crypto";

import type {
  Server as HttpServer,
} from "node:http";

import {
  Server,
} from "socket.io";

// ======================================================
// SOCKET SERVER
// ======================================================

let io: Server | undefined;

// ======================================================
// TEMPORARY CONNECTION TICKETS
// ======================================================

const tickets = new Map<
  string,
  {
    user: string;
    until: number;
  }
>();

// ======================================================
// CREATE SINGLE-USE SOCKET TICKET
// ======================================================

export function issueTicket(
  user: string,
) {
  const ticket = randomUUID();

  tickets.set(ticket, {
    user,

    until: Date.now() + 30000,
  });

  setTimeout(() => {
    tickets.delete(ticket);
  }, 30000).unref();

  return ticket;
}

// ======================================================
// ATTACH SOCKET.IO
// ======================================================

export function attachNotifications(
  server: HttpServer,
  origin: string,
) {
  const hub = new Server(server, {
    cors: {
      origin,
    },

    allowRequest: (req, done) => {
      done(
        null,
        req.headers.origin === origin,
      );
    },
  });

  io = hub;

  // ====================================================
  // SOCKET AUTHENTICATION
  // ====================================================

  hub.use((socket, next) => {
    const key =
      socket.handshake.auth?.ticket;

    const entry = tickets.get(key);

    // Each ticket can only be used once.

    tickets.delete(key);

    if (
      !entry ||
      entry.until <= Date.now()
    ) {
      return next(
        new Error("Invalid ticket"),
      );
    }

    socket.data.user = entry.user;

    next();
  });

  // ====================================================
  // STUDENT CONNECTION
  // ====================================================

  hub.on("connection", (socket) => {
    const studentRoom =
      "student:" + socket.data.user;

    void socket.join(studentRoom);

    // Refresh notification count
    // after connecting.

    socket.emit(
      "notifications:refresh",
    );
  });

  return hub;
}

// ======================================================
// REAL-TIME NOTIFICATION REFRESH
// ======================================================

export function refreshNotifications(
  user?: string,
) {
  // Refresh a specific student's devices.

  if (user) {
    io?.to(
      "student:" + user,
    ).emit(
      "notifications:refresh",
    );

    return;
  }

  // Ask connected students to refresh
  // their authorized notification lists.

  io?.emit(
    "notifications:refresh",
  );
}