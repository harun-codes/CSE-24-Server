import {
  readFile,
} from "node:fs/promises";

import {
  ObjectId,
  type Db,
} from "mongodb";

import type {
  RequestHandler,
} from "express";

// ==========================================
// Configuration
// ==========================================

const limit = 1024 * 1024;

let cached = {
  token: "",
  expires: 0,
};

// ==========================================
// Google Drive Authentication
// ==========================================

async function drive(
  signal: AbortSignal
) {
  const cfg = JSON.parse(
    await readFile(
      ".env.drive.json",
      "utf8"
    )
  );

  const client_id =
    process.env.GOOGLE_DRIVE_CLIENT_ID;

  const client_secret =
    process.env.GOOGLE_DRIVE_CLIENT_SECRET;

  if (
    !client_id ||
    !client_secret ||
    !cfg.refreshToken ||
    !cfg.folderId ||
    cfg.email !==
      "studymate.cse24@gmail.com"
  ) {
    throw Error(
      "Invalid Drive configuration"
    );
  }

  // Reuse valid Google access token

  if (cached.expires <= Date.now()) {
    const response = await fetch(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",

        signal,

        body: new URLSearchParams({
          client_id,

          client_secret,

          refresh_token:
            cfg.refreshToken,

          grant_type:
            "refresh_token",
        }),
      }
    );

    if (!response.ok) {
      throw Error(
        "Google authorization failed"
      );
    }

    const data =
      await response.json();

    if (!data.access_token) {
      throw Error(
        "Google access token unavailable"
      );
    }

    cached = {
      token: data.access_token,

      expires:
        Date.now() +
        Math.max(
          0,
          Number(data.expires_in || 0) - 90
        ) * 1000,
    };
  }

  return {
    folder: cfg.folderId,

    Authorization:
      "Bearer " + cached.token,
  };
}

// ==========================================
// Secure PDF Preview
// ==========================================

