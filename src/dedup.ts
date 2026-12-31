import { createHash } from "node:crypto";

import {
  createReadStream,
} from "node:fs";

import {
  readFile,
} from "node:fs/promises";

import {
  type Db,
  type Document,
  ObjectId,
} from "mongodb";

// ==========================================
// Configuration
// ==========================================

export const validHash =
  /^[a-f0-9]{64}$/;

const DRIVE_EMAIL =
  "studymate.cse24@gmail.com";

// ==========================================
// Server Side SHA-256
// ==========================================

export async function digest(
  path: string
): Promise<string> {
  const hash = createHash("sha256");

  for await (
    const part of createReadStream(path)
  ) {
    hash.update(part);
  }

  return hash.digest("hex");
}

// ==========================================
// Google Drive Metadata Reader
// ==========================================

export async function driveReader() {
  const cfg = JSON.parse(
    await readFile(
      ".env.drive.json",
      "utf8"
    )
  );

  if (
    cfg.email !== DRIVE_EMAIL ||
    !cfg.folderId ||
    !cfg.refreshToken
  ) {
    throw new Error(
      "Check Google Drive configuration"
    );
  }

  // ========================================
  // Generate Google Access Token
  // ========================================

  const response = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",

      signal: AbortSignal.timeout(20000),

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

  if (!response.ok) {
    throw new Error(
      "Google Drive authorization failed"
    );
  }

  const tokenData =
    await response.json();

  if (!tokenData.access_token) {
    throw new Error(
      "Google access token unavailable"
    );
  }

  const token =
    tokenData.access_token;

  // ========================================
  // Read Drive PDF Metadata
  // ========================================

  return async (
    key: string,
    bytes: number
  ): Promise<string> => {
    const url =
      "https://www.googleapis.com/drive/v3/files/" +
      encodeURIComponent(key);

    const metadata = await fetch(
      url +
        "?fields=parents,ownedByMe," +
        "shared,trashed,mimeType," +
        "size,sha256Checksum",

      {
        headers: {
          Authorization:
            "Bearer " + token,
        },

        signal:
          AbortSignal.timeout(20000),
      }
    );

    if (!metadata.ok) {
      throw new Error(
        "Drive metadata HTTP " +
          metadata.status
      );
    }

    const file =
      await metadata.json();

    // ======================================
    // Verify File Ownership and Privacy
    // ======================================

    if (
      !file.ownedByMe ||

      file.shared !== false ||

      file.trashed !== false ||

      !file.parents?.includes(
        cfg.folderId
      ) ||

      file.mimeType !==
        "application/pdf" ||

      Number(file.size) !== bytes
    ) {
      throw new Error(
        "Drive file verification failed"
      );
    }

    if (
      typeof file.sha256Checksum !==
        "string" ||

      !validHash.test(
        file.sha256Checksum
      )
    ) {
      throw new Error(
        "Drive SHA-256 checksum unavailable"
      );
    }

    return file.sha256Checksum;
  };
}

// ==========================================
// Existing Duplicate Audit
// ==========================================

async function auditDuplicates(
  db: Db
) {
  const materials = db.collection(
    "studyMaterials"
  );

  const references = db.collection(
    "studyMaterialRefs"
  );

  const seen = new Map<
    string,
    {
      id: string;
      title: string;
      collection: string;
    }
  >();

  let duplicateCount = 0;

  console.log(
    "\n========== DUPLICATE AUDIT =========="
  );

  for (
    const collection of [
      materials,
      references,
    ]
  ) {
    const cursor = collection.find({
      deletedAt: null,

      sha256: {
        $type: "string",
      },
    }).sort({
      createdAt: 1,
    });

    for await (const material of cursor) {
      if (
        !validHash.test(material.sha256)
      ) {
        continue;
      }

      const key = JSON.stringify([
        String(material.courseId),

        String(material.folderId),

        material.sha256,
      ]);

      const previous = seen.get(key);

      if (previous) {
        duplicateCount++;

        console.warn(
          "\n[DUPLICATE FOUND]"
        );

        console.log(
          "First document:",
          previous.id
        );

        console.log(
          "First title:",
          previous.title
        );

        console.log(
          "First collection:",
          previous.collection
        );

        console.log(
          "Duplicate document:",
          String(material._id)
        );

        console.log(
          "Duplicate title:",
          material.title
        );

        console.log(
          "Duplicate collection:",
          collection.collectionName
        );

        console.log(
          "File bytes:",
          material.source?.bytes ??
            material.bytes
        );

        console.log(
          "SHA-256:",
          material.sha256
        );

        console.log(
          "--------------------------------"
        );

      } else {
        seen.set(key, {
          id: String(material._id),

          title: material.title,

          collection:
            collection.collectionName,
        });
      }
    }
  }

  console.log(
    "\n========== AUDIT RESULT =========="
  );

  console.log(
    "Unique folder materials:",
    seen.size
  );

  console.log(
    "Duplicate entries:",
    duplicateCount
  );

  if (duplicateCount === 0) {
    console.log(
      "[Audit] No matching duplicates found"
    );
  } else {
    console.warn(
      "[Audit] Existing duplicates detected"
    );
  }

  console.log(
    "[Audit] No documents or files deleted"
  );

  return duplicateCount;
}

