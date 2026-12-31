import {
  Router,
  raw,
  type RequestHandler,
} from "express";

import {
  Binary,
  MongoServerError,
  ObjectId,
  type Db,
} from "mongodb";

// ======================================================
// STUDYMATE
// BATCH 14 — PHASE 1
// ROUTINE AND ACADEMIC CALENDAR
// ======================================================

// ======================================================
// DOCUMENT TYPES
// ======================================================

type Kind =
  | "routine"
  | "calendar";

type Doc = {
  _id: Kind;

  version: string;

  name: string;

  mime: string;

  size: number;

  updatedAt: Date;

  updatedBy: ObjectId;

  data: Binary;
};

// ======================================================
// FILE TYPE DETECTION
// ======================================================

export function detect(
  buffer: Buffer,
) {
  const hex = buffer
    .subarray(0, 12)
    .toString("hex");

  // ====================================================
  // PDF DOCUMENT
  // ====================================================

  if (
    hex.startsWith("255044462d") &&

    buffer
      .subarray(-1024)
      .includes("%%EOF")
  ) {
    return [
      "pdf",
      "application/pdf",
    ] as const;
  }

  // ====================================================
  // JPEG / JPG IMAGE
  // ====================================================

  if (
    hex.startsWith("ffd8ff") &&

    buffer.length > 4 &&

    buffer.readUInt16BE(
      buffer.length - 2,
    ) === 0xffd9
  ) {
    return [
      "jpg",
      "image/jpeg",
    ] as const;
  }

  // ====================================================
  // PNG IMAGE
  // ====================================================

  if (
    hex === "89504e470d0a1a0a0000000d" &&

    buffer.length >= 45 &&

    buffer.toString(
      "ascii",
      12,
      16,
    ) === "IHDR" &&

    buffer
      .subarray(-8)
      .toString("hex") ===
      "49454e44ae426082"
  ) {
    return [
      "png",
      "image/png",
    ] as const;
  }

  // ====================================================
  // WEBP IMAGE
  // ====================================================

  if (
    buffer.length >= 20 &&

    hex.startsWith("52494646") &&

    hex.endsWith("57454250") &&

    buffer.readUInt32LE(4) + 8 ===
      buffer.length &&

    [
      "VP8 ",
      "VP8L",
      "VP8X",
    ].includes(
      buffer.toString(
        "ascii",
        12,
        16,
      ),
    )
  ) {
    return [
      "webp",
      "image/webp",
    ] as const;
  }

  // ====================================================
  // UNSUPPORTED FILE
  // ====================================================

  return null;
}

// ======================================================
// MAIN ACADEMIC DOCUMENT ROUTER
// ======================================================

