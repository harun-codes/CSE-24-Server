import { Router, raw } from "express";
import { ObjectId, type Db } from "mongodb";

import {
  readFile,
  mkdtemp,
  open,
  rm,
} from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { validatePdf } from "./validate-pdf.js";

import {
  validHash,
  digest,
  reuse,
} from "./dedup.js";

// ==========================================
// Configuration
// ==========================================

const run = promisify(execFile);

const QPDF =
  process.env.QPDF_PATH?.trim() || "qpdf";

const chunk = 4 * 1024 * 1024;

const mime = "application/pdf";

const root = "https://www.googleapis.com";

const email = "studymate.cse24@gmail.com";

const DRIVE_TIMEOUT = 180000;

const API_TIMEOUT = 30000;

const SESSION_TIMEOUT = 30 * 60 * 1000;

// ==========================================
// Error Helper
// ==========================================

function fail(
  status: number,
  message: string
): never {
  throw Object.assign(
    new Error(message),
    { status }
  );
}

// ==========================================
// Google Drive Request
// ==========================================

async function call(
  url: string,
  init: RequestInit
) {
  const response = await fetch(url, {
    ...init,

    redirect: "manual",

    signal: AbortSignal.timeout(
      init.method === "PUT"
        ? DRIVE_TIMEOUT
        : API_TIMEOUT
    ),
  });

  if (
    response.ok ||
    response.status === 308
  ) {
    return response;
  }

  if (
    response.status === 429 ||
    response.status >= 500
  ) {
    console.warn(
      "[Drive] Temporary HTTP error",
      response.status
    );

    throw new Error(
      "Drive temporarily unavailable"
    );
  }

  fail(
    502,
    "Drive HTTP " +
      response.status +
      ". Check authorization and storage."
  );
}

// ==========================================
// Initialize Google Drive Upload
// ==========================================

async function start(
  name: string,
  total: number
) {
  const cfg = JSON.parse(
    await readFile(
      ".env.drive.json",
      "utf8"
    )
  );

  if (
    cfg.email !== email ||
    !cfg.folderId ||
    !cfg.refreshToken
  ) {
    fail(502, "Check Drive setup");
  }

  // Generate access token

  const token = await call(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",

      body: new URLSearchParams({
        client_id:
          process.env.GOOGLE_DRIVE_CLIENT_ID!,

        client_secret:
          process.env.GOOGLE_DRIVE_CLIENT_SECRET!,

        refresh_token:
          cfg.refreshToken,

        grant_type:
          "refresh_token",
      }),
    }
  );

  const tokenData = await token.json();

  if (!tokenData.access_token) {
    fail(
      502,
      "Google Drive authorization failed."
    );
  }

  const headers = {
    Authorization:
      "Bearer " + tokenData.access_token,
  };

  const get = async (path: string) =>
    (
      await call(
        root + "/drive/v3/" + path,
        { headers }
      )
    ).json();

  // ========================================
  // Account Verification
  // ========================================

  const info = await get(
    "about?fields=user(emailAddress),storageQuota"
  );

  const folder = await get(
    "files/" +
      encodeURIComponent(cfg.folderId) +
      "?fields=ownedByMe,shared,trashed,mimeType"
  );

  if (
    info.user?.emailAddress !== email ||
    !folder.ownedByMe ||
    folder.shared !== false ||
    folder.trashed !== false ||
    folder.mimeType !==
      "application/vnd.google-apps.folder"
  ) {
    fail(
      403,
      "Check private Drive folder"
    );
  }

  // ========================================
  // Storage Validation
  // ========================================

  const { usage, limit } =
    info.storageQuota;

  const maximum = Math.min(
    14e9,
    Number(limit) - 1e9
  );

  if (
    !(Number(usage) + total <= maximum)
  ) {
    fail(
      507,
      "Insufficient Drive storage"
    );
  }

  // ========================================
  // Create Resumable Upload Session
  // ========================================

  const response = await call(
    root +
      "/upload/drive/v3/files" +
      "?uploadType=resumable" +
      "&fields=id,size,shared",

    {
      method: "POST",

      headers: {
        ...headers,

        "Content-Type":
          "application/json",

        "X-Upload-Content-Type":
          mime,

        "X-Upload-Content-Length":
          String(total),
      },

      body: JSON.stringify({
        name,
        mimeType: mime,
        parents: [cfg.folderId],
      }),
    }
  );

  const url =
    response.headers.get("location");

  if (
    !url ||
    new URL(url).origin !== root
  ) {
    fail(
      502,
      "Invalid upload session"
    );
  }

  return url;
}

