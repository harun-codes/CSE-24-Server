import { device } from "./device.js";
import { removeMaterial } from "./removeMaterial.js";
import { materialStatus } from "./materialStatus.js";
import { renameMaterial } from "./renameMaterial.js";
import { preview } from "./preview.js";

import { library } from "./library.js";
import { askPdf } from "./askPdf.js";
import { academicRoutes } from "./academic-routes.js";
import { studentRoutes } from "./students.js";
import { noticeRoutes } from "./notices.js";
import { noticeBoard } from "./notice-board.js";


import { betterAuth } from "better-auth";
import { uploads } from "./upload.js";

import { includeRefs } from "./dedup.js";

import { mongodbAdapter } from "@better-auth/mongo-adapter";

import { toNodeHandler } from "better-auth/node";

import { jwt } from "better-auth/plugins";

import { Router, json, type RequestHandler } from "express";

import { ObjectId, type MongoClient } from "mongodb";

import sharp from "sharp";

import {
  academicDocuments,
} from "./academic-documents.js";
import {
  questionBank,
} from "./question-bank.js";
import {
  adminHub,
} from "./admin-hub.js";


// ==========================================
// Profile Image Processing
// ==========================================

async function thumbnail(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^data:image\/(jpeg|png|webp);base64,/.test(value)
  ) {
    throw Error();
  }

  const bytes = Buffer.from(value.slice(value.indexOf(",") + 1), "base64");

  if (!bytes.length || bytes.length > 3 * 1024 * 1024) {
    throw Error();
  }

  const image = sharp(bytes, {
    limitInputPixels: 25000000,
  });

  const meta = await image.metadata();

  if (!["jpeg", "png", "webp"].includes(meta.format) || (meta.pages ?? 1) > 1) {
    throw Error();
  }

  const output = await image
    .rotate()
    .resize(256, 256)
    .webp({
      quality: 82,
    })
    .toBuffer();

  return "data:image/webp;base64," + output.toString("base64");
}

// ==========================================
// Authentication Handler
// ==========================================

