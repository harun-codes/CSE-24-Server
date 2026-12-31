import {
  readFile,
} from "node:fs/promises";

import {
  randomUUID,
} from "node:crypto";

// ======================================================
// STUDYMATE
// BATCH 15 — QUESTION BANK DRIVE STORAGE
// ======================================================

const api =
  "https://www.googleapis.com";

const folderMime =
  "application/vnd.google-apps.folder";

// ======================================================
// GOOGLE ACCESS TOKEN CACHE
// ======================================================

let token = "";

let expires = 0;

// ======================================================
// DRIVE ERROR
// ======================================================

export class DriveError extends Error {}

// ======================================================
// GOOGLE DRIVE CONNECTION
// ======================================================

export async function questionDrive() {
  const cfg = JSON.parse(
    await readFile(
      ".env.drive.json",
      "utf8",
    ),
  );

  const client_id =
    process.env.GOOGLE_DRIVE_CLIENT_ID;

  const client_secret =
    process.env.GOOGLE_DRIVE_CLIENT_SECRET;

  const root: string =
    cfg.folderId;

  // ====================================================
  // VALIDATE EXISTING DRIVE CONFIGURATION
  // ====================================================

  if (
    !client_id ||
    !client_secret ||
    !cfg.refreshToken ||
    !root ||

    cfg.email !==
      "studymate.cse24@gmail.com"
  ) {
    throw new DriveError();
  }

  // ====================================================
  // GENERATE GOOGLE ACCESS TOKEN
  // ====================================================

  if (
    !token ||
    Date.now() >= expires
  ) {
    const res = await fetch(
      "https://oauth2.googleapis.com/token",

      {
        method: "POST",

        signal:
          AbortSignal.timeout(30000),

        body: new URLSearchParams({
          client_id,

          client_secret,

          refresh_token:
            cfg.refreshToken,

          grant_type:
            "refresh_token",
        }),
      },
    );

    if (!res.ok) {
      throw new DriveError();
    }

    const data =
      await res.json();

    if (!data.access_token) {
      throw new DriveError();
    }

    token = data.access_token;

    expires =
      Date.now() +
      (
        Number(
          data.expires_in || 3600,
        ) - 90
      ) *
        1000;
  }

  // ====================================================
  // AUTHENTICATED GOOGLE DRIVE REQUEST
  // ====================================================

  async function call(
    path: string,

    init: RequestInit = {},
  ) {
    const headers =
      new Headers(init.headers);

    headers.set(
      "Authorization",
      "Bearer " + token,
    );

    const res = await fetch(
      api + path,

      {
        ...init,

        headers,

        signal:
          AbortSignal.timeout(120000),
      },
    );

    if (res.status === 401) {
      expires = 0;
    }

    if (!res.ok) {
      throw new DriveError();
    }

    return res;
  }

  // ====================================================
  // VERIFY GOOGLE DRIVE FILE OWNERSHIP
  // ====================================================

  async function check(
    id: string,

    parent: string | null,

    mime: string,

    size?: number,
  ) {
    const res = await call(
      "/drive/v3/files/" +
        encodeURIComponent(id) +
        "?fields=parents,ownedByMe,shared,trashed,mimeType,size",
    );

    const file =
      await res.json();

    if (
      !file.ownedByMe ||

      file.shared ||

      file.trashed ||

      file.mimeType !== mime ||

      (
        parent &&
        !file.parents?.includes(parent)
      ) ||

      (
        size !== undefined &&
        Number(file.size) !== size
      )
    ) {
      throw new DriveError();
    }
  }

  // ====================================================
  // CREATE COURSE FOLDER
  // ====================================================

  async function createFolder(
    code: string,
  ) {
    // Check main StudyMate Drive folder

    await check(
      root,
      null,
      folderMime,
    );

    const res = await call(
      "/drive/v3/files?fields=id",

      {
        method: "POST",

        headers: {
          "Content-Type":
            "application/json",
        },

        body: JSON.stringify({
          name:
            "QuestionBank - " +
            code,

          mimeType:
            folderMime,

          parents: [
            root,
          ],
        }),
      },
    );

    const { id } =
      await res.json();

    if (!id) {
      throw new DriveError();
    }

    return String(id);
  }

  // ====================================================
  // UPLOAD QUESTION FILE
  // ====================================================

  async function upload(
    parent: string,

    name: string,

    mime: string,

    bytes: Buffer,
  ) {
    // ==================================================
    // VERIFY COURSE FOLDER
    // ==================================================

    await check(
      parent,
      root,
      folderMime,
    );

    // ==================================================
    // GENERATE MULTIPART BOUNDARY
    // ==================================================

    const boundary =
      "sm" + randomUUID();

    const meta = JSON.stringify({
      name,

      mimeType: mime,

      parents: [
        parent,
      ],
    });

    // ==================================================
    // CREATE MULTIPART REQUEST
    // ==================================================

    const body = Buffer.concat([
      Buffer.from(
        "--" +
          boundary +
          "\r\n" +
          "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
          meta +
          "\r\n--" +
          boundary +
          "\r\nContent-Type: " +
          mime +
          "\r\n\r\n",
      ),

      bytes,

      Buffer.from(
        "\r\n--" +
          boundary +
          "--\r\n",
      ),
    ]);

    // ==================================================
    // SEND TO GOOGLE DRIVE
    // ==================================================

    const res = await call(
      "/upload/drive/v3/files" +
        "?uploadType=multipart" +
        "&fields=id,size",

      {
        method: "POST",

        headers: {
          "Content-Type":
            "multipart/related; boundary=" +
            boundary,
        },

        body:
          new Uint8Array(body),
      },
    );

    const info =
      await res.json();

    // ==================================================
    // VERIFY UPLOADED FILE
    // ==================================================

    if (
      !info.id ||

      Number(info.size) !==
        bytes.length
    ) {
      throw new DriveError();
    }

    return String(info.id);
  }

  // ====================================================
  // DOWNLOAD ORIGINAL QUESTION FILE
  // ====================================================

  async function download(
    parent: string,

    id: string,

    mime: string,

    size: number,
  ) {
    // Verify course folder

    await check(
      parent,
      root,
      folderMime,
    );

    // Verify question file

    await check(
      id,
      parent,
      mime,
      size,
    );

    const res = await call(
      "/drive/v3/files/" +
        encodeURIComponent(id) +
        "?alt=media",
    );

    const bytes = Buffer.from(
      await res.arrayBuffer(),
    );

    if (
      bytes.length !== size
    ) {
      throw new DriveError();
    }

    return bytes;
  }

  // ====================================================
  // CLEAN UP UNUSED DRIVE FILE
  // ====================================================

  async function trash(
    id: string,
  ) {
    await call(
      "/drive/v3/files/" +
        encodeURIComponent(id),

      {
        method: "PATCH",

        headers: {
          "Content-Type":
            "application/json",
        },

        body: JSON.stringify({
          trashed: true,
        }),
      },
    );
  }

  // ====================================================
  // EXPORT DRIVE OPERATIONS
  // ====================================================

  return {
    createFolder,

    upload,

    download,

    trash,
  };
}