export function preview(
  db: Db
): RequestHandler {
  return async (req, res) => {
    // ======================================
    // Response headers
    // ======================================

    res.set({
      "Cache-Control":
        "private, no-store",

      "X-Content-Type-Options":
        "nosniff",

      "Access-Control-Expose-Headers":
        "Content-Range, Accept-Ranges",

      "Accept-Ranges":
        "bytes",
    });

    const fail = (
      status: number
    ) => {
      res.status(status).json({
        error: "Preview unavailable",
      });
    };

    // ======================================
    // Request cancellation
    // ======================================

    const stop =
      new AbortController();

    const signal = AbortSignal.any([
      stop.signal,

      AbortSignal.timeout(60000),
    ]);

    res.once("close", () => {
      stop.abort();
    });

    try {
      // ====================================
      // Validate Material ID
      // ====================================

      const id = String(req.params.id);

      if (!/^[a-f0-9]{24}$/i.test(id)) {
        return fail(400);
      }

      const active = {
        deletedAt: null,

        status: {
          $in: [
            "draft",
            "published",
          ],
        },
      };

      const items = db.collection(
        "studyMaterials"
      );

      const filter = {
        _id: new ObjectId(id),

        ...active,
      };

      // ====================================
      // Check linked material
      // ====================================

      const ref = await db
        .collection("studyMaterialRefs")
        .findOne(filter);

      if (
        ref &&
        !(ref.materialId instanceof ObjectId)
      ) {
        return fail(404);
      }

      // ====================================
      // Find original PDF
      // ====================================

      const file = await items.findOne({
        ...active,

        _id: ref
          ? ref.materialId
          : filter._id,

        "source.kind": "file",
      });

      if (!file) {
        return fail(404);
      }

      const entry = ref ?? file;

      const {
        key,
        bytes,
      } = file.source;

      if (
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        typeof key !== "string" ||
        !/^[\w-]+$/.test(key)
      ) {
        return fail(404);
      }

      // ====================================
      // Verify linked PDF integrity
      // ====================================

      if (
        ref &&
        (
          !ref.sha256 ||
          ref.sha256 !== file.sha256 ||
          ref.bytes !== bytes
        )
      ) {
        return fail(409);
      }

      // ====================================
      // Verify course and folder
      // ====================================

      const course = await db
        .collection("academicCourses")
        .findOne({
          _id: entry.courseId,

          status: {
            $in: [
              "draft",
              "published",
            ],
          },

          folders: {
            $elemMatch: {
              id: entry.folderId,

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
              $in: [
                "active",
                "draft",
              ],
            },
          }))
      ) {
        return fail(404);
      }

      // ====================================
      // HTTP Range validation
      // ====================================

      const range =
        /^bytes=(\d+)-(\d+)$/.exec(
          req.get("Range") || ""
        );

      const from = Number(
        range?.[1]
      );

      const to = Math.min(
        Number(range?.[2]),
        bytes - 1
      );

      if (
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from > to ||
        to - from >= limit
      ) {
        res.set(
          "Content-Range",
          "bytes */" + bytes
        );

        return fail(416);
      }

      // ====================================
      // Connect Google Drive
      // ====================================

      const {
        folder,
        Authorization,
      } = await drive(signal);

      const url =
        "https://www.googleapis.com/drive/v3/files/" +
        key;

      // ====================================
      // Verify Drive metadata
      // ====================================

      const meta = await fetch(
        url +
          "?fields=parents,ownedByMe," +
          "shared,trashed,mimeType," +
          "size,sha256Checksum",

        {
          signal,

          headers: {
            Authorization,
          },
        }
      );

      if (meta.status === 401) {
        cached.expires = 0;
      }

      if (!meta.ok) {
        return fail(
          meta.status === 404
            ? 404
            : 502
        );
      }

      const metadata =
        await meta.json();

      // ====================================
      // Verify ownership and privacy
      // ====================================

      if (
        !metadata.ownedByMe ||

        metadata.shared !== false ||

        metadata.trashed !== false ||

        !metadata.parents?.includes(
          folder
        ) ||

        metadata.mimeType !==
          "application/pdf"
      ) {
        return fail(404);
      }

      // ====================================
      // Verify SHA-256 and file size
      // ====================================

      if (
        Number(metadata.size) !== bytes ||

        (
          file.sha256 &&
          metadata.sha256Checksum !==
            file.sha256
        )
      ) {
        return fail(409);
      }

      // ====================================
      // Request PDF chunk
      // ====================================

      const part =
        from + "-" + to;

      const expected =
        "bytes " +
        part +
        "/" +
        bytes;

      const response = await fetch(
        url + "?alt=media",

        {
          signal,

          headers: {
            Authorization,

            Range:
              "bytes=" + part,

            "Accept-Encoding":
              "identity",
          },
        }
      );

      if (response.status === 401) {
        cached.expires = 0;
      }

      const full =
        response.status === 200 &&
        from === 0 &&
        to === bytes - 1;

      if (
        !response.body ||

        (
          !full &&
          (
            response.status !== 206 ||

            response.headers.get(
              "content-range"
            ) !== expected
          )
        )
      ) {
        await response.body?.cancel();

        return fail(
          response.status === 404
            ? 404
            : 502
        );
      }

      // ====================================
      // Bounded memory buffer
      // ====================================

      const data = Buffer.alloc(
        to - from + 1
      );

      let offset = 0;

      const reader =
        response.body.getReader();

      while (true) {
        const {
          done,
          value,
        } = await reader.read();

        if (done) {
          break;
        }

        if (
          offset + value.length >
          data.length
        ) {
          await reader.cancel();

          return fail(502);
        }

        data.set(
          value,
          offset
        );

        offset += value.length;
      }

      if (offset !== data.length) {
        return fail(502);
      }

      // ====================================
      // Return partial PDF response
      // ====================================

      res
        .status(206)
        .set({
          "Content-Type":
            "application/pdf",

          "Content-Range":
            expected,

          "Content-Length":
            String(data.length),
        })
        .end(data);

    } catch {
      if (
        !res.destroyed &&
        !res.headersSent
      ) {
        fail(
          signal.aborted
            ? 504
            : 503
        );
      }
    }
  };
}