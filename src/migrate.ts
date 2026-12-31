import {
  readFile,
} from "node:fs/promises";

import {
  MongoClient,
  type Db,
  type Document,
} from "mongodb";

import {
  validHash,
} from "./dedup.js";

// ==========================================
// Configuration
// ==========================================

const DRIVE_EMAIL =
  "studymate.cse24@gmail.com";

const DRIVE_TIMEOUT = 20000;

// ==========================================
// Migration and Duplicate Audit
// ==========================================

async function audit(db: Db) {
  // ========================================
  // Google Drive Configuration
  // ========================================

  const cfg = JSON.parse(
    await readFile(
      ".env.drive.json",
      "utf8"
    )
  );

  const clientId =
    process.env.GOOGLE_DRIVE_CLIENT_ID;

  const clientSecret =
    process.env.GOOGLE_DRIVE_CLIENT_SECRET;

  if (
    !clientId ||
    !clientSecret ||
    !cfg.refreshToken ||
    !cfg.folderId ||
    cfg.email !== DRIVE_EMAIL
  ) {
    throw new Error(
      "Check Google Drive settings"
    );
  }

  // ========================================
  // Google Drive Access Token
  // ========================================

  console.log(
    "\n[Drive] Connecting..."
  );

  const tokenResponse = await fetch(
    "https://oauth2.googleapis.com/token",

    {
      method: "POST",

      signal:
        AbortSignal.timeout(DRIVE_TIMEOUT),

      body: new URLSearchParams({
        client_id: clientId,

        client_secret: clientSecret,

        refresh_token:
          cfg.refreshToken,

        grant_type:
          "refresh_token",
      }),
    }
  );

  if (!tokenResponse.ok) {
    throw new Error(
      "Google OAuth HTTP " +
        tokenResponse.status
    );
  }

  const tokenData =
    await tokenResponse.json();

  const accessToken =
    tokenData.access_token;

  if (!accessToken) {
    throw new Error(
      "Google access token unavailable"
    );
  }

  // ========================================
  // Google Drive Request Helper
  // ========================================

  const get = async (
    path: string
  ) => {
    return fetch(
      "https://www.googleapis.com/drive/v3/" +
        path,

      {
        headers: {
          Authorization:
            "Bearer " + accessToken,
        },

        signal:
          AbortSignal.timeout(
            DRIVE_TIMEOUT
          ),
      }
    );
  };

  // ========================================
  // Verify Google Account
  // ========================================

  const account = await get(
    "about?fields=user(emailAddress)"
  );

  if (!account.ok) {
    throw new Error(
      "Google Drive account verification failed"
    );
  }

  const accountData =
    await account.json();

  if (
    accountData.user?.emailAddress !==
    DRIVE_EMAIL
  ) {
    throw new Error(
      "Incorrect Google Drive account"
    );
  }

  console.log(
    "[Drive] Connected successfully"
  );

  console.log(
    "[Drive] Account:",
    DRIVE_EMAIL
  );

  // ========================================
  // MongoDB Collections
  // ========================================

  const items = db.collection(
    "studyMaterials"
  );

  const refs = db.collection(
    "studyMaterialRefs"
  );

  // ========================================
  // Verification Maps
  // ========================================

  const verified =
    new Map<string, string>();

  const seen =
    new Map<string, string>();

  // ========================================
  // Statistics
  // ========================================

  let total = 0;

  let missing = 0;

  let issues = 0;

  let duplicates = 0;

  let updated = 0;

  let checkedRefs = 0;

  // ========================================
  // Error Report Helper
  // ========================================

  function report(
    material: Document,
    reason: string
  ) {
    issues++;

    console.warn(
      "\n========== REVIEW REQUIRED =========="
    );

    console.log(
      "Document ID:",
      String(material._id)
    );

    console.log(
      "Title:",
      material.title
    );

    console.log(
      "File Size:",
      material.source?.bytes ??
        material.bytes ??
        "Unknown"
    );

    console.log(
      "Status:",
      material.status
    );

    console.log(
      "Reason:",
      reason
    );

    console.log(
      "-------------------------------------"
    );
  }

  // ========================================
  // Duplicate Detection Helper
  // ========================================

  function compare(
    material: Document,
    hash: string
  ) {
    const key = JSON.stringify([
      String(material.courseId),

      String(material.folderId),

      hash,
    ]);

    const first = seen.get(key);

    if (first) {
      duplicates++;

      console.warn(
        "\n========== DUPLICATE FOUND =========="
      );

      console.log(
        "First Document ID:",
        first
      );

      console.log(
        "Duplicate Document ID:",
        String(material._id)
      );

      console.log(
        "Title:",
        material.title
      );

      console.log(
        "File Size:",
        material.source?.bytes ??
          material.bytes
      );

      console.log(
        "SHA-256:",
        hash
      );

      console.log(
        "-------------------------------------"
      );

    } else {
      seen.set(
        key,
        String(material._id)
      );
    }
  }

  // ========================================
  // PDF Hash Verification
  // ========================================

  console.log(
    "\n========== HASH VERIFICATION =========="
  );

  const cursor = items
    .find({
      deletedAt: null,

      "source.kind": "file",
    })
    .sort({
      createdAt: 1,

      _id: 1,
    });

  for await (const material of cursor) {
    total++;

    const key = material.source.key;

    // ======================================
    // Missing Drive File ID
    // ======================================

    if (
      typeof key !== "string" ||
      !key.trim()
    ) {
      report(
        material,
        "Missing Google Drive file ID"
      );

      continue;
    }

    // ======================================
    // Read Google Drive Metadata
    // ======================================

    const response = await get(
      "files/" +
        encodeURIComponent(key) +
        "?fields=parents,ownedByMe," +
        "shared,trashed,mimeType," +
        "size,sha256Checksum"
    );

    // ======================================
    // Handle Missing Drive File
    // ======================================

    if (response.status === 404) {
      missing++;

      report(
        material,
        "Drive HTTP 404 - File missing or inaccessible"
      );

      // Continue checking remaining PDFs

      continue;
    }

    // Stop on other Drive errors

    if (!response.ok) {
      throw new Error(
        "Drive HTTP " +
          response.status +
          " for material " +
          String(material._id)
      );
    }

    const file =
      await response.json();

    const hash =
      file.sha256Checksum;

    // ======================================
    // Check Trash
    // ======================================

    if (file.trashed === true) {
      report(
        material,
        "File is in Google Drive Trash"
      );

      continue;
    }

    // ======================================
    // Ownership and Privacy Check
    // ======================================

    if (
      !file.ownedByMe ||

      file.shared !== false ||

      file.trashed !== false ||

      !file.parents?.includes(
        cfg.folderId
      )
    ) {
      report(
        material,
        "Check ownership, privacy or Drive folder"
      );

      continue;
    }

    // ======================================
    // File Information Verification
    // ======================================

    if (
      file.mimeType !==
        "application/pdf" ||

      Number(file.size) !==
        material.source.bytes ||

      typeof hash !== "string" ||

      !validHash.test(hash)
    ) {
      report(
        material,
        "Check PDF type, file size or SHA-256 checksum"
      );

      continue;
    }

    // ======================================
    // SHA-256 Recovery
    // ======================================

    if (material.sha256 !== hash) {
      // Existing conflicting hash

      if (
        material.sha256 != null &&
        material.sha256 !== ""
      ) {
        report(
          material,
          "Existing SHA-256 differs from Drive"
        );

        continue;
      }

      // Add missing SHA-256

      const result =
        await items.updateOne(
          {
            _id: material._id,

            deletedAt: null,

            "source.key": key,

            "source.bytes":
              material.source.bytes,

            sha256:
              material.sha256 ?? null,
          },

          {
            $set: {
              sha256: hash,
            },
          }
        );

      if (!result.matchedCount) {
        report(
          material,
          "Document changed during migration"
        );

        continue;
      }

      updated++;

      console.log(
        "[Hash Added]",
        material.title
      );
    }

    // ======================================
    // Successfully Verified PDF
    // ======================================

    verified.set(
      String(material._id),
      hash
    );

    console.log(
      "[Verified]",
      verified.size,
      material.title
    );

    // Check duplicate

    compare(
      material,
      hash
    );
  }

  // ========================================
  // Reference Verification
  // ========================================

  console.log(
    "\n========== REFERENCE CHECK =========="
  );

  const refCursor = refs.find({
    deletedAt: null,
  });

  for await (
    const reference of refCursor
  ) {
    const hash = verified.get(
      String(reference.materialId)
    );

    if (
      !hash ||
      hash !== reference.sha256
    ) {
      report(
        reference,
        "Reference source missing or invalid"
      );

      continue;
    }

    checkedRefs++;

    console.log(
      "[Reference Verified]",
      reference.title
    );

    compare(
      reference,
      hash
    );
  }

  // ========================================
  // Final Audit Report
  // ========================================

  console.log(
    "\n======================================"
  );

  console.log(
    "STUDYMATE MIGRATION REPORT"
  );

  console.log(
    "======================================"
  );

  console.log(
    "Total PDF documents:",
    total
  );

  console.log(
    "Verified Drive PDFs:",
    verified.size
  );

  console.log(
    "New SHA-256 added:",
    updated
  );

  console.log(
    "Verified references:",
    checkedRefs
  );

  console.log(
    "Missing or inaccessible PDFs:",
    missing
  );

  console.log(
    "Duplicate entries:",
    duplicates
  );

  console.log(
    "Total issues excluding duplicates:",
    issues
  );

  console.log(
    "Unique verified folder materials:",
    seen.size
  );

  console.log(
    "======================================"
  );

  // ========================================
  // Review Required
  // ========================================

  if (
    issues > 0 ||
    duplicates > 0
  ) {
    console.warn(
      "\n[Migration] Manual review required"
    );

    console.warn(
      "[Migration] No documents deleted"
    );

    console.warn(
      "[Migration] No Drive files deleted"
    );

    console.warn(
      "[Migration] Index setup deferred"
    );

    process.exitCode = 2;

    return;
  }

  // ========================================
  // MongoDB Indexes
  // ========================================

  await items.createIndex({
    sha256: 1,

    deletedAt: 1,
  });

  await refs.createIndex(
    {
      courseId: 1,

      folderId: 1,

      sha256: 1,
    },

    {
      unique: true,

      partialFilterExpression: {
        deletedAt: null,
      },
    }
  );

  console.log(
    "\n[Migration] Completed successfully"
  );

  console.log(
    "[Migration] No unresolved issues found"
  );
}

// ==========================================
// Environment Validation
// ==========================================

const uri =
  process.env.MONGODB_URI?.trim();

if (
  !uri ||
  process.env.MONGODB_DB !==
    "studymate"
) {
  throw new Error(
    "Check MongoDB settings"
  );
}

// ==========================================
// MongoDB Connection
// ==========================================

const client = new MongoClient(
  uri,
  {
    serverSelectionTimeoutMS: 20000,

    connectTimeoutMS: 10000,

    retryReads: true,

    retryWrites: true,
  }
);

// ==========================================
// Run Migration
// ==========================================

try {
  console.log(
    "[MongoDB] Connecting..."
  );

  await client.connect();

  console.log(
    "[MongoDB] Connected successfully"
  );

  await audit(
    client.db("studymate")
  );

} catch (error) {
  console.error(
    "\n[Migration] Stopped"
  );

  console.error(
    error instanceof Error
      ? error.message
      : "Unknown migration error"
  );

  process.exitCode = 1;

} finally {
  await client.close();

  console.log(
    "\n[MongoDB] Connection closed"
  );
}