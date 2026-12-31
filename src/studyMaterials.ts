import { readFile } from "node:fs/promises";

import { ObjectId, type Db } from "mongodb";

import type { RequestHandler } from "express";

import { readTags } from "./materialTags.js";
// ==========================================
// Configuration
// ==========================================

const valid = /^[a-f0-9]{24}$/i;

const chunk = 1024 * 1024;

let token = "";

let expires = 0;

// ==========================================
// Google Drive Authorization
// ==========================================

async function drive(signal: AbortSignal) {
  const cfg = JSON.parse(await readFile(".env.drive.json", "utf8"));

  const client_id = process.env.GOOGLE_DRIVE_CLIENT_ID;

  const client_secret = process.env.GOOGLE_DRIVE_CLIENT_SECRET;

  if (
    !client_id ||
    !client_secret ||
    !cfg.refreshToken ||
    !cfg.folderId ||
    cfg.email !== "studymate.cse24@gmail.com"
  ) {
    throw Error("Drive config");
  }

  if (!token || Date.now() >= expires) {
    const r = await fetch(
      "https://oauth2.googleapis.com/token",

      {
        method: "POST",

        signal,

        body: new URLSearchParams({
          client_id,

          client_secret,

          refresh_token: cfg.refreshToken,

          grant_type: "refresh_token",
        }),
      },
    );

    if (!r.ok) {
      throw Error("Drive authorization");
    }

    const data = await r.json();

    if (!data.access_token) {
      throw Error("Missing token");
    }

    token = data.access_token;

    expires =
      Date.now() + Math.max(0, Number(data.expires_in || 0) - 90) * 1000;
  }

  return {
    Authorization: "Bearer " + token,

    folder: cfg.folderId,
  };
}

// ==========================================
// Student Materials
// ==========================================