// ==========================================
// Existing Materials Hash Migration
// ==========================================

export async function backfill(
  db: Db
) {
  if (
    db.databaseName !== "studymate"
  ) {
    throw new Error(
      "Wrong database"
    );
  }

  const items = db.collection(
    "studyMaterials"
  );

  const read = await driveReader();

  let verified = 0;

  let missing = 0;

  let existing = 0;

  console.log(
    "\n========== HASH VERIFICATION =========="
  );

  const cursor = items.find({
    deletedAt: null,

    "source.kind": "file",
  });

  for await (const material of cursor) {
    const sha256 = await read(
      material.source.key,

      material.source.bytes
    );

    const previousHash =
      material.sha256;

    // Existing hash verification

    if (
      typeof previousHash === "string" &&
      validHash.test(previousHash)
    ) {
      if (previousHash !== sha256) {
        throw new Error(
          "Drive content changed for material " +
            material._id
        );
      }

      existing++;

    } else {
      missing++;

      console.warn(
        "[Missing Hash]",
        material.title
      );
    }

    const result =
      await items.updateOne(
        {
          _id: material._id,

          "source.key":
            material.source.key,

          "source.bytes":
            material.source.bytes,

          deletedAt: null,
        },

        {
          $set: {
            sha256,
          },
        }
      );

    if (!result.matchedCount) {
      throw new Error(
        "Material changed. Run migration again."
      );
    }

    verified++;

    console.log(
      "[Verified]",
      verified,
      material.title
    );
  }

  // ========================================
  // Hash Lookup Index
  // ========================================

  await items.createIndex({
    sha256: 1,

    deletedAt: 1,
  });

  // ========================================
  // Reference Unique Index
  // ========================================

  await db
    .collection("studyMaterialRefs")
    .createIndex(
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
    "\n========== MIGRATION RESULT =========="
  );

  console.log(
    "Total verified PDFs:",
    verified
  );

  console.log(
    "Previously valid hashes:",
    existing
  );

  console.log(
    "Missing hashes restored:",
    missing
  );

  // ========================================
  // Run Duplicate Audit
  // ========================================

  await auditDuplicates(db);

  console.log(
    "\n[Migration] Completed successfully"
  );
}

// ==========================================
// Smart Duplicate Detection
// ==========================================