// ==========================================
// Upload Session
// ==========================================

type Job = {
  key: string;
  url: string;
  dir: string;
  next: number;
  uncertain: boolean;
  file?: string;
  id: ObjectId;
};

let job: Job | undefined;

let busy = false;

let timer:
  | NodeJS.Timeout
  | undefined;

// ==========================================
// Temporary File Cleanup
// ==========================================

async function clear() {
  clearTimeout(timer);

  const old = job;

  job = undefined;

  if (old) {
    await rm(old.dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 200,
    }).catch(() => {
      console.error(
        "[Upload] Temporary file cleanup failed"
      );
    });
  }
}

// ==========================================
// Upload Router
// ==========================================

export function uploads(db: Db) {
  const router = Router();

  const parse = raw({
    type: mime,
    limit: chunk,
    inflate: false,
  });

  router.post(
    "/:cid/:fid",

    // ======================================
    // Admin Permission Check
    // ======================================

    (req, res, next) => {
      const user = res.locals.user;

      if (
        !user?._id ||
        user.role !== "admin" ||
        user.status !== "approved"
      ) {
        return void res.sendStatus(403);
      }

      // Duplicate preflight request

      if (req.query.check === "1") {
        return next();
      }

      if (!req.is(mime)) {
        return void res.sendStatus(415);
      }

      parse(req, res, (error) => {
        if (error) {
          res.status(413).json({
            error: "Invalid chunk",
          });
        } else {
          next();
        }
      });
    },

    // ======================================
    // Upload Handler
    // ======================================

    async (req, res) => {
      const { cid, fid } = req.params;

      const {
        name,
        id,
        sha256,
      } = req.query;

      const preflight =
        req.query.check === "1";

      // ====================================
      // SHA-256 Validation
      // ====================================

      if (
        typeof sha256 !== "string" ||
        !validHash.test(sha256)
      ) {
        return void res.status(400).json({
          error: "Invalid PDF hash.",
        });
      }

      const total = Number(
        req.query.total
      );

      const offset = Number(
        req.query.offset
      );

      const data = req.body;

      const owner = String(
        res.locals.user._id
      );

      // ====================================
      // Request Validation
      // ====================================

      if (
        typeof name !== "string" ||

        !/^[^/\\\x00-\x1f]{1,180}\.pdf$/iu.test(
          name
        ) ||

        typeof id !== "string" ||

        !/^[a-f0-9-]{36}$/.test(id) ||

        ![cid, fid].every(
          (value) =>
            /^[a-f0-9]{24}$/.test(value)
        ) ||

        !Number.isSafeInteger(total) ||

        total < 1 ||

        total > 14e9 ||

        !Number.isSafeInteger(offset) ||

        offset < 0 ||

        offset >= total ||

        (
          !preflight &&
          (
            !Buffer.isBuffer(data) ||

            data.length !== Math.min(
              chunk,
              total - offset
            )
          )
        )
      ) {
        return void res.status(400).json({
          error: "Invalid PDF or chunk",
        });
      }

      // ====================================
      // Unique Upload Identity
      // ====================================

      const key = JSON.stringify([
        owner,
        cid,
        fid,
        id,
        name,
        total,
        sha256,
      ]);

      if (
        busy ||
        (job && job.key !== key)
      ) {
        return void res.status(429).json({
          error: "Another upload is active",
        });
      }

      busy = true;

      clearTimeout(timer);

      let stage = "database";

      try {
        const courseId =
          new ObjectId(cid);

        // ==================================
        // Course and Folder Verification
        // ==================================

        const check = async () => {
          const course = await db
            .collection("academicCourses")
            .findOne({
              _id: courseId,

              status: {
                $in: ["draft", "published"],
              },

              folders: {
                $elemMatch: {
                  id: fid,
                  archived: false,
                },
              },
            });

          if (
            !course ||

            !(await db
              .collection(
                "academicSemesters"
              )
              .findOne({
                _id: course.semesterId,

                batch: "CSE 24",

                status: {
                  $in: ["active", "draft"],
                },
              }))
          ) {
            fail(
              409,
              "Check course or folder"
            );
          }
        };

        const items = db.collection(
          "studyMaterials"
        );

        // ==================================
        // Start New Upload
        // ==================================

        if (!job) {
          await check();

          // ================================
          // Duplicate Detection
          // ================================

          stage = "duplicate-check";

          const match = await reuse(
            db,
            courseId,
            fid,
            sha256,
            total,
            name,
            owner,
            id
          );

          // Already uploaded, linked or saved

          if (match) {
            console.log(
              "[Duplicate Check]",
              match.action
            );

            return void res
              .status(201)
              .json(match);
          }

          // New PDF. Allow upload.

          if (preflight) {
            console.log(
              "[Duplicate Check] New PDF"
            );

            return void res.json({
              next: 0,
            });
          }

          // Expired session

          if (offset) {
            fail(
              410,
              "Session expired. Start again."
            );
          }

          // PDF Signature

          if (
            data
              .subarray(0, 5)
              .toString() !== "%PDF-"
          ) {
            fail(422, "Invalid PDF");
          }

          // ================================
          // QPDF Availability
          // ================================

          stage = "qpdf-availability";

          try {
            await run(
              QPDF,
              ["--version"],
              {
                timeout: 10000,
                windowsHide: true,
              }
            );
          } catch {
            fail(
              500,
              "PDF validator unavailable. Check QPDF_PATH."
            );
          }

          const mid = new ObjectId();

          // ================================
          // Initialize Google Drive
          // ================================

          stage = "drive-init";

          const url = await start(
            mid + "-" + name,
            total
          );

          // ================================
          // Temporary Directory
          // ================================

          stage = "disk";

          const dir = await mkdtemp(
            join(tmpdir(), "sm-pdf-")
          );

          job = {
            key,
            url,
            dir,
            next: 0,
            uncertain: false,
            id: mid,
          };

          console.log(
            "[Upload] Session started",
            (total / 1024 / 1024).toFixed(2),
            "MB"
          );
        }

        const current = job;

        const reply = () =>
          res.json({
            next: current.next,
          });

        // ==================================
        // Synchronize Offset
        // ==================================

        if (
          preflight ||
          offset !== current.next
        ) {
          return void reply();
        }

        const end =
          offset + data.length;

        const path = join(
          current.dir,
          "book.pdf"
        );

        // ==================================
        // Temporary Chunk Writing
        // ==================================

        if (
          !current.file &&
          !current.uncertain
        ) {
          stage = "disk";

          const fd = await open(
            path,
            offset ? "r+" : "w"
          );

          try {
            const written =
              await fd.write(
                data,
                0,
                data.length,
                offset
              );

            if (
              written.bytesWritten !==
              data.length
            ) {
              fail(507, "Disk full");
            }
          } finally {
            await fd.close();
          }

          // ================================
          // Complete PDF Validation
          // ================================

          if (end === total) {
            stage = "database";

            await check();

            // Server-Side SHA-256 Verification

            stage = "hash-verification";

            const actualHash =
              await digest(path);

            if (
              actualHash !== sha256
            ) {
              fail(
                422,
                "PDF content mismatch. Select the file again."
              );
            }

            console.log(
              "[PDF] SHA-256 verified"
            );

            // QPDF Validation

            stage = "pdf-validation";

            const pages =
              await validatePdf(path);

            console.log(
              "[PDF] Validation successful"
            );

            console.log(
              "[PDF] Pages:",
              pages
            );

            console.log(
              "[PDF] Size:",
              (total / 1024 / 1024)
                .toFixed(2),
              "MB"
            );
          }
        }

        // ==================================
        // Google Drive Chunk Upload
        // ==================================

        if (!current.file) {
          const probe =
            current.uncertain;

          stage = probe
            ? "drive-status"
            : "drive-upload";

          current.uncertain = true;

          const response = await call(
            current.url,

            {
              method: "PUT",

              headers: {
                "Content-Type": mime,

                "Content-Range": probe
                  ? "bytes */" + total
                  : "bytes " +
                    offset +
                    "-" +
                    (end - 1) +
                    "/" +
                    total,
              },

              body: probe
                ? new Uint8Array(0)
                : new Uint8Array(data),
            }
          );

          // ================================
          // Incomplete Upload
          // ================================

          if (
            response.status === 308
          ) {
            const range =
              response.headers.get(
                "range"
              );

            const next = range
              ? Number(
                  range.split("-")[1]
                ) + 1
              : 0;

            if (
              !Number.isSafeInteger(next) ||

              next < 0 ||

              next > end ||

              next >= total
            ) {
              fail(
                502,
                "Invalid Drive offset"
              );
            }

            current.next = next;

            current.uncertain = false;

            const progress =
              Math.floor(
                (next / total) * 100
              );

            console.log(
              "[Upload]",
              progress + "%",
              (next / 1024 / 1024)
                .toFixed(2),
              "MB"
            );

            return void reply();
          }

          // ================================
          // Google Drive Upload Complete
          // ================================

          const file =
            await response.json();

          if (
            !file.id ||

            file.shared !== false ||

            Number(file.size) !== total
          ) {
            fail(
              502,
              "Check uploaded file in Drive"
            );
          }

          current.file = file.id;

          console.log(
            "[Drive] Upload completed"
          );
        }

        // ==================================
        // MongoDB Save With SHA-256
        // ==================================

        stage = "database-save";

        const now = new Date();

        await items.updateOne(
          {
            _id: current.id,
          },

          {
            $setOnInsert: {
              sha256,

              uploadId: id,

              courseId,

              folderId: fid,

              title: name.slice(0, -4),

              source: {
                kind: "file",

                key: current.file,

                mime,

                bytes: total,
              },

              status: "draft",

              deletedAt: null,

              createdBy: owner,

              createdAt: now,

              updatedAt: now,
            },
          },

          {
            upsert: true,
          }
        );

        console.log(
          "[MongoDB] Draft saved with SHA-256"
        );

        // ==================================
        // Cleanup
        // ==================================

        await clear();

        console.log(
          "[Upload] Completed successfully"
        );

        res.status(201).json({
          id: current.id,

          action: "saved",

          status: "draft",

          bytes: total,
        });

      } catch (error) {
        const err = error as {
          status?: number;
          message: string;
          code?: string | number;
        };

        // ==================================
        // Error Logging
        // ==================================

        console.warn(
          new Date().toISOString(),

          "[Upload] Failed",

          "Stage:",
          stage,

          "Offset:",
          offset,

          "Error:",
          err.code ??
            (
              error instanceof Error
                ? error.name
                : "unknown"
            )
        );

        // Permanent Errors

        if (
          !job?.file &&
          (
            err.status ||
            err.code === "ENOSPC"
          )
        ) {
          await clear();

          res
            .status(err.status ?? 507)
            .json({
              error: err.status
                ? err.message
                : "Local disk full",
            });

        } else {
          // Retryable Errors

          res
            .set("Retry-After", "3")
            .status(503)
            .json({
              error:
                stage +
                " interrupted. Resume.",
            });
        }

      } finally {
        busy = false;

        // ==================================
        // Abandoned Session Cleanup
        // ==================================

        if (job) {
          timer = setTimeout(
            () => {
              console.warn(
                "[Upload] Session expired"
              );

              if (job?.file) {
                console.warn(
                  "[Upload] Drive file may require database reconciliation"
                );
              }

              void clear();
            },

            SESSION_TIMEOUT
          );
        }
      }
    }
  );

  return router;
}