export function studyMaterials(db: Db): RequestHandler {
  return async (req, res) => {
    res.set("Cache-Control", "private, no-store");

    function fail(n: number) {
      res.status(n).json({
        error: "Material unavailable.",
      });
    }

   // ==========================================
// APPROVED STUDENT ACCESS ONLY
// ==========================================

const user = res.locals.user;

if (
  !(user?._id instanceof ObjectId) ||
  user.role !== "student" ||
  user.status !== "approved"
) {
  return fail(403);
}

// ==========================================
// COURSE AND FOLDER PARAMETERS
// ==========================================

const { cid, fid } = req.params;

    const id = req.query?.pdf;

    // ======================================
    // Validate Parameters
    // ======================================

    if (
      typeof cid !== "string" ||
      !valid.test(cid) ||
      typeof fid !== "string" ||
      !valid.test(fid) ||
      (id !== undefined && (typeof id !== "string" || !valid.test(id)))
    ) {
      return fail(400);
    }

    const courseId = new ObjectId(cid);

    const folderId = fid.toLowerCase();

    // ======================================
    // Verify Published Course
    // ======================================

    const course = await db.collection("academicCourses").findOne({
      _id: courseId,

      status: "published",

      folders: {
        $elemMatch: {
          id: folderId,

          archived: false,
        },
      },
    });

    // ======================================
    // Verify Semester
    // ======================================

    if (
      !(course?.semesterId instanceof ObjectId) ||
      !(await db.collection("academicSemesters").findOne({
        _id: course.semesterId,

        batch: "CSE 24",

        status: {
          $in: ["active", "archived"],
        },
      }))
    ) {
      return fail(404);
    }

    // ======================================
    // Materials Query
    // ======================================

    const files = db.collection("studyMaterials");

    const filter = {
      courseId,

      folderId,

      status: "published",

      deletedAt: null,

      ...(typeof id === "string"
        ? {
            _id: new ObjectId(id),
          }
        : {}),
    };

    const source = {
      "source.kind": "file",

      "source.key": {
        $type: "string",

        $ne: "",
      },
    };

    const fields = {
      title: 1,

      tags: 1,

      createdAt: 1,

      sha256: 1,
      
      "source.kind": 1,

      "source.key": 1,

      "source.bytes": 1,
    };

    const [direct, links] = await Promise.all([
      files
        .find(
          {
            ...filter,
            ...source,
          },
          {
            projection: fields,
          },
        )
        .toArray(),

      db
        .collection("studyMaterialRefs")
        .find(
          filter,

          {
            projection: {
              title: 1,

              tags: 1,

              createdAt: 1,

              materialId: 1,

              bytes: 1,

              sha256: 1,
            },
          },
        )
        .toArray(),
    ]);

    // ======================================
    // Resolve Linked Materials
    // ======================================

    const ids = links
      .map((x) => x.materialId)
      .filter((x): x is ObjectId => x instanceof ObjectId);

    const originals = ids.length
      ? await files
          .find(
            {
              _id: {
                $in: ids,
              },

              deletedAt: null,

              status: {
                $in: ["draft", "published"],
              },

              ...source,
            },

            {
              projection: fields,
            },
          )
          .toArray()
      : [];

    const byId = new Map(originals.map((x) => [String(x._id), x]));

    const rows = direct.map((file) => ({
      entry: file,

      file,
    }));

    for (const entry of links) {
      if (!(entry.materialId instanceof ObjectId)) {
        continue;
      }

      const file = byId.get(String(entry.materialId));

      if (
        file &&
        typeof entry.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(entry.sha256) &&
        entry.sha256 === file.sha256 &&
        entry.bytes === file.source?.bytes
      ) {
        rows.push({
          entry,

          file,
        });
      }
    }

   // ==========================================
// VALIDATE VISIBLE PDF RECORDS
// ==========================================

const visible = rows.filter(
  ({ entry, file }) =>
    typeof entry.title === "string" &&

    entry.title.trim().length > 0 &&

    file.source?.kind === "file" &&

    typeof file.source?.key === "string" &&

    /^[\w-]+$/.test(file.source.key) &&

    Number.isSafeInteger(
      file.source?.bytes
    ) &&

    file.source.bytes > 0
);

    // ======================================
    // Return Published PDF List
    // ======================================

    if (id === undefined) {
      res.json(
        visible
          .sort(
            (a, b) =>
              (Number(b.entry.createdAt) || 0) -
                (Number(a.entry.createdAt) || 0) ||
              String(b.entry._id).localeCompare(String(a.entry._id)),
          )
          .map(({ entry, file }) => ({
            _id: String(entry._id),

            title: entry.title,
            tags: readTags(entry.tags),

            bytes: file.source.bytes,
          })),
      );

      return;
    }

    // ======================================
    // PDF Preview Authorization
    // ======================================

    if (visible.length !== 1) {
      return fail(404);
    }

    const { file } = visible[0];

    const { key, bytes } = file.source;

    if (typeof key !== "string" || !/^[\w-]+$/.test(key)) {
      return fail(404);
    }

    res.set({
      "X-Content-Type-Options": "nosniff",

      "Accept-Ranges": "bytes",

      "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges",
    });

    // ======================================
    // Validate PDF Range
    // ======================================

    const match = /^bytes=(\d+)-(\d+)$/.exec(req.get("Range") || "");

    const start = Number(match?.[1]);

    const end = Math.min(
      Number(match?.[2]),

      bytes - 1,
    );

    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start > end ||
      end - start >= chunk
    ) {
      res.set(
        "Content-Range",

        "bytes */" + bytes,
      );

      return fail(416);
    }

    // ======================================
    // Request Cancellation
    // ======================================

    const stop = new AbortController();

    res.once(
      "close",

      () => stop.abort(),
    );

    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]);

    try {
      // ====================================
      // Drive Authentication
      // ====================================

      const { Authorization, folder } = await drive(signal);

      const url = "https://www.googleapis.com/drive/v3/files/" + key;

      // ====================================
      // Verify Drive File
      // ====================================

      const meta = await fetch(
        url +
          "?fields=parents,ownedByMe,shared,trashed,mimeType,size,sha256Checksum",

        {
          signal,

          headers: {
            Authorization,
          },
        },
      );

      if (meta.status === 401) {
        expires = 0;
      }

      if (!meta.ok) {
        return fail(meta.status === 404 ? 404 : 502);
      }

      const m = await meta.json();

      if (
        !m.ownedByMe ||
        m.shared !== false ||
        m.trashed !== false ||
        !m.parents?.includes(folder) ||
        m.mimeType !== "application/pdf"
      ) {
        return fail(404);
      }

      if (
        Number(m.size) !== bytes ||
        (file.sha256 && m.sha256Checksum !== file.sha256)
      ) {
        return fail(409);
      }

      // ====================================
      // Fetch PDF Chunk
      // ====================================

      const part = start + "-" + end;

      const expected = "bytes " + part + "/" + bytes;

      const r = await fetch(
        url + "?alt=media",

        {
          signal,

          headers: {
            Authorization,

            Range: "bytes=" + part,

            "Accept-Encoding": "identity",
          },
        },
      );

      if (r.status === 401) {
        expires = 0;
      }

      const full = r.status === 200 && start === 0 && end === bytes - 1;

      if (
        !r.body ||
        (!full &&
          (r.status !== 206 || r.headers.get("content-range") !== expected))
      ) {
        await r.body?.cancel();

        return fail(r.status === 404 ? 404 : 502);
      }

      // ====================================
      // Read Response Safely
      // ====================================

      const data = Buffer.alloc(end - start + 1);

      const reader = r.body.getReader();

      let offset = 0;

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        if (offset + value.length > data.length) {
          await reader.cancel();

          return fail(502);
        }

        data.set(value, offset);

        offset += value.length;
      }

      if (offset !== data.length) {
        return fail(502);
      }

      // ====================================
      // Return Partial PDF
      // ====================================

      res
        .status(206)
        .set({
          "Content-Type": "application/pdf",

          "Content-Range": expected,

          "Content-Length": String(data.length),
        })
        .end(data);
    } catch {
      if (!res.destroyed && !res.headersSent) {
        fail(signal.aborted ? 504 : 503);
      }
    }
  };
}
