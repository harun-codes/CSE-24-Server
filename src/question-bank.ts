import {
  Router,
  json,
  raw,
  type ErrorRequestHandler,
} from "express";

import {
  MongoServerError,
  ObjectId,
  type Db,
} from "mongodb";

import {
  createHash,
} from "node:crypto";

import {
  detect,
} from "./academic-documents.js";

import {
  DriveError,
  questionDrive,
} from "./question-drive.js";

// ======================================================
// STUDYMATE
// BATCH 15 — QUESTION BANK
// ======================================================

// ======================================================
// TYPES
// ======================================================

type Paper = {
  id: string;

  name: string;

  mime: string;

  size: number;

  driveId: string;

  hash: string;

  createdAt: Date;

  deleted: boolean;
};

type Folder = {
  code: string;

  name: string;

  level: string;

  semester: string;

  driveId: string;

  files: Paper[];

  deleted: boolean;

  version: number;
};

// ======================================================
// VALIDATION HELPERS
// ======================================================

const valid = (
  value: unknown,
): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{24}$/i.test(value);

const clean = (
  value: unknown,
) =>
  typeof value === "string"
    ? value.trim()
    : "";

const safe = (
  value: string,
) =>
  value.length <= 140 &&

  !/[\x00-\x1f\x7f\\/<>:"|?*\u202a-\u202e\u2066-\u2069]/.test(
    value,
  );

// ======================================================
// SAFE QUESTION FILE NAME
// ======================================================

function filename(
  value: unknown,

  ext: string,
) {
  const base = clean(value)

    .replace(
      /\.(pdf|png|jpe?g|webp)$/i,
      "",
    )

    .trim();

  return (
    safe(base) &&
    base &&
    !/^\.+$/.test(base)
  )
    ? base + "." + ext
    : "";
}

// ======================================================
// PUBLIC FILE INFORMATION
// ======================================================

function publicFile(
  file: Paper,
) {
  return {
    id: file.id,

    name: file.name,

    mime: file.mime,

    size: file.size,

    createdAt:
      file.createdAt,
  };
}

// ======================================================
// MAIN ROUTER
// ======================================================