export function academicDocuments(
  db: Db,
) {
  const r = Router();

  const docs =
    db.collection<Doc>(
      "academicDocuments",
    );

  // ====================================================
  // DOCUMENT VERSION CONFLICT
  // ====================================================

  const conflict = {
    error:
      "Document changed. Refresh and try again.",
  };

  // ====================================================
  // AUTHENTICATION AND AUTHORIZATION
  // ====================================================

  r.use((req, res, next) => {
    res.set(
      "Cache-Control",
      "private, no-store",
    );

    const user =
      res.locals.user;

    const read =
      req.method === "GET" ||
      req.method === "HEAD";

    if (
      user?.status !== "approved" ||

      !(user._id instanceof ObjectId) ||

      !(
        user.role === "admin" ||

        (
          read &&
          user.role === "student"
        )
      )
    ) {
      res.status(403).json({
        error: "Access denied.",
      });

      return;
    }

    next();
  });

  // ====================================================
  // DOCUMENT TYPE VALIDATION
  // ====================================================

  r.param(
    "kind",
    (_req, res, next, kind) => {
      if (
        kind !== "routine" &&
        kind !== "calendar"
      ) {
        res.status(404).json({
          error:
            "Invalid document type.",
        });

        return;
      }

      res.locals.kind = kind;

      next();
    },
  );

  // ====================================================
  // GET ROUTINE AND ACADEMIC CALENDAR
  // ====================================================

  r.get(
    "/",
    async (_req, res, next) => {
      try {
        const rows = await docs
          .find(
            {
              _id: {
                $in: [
                  "routine",
                  "calendar",
                ],
              },
            },

            {
              projection: {
                name: 1,

                mime: 1,

                size: 1,

                version: 1,

                updatedAt: 1,
              },
            },
          )
          .toArray();

        res.json({
          rows,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // VERSION VALIDATION
  // ====================================================

  const checkVersion: RequestHandler = (
    req,
    res,
    next,
  ) => {
    const version =
      req.query.version;

    if (
      typeof version !== "string" ||

      !(
        /^[a-f0-9]{24}$/.test(
          version,
        ) ||

        (
          req.method === "POST" &&
          version === "new"
        )
      )
    ) {
      res.status(400).json({
        error:
          "Invalid document version.",
      });

      return;
    }

    res.locals.version =
      version;

    next();
  };

  // ====================================================
  // GET ORIGINAL FILE
  // USED FOR PREVIEW AND DOWNLOAD
  // ====================================================

  r.get(
    "/:kind/file",

    checkVersion,

    async (_req, res, next) => {
      try {
        const row =
          await docs.findOne({
            _id:
              res.locals.kind,

            version:
              res.locals.version,
          });

        // ==============================================
        // FILE NOT AVAILABLE
        // ==============================================

        if (!row) {
          res.status(404).json({
            error:
              "File unavailable. Refresh the list.",
          });

          return;
        }

        // ==============================================
        // FILE RESPONSE HEADERS
        // ==============================================

        res
          .set({
            "Content-Type":
              row.mime,

            "Content-Disposition":
              'attachment; filename="' +
              row.name +
              '"',

            "X-Content-Type-Options":
              "nosniff",
          })

          .send(
            Buffer.from(
              row.data.value(),
            ),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // RAW FILE PARSER
  // MAXIMUM FILE SIZE — 10 MB
  // ====================================================

  const parse = raw({
    type:
      "application/octet-stream",

    limit: "10mb",

    inflate: false,
  });

  // ====================================================
  // UPLOAD VALIDATION
  // ====================================================

  const upload: RequestHandler = (
    req,
    res,
    next,
  ) => {
    // ==================================================
    // CONTENT TYPE CHECK
    // ==================================================

    if (
      !req.is(
        "application/octet-stream",
      )
    ) {
      res.status(415).json({
        error:
          "Send raw file bytes.",
      });

      return;
    }

    // ==================================================
    // PARSE ORIGINAL FILE
    // ==================================================

    parse(
      req,

      res,

      (error) => {
        if (!error) {
          return next();
        }

        // ==============================================
        // FILE TOO LARGE
        // ==============================================

        if (error.status === 413) {
          res.status(413).json({
            error:
              "Maximum file size is 10 MB.",
          });

          return;
        }

        // ==============================================
        // INVALID UPLOAD
        // ==============================================

        res.status(400).json({
          error:
            "Invalid upload.",
        });
      },
    );
  };

  // ====================================================
  // UPLOAD OR REPLACE DOCUMENT
  // ADMIN ONLY
  // ====================================================

  r.post(
    "/:kind",

    checkVersion,

    upload,

    async (req, res, next) => {
      try {
        const bytes =
          req.body;

        // ==============================================
        // DETECT FILE FORMAT
        // ==============================================

        const type =
          Buffer.isBuffer(bytes)
            ? detect(bytes)
            : null;

        if (!type) {
          res.status(415).json({
            error:
              "Use a PDF, JPG, PNG or WEBP file.",
          });

          return;
        }

        // ==============================================
        // DOCUMENT INFORMATION
        // ==============================================

        const kind: Kind =
          res.locals.kind;

        const version: string =
          res.locals.version;

        // ==============================================
        // GENERATE DOCUMENT METADATA
        // ==============================================

        const meta = {
          _id: kind,

          version:
            new ObjectId().toHexString(),

          name:
            (
              kind === "routine"
                ? "class-routine."
                : "academic-calendar."
            ) + type[0],

          mime: type[1],

          size: bytes.length,

          updatedAt: new Date(),
        };

        // ==============================================
        // MONGODB BINARY DOCUMENT
        // ==============================================

        const doc: Doc = {
          ...meta,

          updatedBy:
            res.locals.user._id,

          data:
            new Binary(bytes),
        };

        // ==============================================
        // FIRST UPLOAD
        // ==============================================

        if (version === "new") {
          await docs.insertOne(
            doc,
          );
        } else {
          // ============================================
          // REPLACE EXISTING DOCUMENT
          // ============================================

          const result =
            await docs.replaceOne(
              {
                _id: kind,

                version,
              },

              doc,
            );

          // ============================================
          // PREVENT STALE DOCUMENT REPLACEMENT
          // ============================================

          if (!result.matchedCount) {
            res.status(409).json(
              conflict,
            );

            return;
          }
        }

        // ==============================================
        // SUCCESS RESPONSE
        // ==============================================

        res
          .status(
            version === "new"
              ? 201
              : 200,
          )

          .json({
            row: meta,
          });
      } catch (error) {
        // ==============================================
        // DUPLICATE DOCUMENT PROTECTION
        // ==============================================

        if (
          error instanceof MongoServerError &&

          error.code === 11000
        ) {
          res.status(409).json(
            conflict,
          );

          return;
        }

        next(error);
      }
    },
  );

  // ====================================================
  // DELETE DOCUMENT
  // ADMIN ONLY
  // ====================================================

  r.delete(
    "/:kind",

    checkVersion,

    async (_req, res, next) => {
      try {
        const result =
          await docs.deleteOne({
            _id:
              res.locals.kind,

            version:
              res.locals.version,
          });

        // ==============================================
        // DOCUMENT VERSION CONFLICT
        // ==============================================

        if (!result.deletedCount) {
          res.status(409).json(
            conflict,
          );

          return;
        }

        // ==============================================
        // SUCCESS RESPONSE
        // ==============================================

        res.json({
          ok: true,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // RETURN ROUTER
  // ====================================================

  return r;
}