export async function reuse(
  db: Db,

  courseId: ObjectId,

  folderId: string,

  sha256: string,

  bytes: number,

  name: string,

  owner: string,

  id: string
) {
  const items = db.collection(
    "studyMaterials"
  );

  const refs = db.collection(
    "studyMaterialRefs"
  );

  // ========================================
  // Validate Incoming Hash
  // ========================================

  if (!validHash.test(sha256)) {
    throw new Error(
      "Invalid incoming SHA-256"
    );
  }

  // ========================================
  // Automatic Missing Hash Recovery
  // ========================================

  let reader:
    | Awaited<
        ReturnType<typeof driveReader>
      >
    | undefined;

  // Identical files must have identical
  // byte lengths.

  const candidates = items.find({
    deletedAt: null,

    "source.kind": "file",

    "source.bytes": bytes,
  });

  for await (
    const material of candidates
  ) {
    // Existing valid hash

    if (
      typeof material.sha256 === "string" &&
      validHash.test(material.sha256)
    ) {
      continue;
    }

    console.warn(
      "[Dedup] Recovering missing hash",
      String(material._id)
    );

    reader ??= await driveReader();

    const verifiedHash = await reader(
      material.source.key,

      bytes
    );

    const updated =
      await items.updateOne(
        {
          _id: material._id,

          deletedAt: null,

          "source.key":
            material.source.key,

          "source.bytes": bytes,
        },

        {
          $set: {
            sha256: verifiedHash,
          },
        }
      );

    if (!updated.matchedCount) {
      throw new Error(
        "Material changed during verification"
      );
    }

    console.log(
      "[Dedup] Missing hash restored"
    );
  }

  // ========================================
  // Same Folder Duplicate Detection
  // ========================================

  const target = {
    courseId,

    folderId,

    sha256,

    deletedAt: null,
  };

  const existing =
    (await items.findOne(target)) ??
    (await refs.findOne(target));

  if (existing) {
    // Same upload request replay

    if (
      existing.uploadId === id &&
      existing.createdBy === owner
    ) {
      console.log(
        "[Dedup] Previously completed request"
      );

      return {
        id: existing._id,

        action: existing.materialId
          ? "linked"
          : "saved",
      };
    }

    // Existing identical PDF

    console.log(
      "[Dedup] Duplicate prevented",
      String(existing._id)
    );

    return {
      id: existing._id,

      action: "duplicate",
    };
  }

  // ========================================
  // Check Other Courses and Folders
  // ========================================

  const source = await items.findOne({
    sha256,

    deletedAt: null,

    "source.kind": "file",

    "source.bytes": bytes,
  });

  // Completely New PDF

  if (!source) {
    console.log(
      "[Dedup] New PDF confirmed"
    );

    return null;
  }

  // ========================================
  // Verify Existing Drive File
  // ========================================

  const read =
    reader ?? (await driveReader());

  const actualHash = await read(
    source.source.key,

    bytes
  );

  if (actualHash !== sha256) {
    throw new Error(
      "Existing Drive file content changed"
    );
  }

  // ========================================
  // Create Reference
  // ========================================

  const now = new Date();

  const reference =
    await db.client.withSession(
      (session) =>
        session.withTransaction(
          async () => {
            // ==============================
            // Lock active original source
            // ==============================

            const locked =
              await items.updateOne(
                {
                  _id: source._id,

                  deletedAt: null,

                  sha256,

                  "source.key":
                    source.source.key,

                  "source.bytes":
                    bytes,
                },

                {
                  $set: {
                    updatedAt:
                      new Date(
                        Math.max(
                          Date.now(),

                          (
                            source.updatedAt
                              ?.getTime() ?? 0
                          ) + 1
                        )
                      ),
                  },
                },

                { session }
              );

            if (!locked.modifiedCount) {
              throw Error(
                "Source changed. Retry upload."
              );
            }

            // ==============================
            // Create linked material
            // ==============================

            return refs.findOneAndUpdate(
              target,

              {
                $setOnInsert: {
                  ...target,

                  materialId:
                    source._id,

                  bytes,

                  title:
                    name.slice(0, -4),

                  uploadId: id,

                  createdBy: owner,

                  status: "draft",

                  createdAt: now,

                  updatedAt: now,
                },
              },

              {
                upsert: true,

                returnDocument:
                  "after",

                session,
              }
            );
          }
        )
    );

  if (!reference) {
    throw new Error(
      "Reference save failed"
    );
  }

  console.log(
    "[Dedup] Existing Drive file reused"
  );

  return {
    id: reference._id,

    action:
      reference.uploadId === id &&
      reference.createdBy === owner
        ? "linked"
        : "duplicate",
  };
}

// ==========================================
// Include References in Admin Materials
// ==========================================

export async function includeRefs(
  db: Db,

  rows: Document[]
) {
  const courses =
    new Map<string, Document>();

  for (const row of rows) {
    for (const course of row.courses) {
      courses.set(
        String(course._id),

        course
      );
    }
  }

  const cursor = db
    .collection("studyMaterialRefs")
    .find(
      {
        courseId: {
          $in: Array.from(
            courses.values(),

            (course) => course._id
          ),
        },

        deletedAt: null,
      },

      {
        projection: {
          courseId: 1,

          folderId: 1,

          title: 1,

          status: 1,

          bytes: 1,
        },
      }
    )
    .sort({
      createdAt: 1,
    });

  for await (const ref of cursor) {
    const course = courses.get(
      String(ref.courseId)
    );

    course?.items.unshift(ref);
  }

  return rows;
}