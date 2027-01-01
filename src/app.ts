import express, {
  type RequestHandler,
  type ErrorRequestHandler,
} from "express";

import cors from "cors";
import { jobs } from "./jobs.js";
import type { Db } from "mongodb";

export function createApp(
  ping?: () => Promise<void>,
  handler?: RequestHandler, db?: Db
) {
  const app = express();

  app.disable("x-powered-by");

  // ========================================
  // BATCH 20.3 — API RESPONSE POLICY
  // ========================================

  const origin =
    process.env.CLIENT_ORIGIN ||
    "http://localhost:3000";

  app.use(
    "/api",

    (req, res, next) => {
      // Prevent MIME sniffing

      res.set(
        "X-Content-Type-Options",

        "nosniff",
      );

      // Referrer protection

      res.set(
        "Referrer-Policy",

        "no-referrer",
      );

      // Avoid caching API responses

      res.set(
        "Cache-Control",

        "private, no-store",
      );

      // Verify browser write requests

      const incoming =
        req.get("Origin");

      if (
        incoming &&

        incoming !== origin &&

        ![
          "GET",
          "HEAD",
          "OPTIONS",
        ].includes(req.method)
      ) {
        res.status(403).json({
          error:
            "Origin not allowed",
        });

        return;
      }

      next();
    },
  );

  app.use(
    cors({
      origin:
        process.env.CLIENT_ORIGIN ||
        "http://localhost:3000",

      credentials: true,
    })
  );

  if (db) app.post("/api/internal/study", jobs(db));
  if (handler) {
    app.use(handler);
  }

  app.use(
    express.json({
      limit: "128kb",
    })
  );

  app.get("/api/health", (_, res) => {
    res.json({
      service: "studymate",
      status: "ok",
    });
  });

  app.get("/api/ready", async (_, res) => {
    res.set("Cache-Control", "no-store");

    if (!ping) {
      res.status(503).json({
        database: "unconfigured",
      });

      return;
    }

    try {
      await ping();

      res.json({
        database: "connected",
      });
    } catch {
      res.status(503).json({
        database: "unavailable",
      });
    }
  });

  app.get("/api/courses", async (_, res) => {
    res.set("Cache-Control", "no-store");

    if (!db) {
      res.json({ courses: [] });
      return;
    }

    const [term] = await db
      .collection("academicSemesters")
      .aggregate([
        {
          $match: {
            batch: "CSE 24",
            status: "active",
          },
        },

        {
          $sort: {
            level: -1,
            semester: -1,
            _id: -1,
          },
        },

        {
          $limit: 1,
        },

        {
          $lookup: {
            from: "academicCourses",

            localField: "_id",

            foreignField: "semesterId",

            pipeline: [
              {
                $match: {
                  status: "published",
                  deletedAt: null,
                },
              },

              {
                $sort: {
                  code: 1,
                },
              },

              {
                $project: {
                  _id: 0,
                  name: 1,
                  code: 1,
                  type: 1,
                  credits: 1,
                  weeklyHours: 1,
                },
              },
            ],

            as: "courses",
          },
        },

        {
          $project: {
            _id: 0,
            courses: 1,
          },
        },
      ])
      .toArray();

    res.json(term ?? { courses: [] });
  });

  app.use((_, res) => {
    res.status(404).json({
      error: "Route not found",
    });
  });

  const errorHandler: ErrorRequestHandler = (
    err,
    _,
    res,
    next
  ) => {
    if (res.headersSent) {
      return next(err);
    }

    const status =
      err.status >= 400 && err.status < 500
        ? err.status
        : 500;

    res.status(status).json({
      error:
        status === 500
          ? "Internal server error"
          : "Invalid request",
    });
  };

  app.use(errorHandler);

  return app;
}