export function authHandler(client: MongoClient) {
  const db = client.db("studymate");

  const users = db.collection("users");

  const secret = process.env.BETTER_AUTH_SECRET;

  const id = process.env.GOOGLE_CLIENT_ID?.trim();

  const key = process.env.GOOGLE_CLIENT_SECRET?.trim();

  const google =
    id && key
      ? {
          clientId: id,
          clientSecret: key,
        }
      : null;

  if (!secret || secret.length < 32) {
    throw Error("Check BETTER_AUTH_SECRET");
  }

  if (!!id !== !!key) {
    console.warn("Google sign-in disabled: incomplete configuration.");
  }

  const baseURL = process.env.BETTER_AUTH_URL || "http://localhost:5000";


  // ==========================================
// REGISTRATION AND MAINTENANCE FLAGS
// ==========================================

const siteFlags = async () => {
  return db
    .collection<{
      _id: string;
      registration?: boolean;
      maintenance?: boolean;
    }>("siteConfig")
    .findOne(
      {
        _id: "main",
      },
      {
        projection: {
          registration: 1,
          maintenance: 1,
        },
      },
    );
};
  // ==========================================
  // Better Auth Configuration
  // ==========================================

  const auth = betterAuth({
    appName: "StudyMate",
    databaseHooks: {
  user: {
    create: {
      before: async () => {
        const flags =
          await siteFlags();

        if (
          flags?.registration === false
        ) {
          return false;
        }

        return;
      },
    },
  },
},

    baseURL,

    secret,

    trustedOrigins: [process.env.CLIENT_ORIGIN || "http://localhost:3000"],

    database: mongodbAdapter(db, {
      client,
      usePlural: true,
    }),

    emailAndPassword: {
      enabled: true,

      minPasswordLength: 8,

      maxPasswordLength: 128,

      requireEmailVerification: false,

      autoSignIn: true,
    },

    account: {
      accountLinking: {
        enabled: false,
      },
    },

    socialProviders: google ? { google } : {},

    user: {
      additionalFields: {
        role: {
          type: "string",
          defaultValue: "student",
          input: false,
        },

        status: {
          type: "string",
          defaultValue: "pending",
          input: false,
        },

        studentId: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },

    plugins: [
      jwt({
        schema: {
          jwks: {
            modelName: "jwtKey",
          },
        },

        jwt: {
          issuer: baseURL,

          audience: "studymate-api",

          expirationTime: "10m",

          definePayload: ({ session }) => ({
            sid: session.id,
          }),
        },
      }),
    ],
  });

  // ==========================================
  // Authentication Middleware
  // ==========================================

  const allow =
    (mode: "signedIn" | "member" | "admin" = "member"): RequestHandler =>
    async (req, res, next) => {
      res.set("Cache-Control", "no-store");

      const token = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];

      const reject = () => {
        res.status(401).json({
          error: "Unauthorized",
        });
      };

      if (!token) {
        return reject();
      }

      const { payload } = await auth.api.verifyJWT({
        body: {
          token,
        },
      });

      const uid = payload?.sub;

      const sid = payload?.sid;

      if (
        typeof uid !== "string" ||
        typeof sid !== "string" ||
        !ObjectId.isValid(uid) ||
        !ObjectId.isValid(sid)
      ) {
        return reject();
      }

      const userId = new ObjectId(uid);

      const session = await db.collection("sessions").findOne(
        {
          _id: new ObjectId(sid),

          userId,

          expiresAt: {
            $gt: new Date(),
          },
        },
        {
          projection: {
            _id: 1,
          },
        },
      );

      if (!session) {
        return reject();
      }

      const user = await users.findOne(
        {
          _id: userId,
        },
        {
          projection: {
            name: 1,
            email: 1,
            role: 1,
            status: 1,
            emailVerified: 1,
            studentId: 1,
            reason: 1,
          },
        },
      );

      if (!user) {
        return reject();
      }

      if (
        (mode !== "signedIn" && user.status !== "approved") ||
        !["student", "admin"].includes(user.role) ||
        (mode === "admin" && user.role !== "admin")
      ) {
        res.status(403).json({
          error: "Forbidden",
        });

        return;
      }

      // ==========================================
// MAINTENANCE MODE
// ==========================================

if (user.role === "student") {
  try {
    const flags =
      await siteFlags();

    const path = req.originalUrl
      .split("?")[0]
      .toLowerCase();

    const accountRoute =
      path === "/api/account/status" ||
      path === "/api/me" ||
      path === "/api/profile";

    if (
      flags?.maintenance &&
      !accountRoute
    ) {
      res
        .set("Retry-After", "60")
        .status(503)
        .json({
          error:
            "StudyMate is under maintenance. Please try again later.",
        });

      return;
    }
  } catch (error) {
    return next(error);
  }
}

res.locals.sid = sid;

res.locals.user = user;

next();
    };

  // ==========================================
  // Router
  // ==========================================

  const router = Router();

  // ==========================================
// BATCH 19 — ADMIN HUB
// ==========================================

const hub = adminHub(
  db,
  allow("admin"),
  thumbnail,
);

router.use(hub.router);

  router.get("/api/auth/providers", (_, res) => {
    res.set("Cache-Control", "no-store");

    res.json({
      google: Boolean(google),
    });
  });

  // ==========================================
  // Authentication Routes
  // ==========================================

  router.all(
    [
      "/api/auth/ok",

      "/api/auth/get-session",

      "/api/auth/token",

      "/api/auth/jwks",

      "/api/auth/sign-up/email",

      "/api/auth/sign-in/email",

      ...(google
        ? ["/api/auth/sign-in/social", "/api/auth/callback/google"]
        : []),

      "/api/auth/sign-out",

      "/api/auth/change-password",

      "/api/auth/error",
    ],

    toNodeHandler(auth),
  );

  // ==========================================
  // Member Information
  // ==========================================

  router.use(
    "/api/device",
    allow(),
    device(db)
  );

  router.get("/api/me", allow(), (_, res) => {
    res.json(res.locals.user);
  });

  // ==========================================
  // Admin Permission Check
  // ==========================================

  router.get("/api/admin/check", allow("admin"), (_, res) => {
    res.json({
      ok: true,
      role: "admin",
    });
  });

  // ==========================================
  // Get Profile
  // ==========================================

  router.get(
    "/api/profile",
    allow(),

    async (_, res) => {
      const userId = res.locals.user._id;

      const [user, providers] = await Promise.all([
        users.findOne(
          {
            _id: userId,
          },
          {
            projection: {
              avatar: 1,
              name: 1,
            },
          },
        ),

        db.collection("accounts").distinct("providerId", { userId }),
      ]);

      if (!user) {
        return void res.sendStatus(404);
      }

      res.json({
        name: user.name,

        avatar: user.avatar ?? null,

        password: providers.includes("credential"),

        google: providers.includes("google"),
      });
    },
  );

  // ==========================================
  // Update Profile
  // ==========================================

  router.patch(
    "/api/profile",

    allow(),

    json({
      limit: "4200kb",
    }),

    async (req, res) => {
      const name =
        typeof req.body?.name === "string" ? req.body.name.trim() : "";

      if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
        return void res.sendStatus(400);
      }

      const fields: {
        name: string;
        updatedAt: Date;
        avatar?: string | null;
      } = {
        name,

        updatedAt: new Date(),
      };

      // Profile photo update or removal

      if (req.body.avatar !== undefined) {
        try {
          fields.avatar =
            req.body.avatar === null ? null : await thumbnail(req.body.avatar);
        } catch {
          return void res.sendStatus(400);
        }
      }

      const updated = await users.findOneAndUpdate(
        {
          _id: res.locals.user._id,

          status: "approved",
        },

        {
          $set: fields,
        },

        {
          returnDocument: "after",

          projection: {
            name: 1,
            avatar: 1,
          },
        },
      );

      if (!updated) {
        return void res.sendStatus(403);
      }

      res.json({
        name: updated.name,

        avatar: updated.avatar ?? null,
      });
    },
  );

  // ==========================================
  // Student Management Routes
  // ==========================================

  router.use(studentRoutes(db, allow("signedIn"), allow("admin")));

  router.post("/api/study/ask", allow(), json({limit:"1100kb"}), askPdf(db));
  router.use(library(client, allow(), allow("admin")));

  router.use(
  "/api/academic-documents",

  allow(),

  academicDocuments(db),
);