export function questionBank(
  db: Db,
) {
  const r = Router();

  const folders =
    db.collection<Folder>(
      "questionFolders",
    );

  const conflict = {
    error:
      "Folder or file changed. Refresh and try again.",
  };

  let ready:
    | Promise<string>
    | undefined;

  // ====================================================
  // AUTHORIZATION AND DATABASE INDEX
  // ====================================================

  r.use(
    async (req, res, next) => {
      res.set(
        "Cache-Control",
        "private, no-store",
      );

      const user =
        res.locals.user;

      const read =
        req.method === "GET" ||
        req.method === "HEAD";

      // =================================================
      // APPROVED STUDENT OR ADMIN
      // =================================================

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

      // =================================================
      // PREVENT DUPLICATE ACTIVE COURSE FOLDERS
      // =================================================

      try {
        ready ??=
          folders.createIndex(
            {
              code: 1,
            },

            {
              unique: true,

              partialFilterExpression: {
                deleted: false,
              },
            },
          );

        await ready;

        next();
      } catch (error) {
        ready = undefined;

        next(error);
      }
    },
  );

  // ====================================================
  // JSON BODY PARSER
  // ====================================================

  r.use(
    json({
      limit: "8kb",
    }),
  );

  // ====================================================
  // COURSE FOLDER ID VALIDATION
  // ====================================================

  r.param(
    "id",

    (_req, res, next, id) => {
      if (!valid(id)) {
        res.status(400).json({
          error: "Invalid folder ID.",
        });

        return;
      }

      res.locals.key = {
        _id: new ObjectId(id),

        deleted: false,
      };

      next();
    },
  );

  // ====================================================
  // GET ALL COURSE FOLDERS
  // ADMIN AND APPROVED STUDENTS
  // ====================================================

  r.get(
    "/",

    async (_req, res, next) => {
      try {
        const rows = await folders
          .aggregate([
            // ==========================================
            // ACTIVE FOLDERS
            // ==========================================

            {
              $match: {
                deleted: false,
              },
            },

            // ==========================================
            // SORT BY COURSE CODE
            // ==========================================

            {
              $sort: {
                code: 1,
              },
            },

            // ==========================================
            // RETURN PUBLIC FOLDER INFORMATION
            // ==========================================

            {
              $project: {
                code: 1,

                name: 1,

                level: 1,

                semester: 1,

                version: 1,

                count: {
                  $size: {
                    $filter: {
                      input: "$files",

                      as: "f",

                      cond: {
                        $eq: [
                          "$$f.deleted",
                          false,
                        ],
                      },
                    },
                  },
                },
              },
            },
          ])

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
  // GET QUESTIONS INSIDE A FOLDER
  // ====================================================

  r.get(
    "/:id/files",

    async (_req, res, next) => {
      try {
        const folder =
          await folders.findOne(
            res.locals.key,
          );

        if (!folder) {
          res.status(404).json({
            error:
              "Folder unavailable.",
          });

          return;
        }

        res.json({
          code: folder.code,

          version: folder.version,

          rows: folder.files

            .filter(
              (file) => !file.deleted,
            )

            .reverse()

            .map(publicFile),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // CREATE OR UPDATE COURSE FOLDER
  // ADMIN ONLY
  // ====================================================

  r.post(
    "/",

    async (req, res, next) => {
      try {
        const body =
          req.body ?? {};

        // ==============================================
        // COURSE INFORMATION
        // ==============================================

        const code = clean(body.code)
          .toUpperCase()
          .replace(/\s+/g, " ");

        const name =
          clean(body.name);

        const level =
          clean(body.level);

        const semester =
          clean(body.semester);

        // ==============================================
        // VALIDATE COURSE CODE
        // ==============================================

        if (
          !/^[A-Z0-9][A-Z0-9 ._-]{0,39}$/.test(
            code,
          ) ||

          ![
            name,
            level,
            semester,
          ].every(safe)
        ) {
          res.status(400).json({
            error:
              "Check course details.",
          });

          return;
        }

        const info = {
          code,

          name,

          level,

          semester,
        };

        // ==============================================
        // UPDATE EXISTING FOLDER
        // ==============================================

        if (body.id !== undefined) {
          if (
            !valid(body.id) ||

            !Number.isSafeInteger(
              body.version,
            )
          ) {
            res.status(400).json({
              error:
                "Invalid folder or version.",
            });

            return;
          }

          const result =
            await folders.updateOne(
              {
                _id:
                  new ObjectId(body.id),

                deleted: false,

                version:
                  body.version,
              },

              {
                $set: info,

                $inc: {
                  version: 1,
                },
              },
            );

          if (!result.matchedCount) {
            res.status(409).json(
              conflict,
            );

            return;
          }

          res.json({
            ok: true,
          });

          return;
        }

        // ==============================================
        // CHECK DUPLICATE COURSE
        // ==============================================

        const existing =
          await folders.findOne(
            {
              code,

              deleted: false,
            },

            {
              projection: {
                _id: 1,
              },
            },
          );

        if (existing) {
          res.status(409).json({
            error:
              "Course folder already exists.",
          });

          return;
        }

        // ==============================================
        // CREATE GOOGLE DRIVE FOLDER
        // ==============================================

        const drive =
          await questionDrive();

        const driveId =
          await drive.createFolder(
            code,
          );

        // ==============================================
        // SAVE FOLDER IN MONGODB
        // ==============================================

        try {
          const result =
            await folders.insertOne({
              ...info,

              driveId,

              version: 1,

              deleted: false,

              files: [],
            });

          res.status(201).json({
            id: result.insertedId,
          });
        } catch (error) {
          // ============================================
          // CLEAN DUPLICATE DRIVE FOLDER
          // ============================================

          if (
            error instanceof MongoServerError &&

            error.code === 11000
          ) {
            await drive
              .trash(driveId)
              .catch(() => {
                console.warn(
                  "Check duplicate Drive folder.",
                );
              });
          }

          throw error;
        }
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // UPLOAD QUESTION FILE
  // ADMIN ONLY
  // ====================================================

  r.post(
    "/:id/files",

    raw({
      type:
        "application/octet-stream",

      limit: "10mb",

      inflate: false,
    }),

    async (req, res, next) => {
      try {
        const bytes =
          req.body;

        // ==============================================
        // FILE FORMAT VALIDATION
        // ==============================================

        const type =
          Buffer.isBuffer(bytes)
            ? detect(bytes)
            : null;

        if (!type) {
          res.status(415).json({
            error:
              "Use PDF, JPG, PNG or WEBP.",
          });

          return;
        }

        // ==============================================
        // VALIDATE FILE NAME
        // ==============================================

        const name = filename(
          req.query.name,

          type[0],
        );

        if (!name) {
          res.status(400).json({
            error:
              "Invalid file name.",
          });

          return;
        }

        // ==============================================
        // FIND COURSE FOLDER
        // ==============================================

        const key =
          res.locals.key;

        const folder =
          await folders.findOne(key);

        if (!folder) {
          res.status(404).json({
            error:
              "Folder unavailable.",
          });

          return;
        }

        // ==============================================
        // FILE CHECKSUM
        // ==============================================

        const hash =
          createHash("sha256")

            .update(bytes)

            .digest("hex");

        // ==============================================
        // PREVENT DUPLICATE QUESTION
        // ==============================================

        const duplicate =
          folder.files.some(
            (file) =>
              !file.deleted &&
              file.hash === hash,
          );

        if (duplicate) {
          res.status(409).json({
            error:
              "This question is already uploaded.",
          });

          return;
        }

        // ==============================================
        // UPLOAD TO GOOGLE DRIVE
        // ==============================================

        const drive =
          await questionDrive();

        const driveId =
          await drive.upload(
            folder.driveId,

            name,

            type[1],

            bytes,
          );

        // ==============================================
        // CREATE FILE METADATA
        // ==============================================

        const item: Paper = {
          id:
            new ObjectId().toHexString(),

          name,

          mime: type[1],

          size:
            bytes.length,

          driveId,

          hash,

          createdAt:
            new Date(),

          deleted: false,
        };

        // ==============================================
        // ATOMIC DATABASE UPDATE
        // ==============================================

        const result =
          await folders.updateOne(
            {
              ...key,

              files: {
                $not: {
                  $elemMatch: {
                    hash,

                    deleted: false,
                  },
                },
              },
            },

            {
              $push: {
                files: item,
              },

              $inc: {
                version: 1,
              },
            },
          );

        // ==============================================
        // CLEAN UNUSED DRIVE FILE
        // ==============================================

        if (!result.matchedCount) {
          await drive
            .trash(driveId)
            .catch(() => {
              console.warn(
                "Check duplicate Drive upload.",
              );
            });

          res.status(409).json(
            conflict,
          );

          return;
        }

        // ==============================================
        // SUCCESS
        // ==============================================

        res.status(201).json({
          row: publicFile(item),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // VIEW AND DOWNLOAD ORIGINAL QUESTION
  // ADMIN AND APPROVED STUDENTS
  // ====================================================

  r.get(
    "/:id/files/:file",

    async (req, res, next) => {
      try {
        const folder =
          await folders.findOne(
            res.locals.key,
          );

        const item =
          folder?.files.find(
            (file) =>
              file.id ===
                req.params.file &&

              !file.deleted,
          );

        if (!folder || !item) {
          res.status(404).json({
            error:
              "Question unavailable.",
          });

          return;
        }

        // ==============================================
        // DOWNLOAD FROM PRIVATE GOOGLE DRIVE
        // ==============================================

        const drive =
          await questionDrive();

        const bytes =
          await drive.download(
            folder.driveId,

            item.driveId,

            item.mime,

            item.size,
          );

        // ==============================================
        // VERIFY ORIGINAL FILE
        // ==============================================

        const hash =
          createHash("sha256")

            .update(bytes)

            .digest("hex");

        if (hash !== item.hash) {
          throw new DriveError();
        }

        // ==============================================
        // RETURN ORIGINAL FILE
        // ==============================================

        res
          .set({
            "Content-Type":
              item.mime,

            "X-Content-Type-Options":
              "nosniff",

            "Content-Disposition":
              "attachment; filename*=UTF-8''" +
              encodeURIComponent(
                item.name,
              ).replace(
                /'/g,
                "%27",
              ),
          })

          .send(bytes);
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // RENAME QUESTION
  // ADMIN ONLY
  // ====================================================

  r.patch(
    "/:id/files/:file",

    async (req, res, next) => {
      try {
        const folder =
          await folders.findOne(
            res.locals.key,
          );

        const item =
          folder?.files.find(
            (file) =>
              file.id ===
                req.params.file &&

              !file.deleted,
          );

        if (!folder || !item) {
          res.status(404).json({
            error:
              "Question unavailable.",
          });

          return;
        }

        // ==============================================
        // KEEP ORIGINAL FILE EXTENSION
        // ==============================================

        const name = filename(
          req.body?.name,

          item.name
            .split(".")
            .pop()!,
        );

        if (!name) {
          res.status(400).json({
            error:
              "Invalid file name.",
          });

          return;
        }

        // ==============================================
        // UPDATE DISPLAY NAME
        // ==============================================

        const result =
          await folders.updateOne(
            {
              ...res.locals.key,

              version:
                folder.version,

              files: {
                $elemMatch: {
                  id: item.id,

                  deleted: false,
                },
              },
            },

            {
              $set: {
                "files.$.name":
                  name,
              },

              $inc: {
                version: 1,
              },
            },
          );

        if (!result.matchedCount) {
          res.status(409).json(
            conflict,
          );

          return;
        }

        res.json({
          ok: true,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // SOFT DELETE QUESTION
  // ADMIN ONLY
  // ====================================================

  r.delete(
    "/:id/files/:file",

    async (req, res, next) => {
      try {
        const result =
          await folders.updateOne(
            {
              ...res.locals.key,

              files: {
                $elemMatch: {
                  id:
                    req.params.file,

                  deleted: false,
                },
              },
            },

            {
              $set: {
                "files.$.deleted":
                  true,
              },

              $inc: {
                version: 1,
              },
            },
          );

        if (!result.matchedCount) {
          res.status(409).json(
            conflict,
          );

          return;
        }

        res.json({
          ok: true,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // SOFT DELETE COURSE FOLDER
  // ADMIN ONLY
  // ====================================================

  r.delete(
    "/:id",

    async (req, res, next) => {
      try {
        const version =
          Number(req.query.version);

        if (
          !Number.isSafeInteger(
            version,
          ) ||

          version < 1
        ) {
          res.status(400).json({
            error:
              "Invalid folder version.",
          });

          return;
        }

        const result =
          await folders.updateOne(
            {
              ...res.locals.key,

              version,
            },

            {
              $set: {
                deleted: true,
              },

              $inc: {
                version: 1,
              },
            },
          );

        if (!result.matchedCount) {
          res.status(409).json(
            conflict,
          );

          return;
        }

        res.json({
          ok: true,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ====================================================
  // ERROR HANDLING
  // ====================================================

  const errors: ErrorRequestHandler = (
    error,

    _req,

    res,

    next,
  ) => {
    if (res.headersSent) {
      return next(error);
    }

    // ==================================================
    // FILE SIZE LIMIT
    // ==================================================

    if (error.status === 413) {
      res.status(413).json({
        error:
          "Upload too large. Maximum 10 MB.",
      });

      return;
    }

    // ==================================================
    // INVALID JSON
    // ==================================================

    if (error.status === 400) {
      res.status(400).json({
        error:
          "Invalid request.",
      });

      return;
    }

    // ==================================================
    // DUPLICATE COURSE CODE
    // ==================================================

    if (
      error instanceof MongoServerError &&

      error.code === 11000
    ) {
      res.status(409).json({
        error:
          "Course folder already exists.",
      });

      return;
    }

    // ==================================================
    // GOOGLE DRIVE ERROR
    // ==================================================

    if (
      error instanceof DriveError ||

      error.code === "ENOENT"
    ) {
      res.status(502).json({
        error:
          "Check private Google Drive storage.",
      });

      return;
    }

    // ==================================================
    // GENERAL ERROR
    // ==================================================

    res.status(500).json({
      error:
        "Question bank request failed.",
    });
  };

  r.use(errors);

  return r;
}