// ======================================================
// BATCH 15
// PREVIOUS QUESTION BANK
// ======================================================

router.use(
  "/api/question-bank",

  allow(),

  questionBank(db),
);

  router.use("/api/admin/academics", allow("admin"), academicRoutes(client));
// ==========================================
// ADMIN NOTICE MANAGEMENT
// ==========================================

router.use(
  "/api/admin/notices",

  allow("admin"),

  noticeRoutes(db)
);

// ==========================================
// ADMIN NOTICE PUBLISHING
// ==========================================

router.use(
  "/api/admin/notice-board",

  allow("admin"),

  noticeBoard(db, true)
);

// ==========================================
// STUDENT NOTICE BOARD
// ==========================================

router.use(
  "/api/study/notices",

  allow(),

  noticeBoard(db, false)
);

  router.get(
    "/api/admin/materials/preview/:id",
    allow("admin"),
    preview(db)
  );

  router.patch(
    "/api/admin/materials/:id/title",

    allow("admin"),

    json({
      limit: "8kb",
    }),

    renameMaterial(db)
  );

  router.patch(
    "/api/admin/materials/:id/status",

    allow("admin"),

    json({
      limit: "8kb",
    }),

    materialStatus(db)
  );

  router.patch(
    "/api/admin/materials/:id/remove",

    allow("admin"),

    json({
      limit: "8kb",
    }),

    removeMaterial(db)
  );

  router.use("/api/admin/materials/upload", allow("admin"), uploads(db));

  router.get("/api/admin/materials", allow("admin"), async (_, res) => {
    const rows = await db
      .collection("academicSemesters")
      .aggregate([
        {
          $match: {
            batch: "CSE 24",
            status: {
              $in: ["active", "draft"],
            },
          },
        },

        {
          $sort: {
            status: 1,
            level: -1,
            semester: -1,
          },
        },

        {
          $lookup: {
            from: "academicCourses",

            localField: "_id",

            foreignField: "semesterId",

            as: "courses",

            pipeline: [
              {
                $match: {
                  status: {
                    $in: ["published", "draft"],
                  },
                },
              },

              {
                $sort: {
                  code: 1,
                },
              },

              {
                $lookup: {
                  from: "studyMaterials",

                  localField: "_id",

                  foreignField: "courseId",

                  as: "items",

                  pipeline: [
                    {
                      $match: {
                        deletedAt: null,
                      },
                    },

                    {
                      $sort: {
                        createdAt: -1,
                      },
                    },

                    {
                      $project: {
                        title: 1,
                        folderId: 1,
                        status: 1,
                        bytes: "$source.bytes",
                      },
                    },
                  ],
                },
              },

              {
                $project: {
                  code: 1,
                  name: 1,
                  items: 1,

                  folders: {
                    $filter: {
                      input: {
                        $ifNull: ["$folders", []],
                      },

                      as: "f",

                      cond: {
                        $eq: ["$$f.archived", false],
                      },
                    },
                  },
                },
              },
            ],
          },
        },

        {
          $project: {
            level: 1,
            semester: 1,
            status: 1,
            courses: 1,
          },
        },
      ])
      .toArray();

    const materialsWithReferences = await includeRefs(db, rows);

    res.set("Cache-Control", "no-store").json(materialsWithReferences);
  });

  return router;
}
