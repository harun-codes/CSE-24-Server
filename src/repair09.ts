import {
  MongoClient,
  ObjectId,
} from "mongodb";

// ==========================================
// Confirmed duplicate documents
// ==========================================

const pairs = [
  [
    "6b30e776cccac8d4bb5c2009",
    "6b30ee6a08b509277f6aae7a",
    "CSE 259 Lecture#06 AC based CPU",
    577596,
  ],
  [
    "6b30e77dcccac8d4bb5c200a",
    "6b30ee7408b509277f6aae7b",
    "CSE 259 Lecture#07 Addressing Modes",
    354664,
  ],
] as const;

// ==========================================
// Environment validation
// ==========================================

const uri = process.env.MONGODB_URI?.trim();

if (
  !uri ||
  process.env.MONGODB_DB !== "studymate"
) {
  throw Error("Check MongoDB settings");
}

// ==========================================
// Preview / Apply mode
// ==========================================

const apply =
  process.argv[2] === "--apply" &&
  process.argv.length === 3;

const client = new MongoClient(uri);

const db = client.db("studymate");

const items = db.collection(
  "studyMaterials"
);

const refs = db.collection(
  "studyMaterialRefs"
);

// ==========================================
// Duplicate repair
// ==========================================

try {
  await client.connect();

  await client.withSession((session) =>
    session.withTransaction(
      async () => {
        const ids: ObjectId[] = [];

        for (
          const [
            first,
            extra,
            title,
            bytes,
          ] of pairs
        ) {
          const filter = {
            title,
            status: "draft",
            deletedAt: null,
            "source.kind": "file",
            "source.bytes": bytes,
          };

          // ==================================
          // Verify original
          // ==================================

          const a = await items.findOne(
            {
              ...filter,
              _id: new ObjectId(first),
            },
            { session }
          );

          if (
            !a ||
            !a.courseId ||
            !a.folderId ||
            !a.source.key ||
            typeof a.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(a.sha256)
          ) {
            throw Error(
              "Check original " + title
            );
          }

          // ==================================
          // Verify duplicate
          // ==================================

          const b = await items.findOne(
            {
              ...filter,
              _id: new ObjectId(extra),

              courseId: a.courseId,

              folderId: a.folderId,

              sha256: a.sha256,
            },
            { session }
          );

          if (!b || !b.source.key) {
            throw Error(
              "Check duplicate " + title
            );
          }

          // ==================================
          // Check active references
          // ==================================

          const reference =
            await refs.findOne(
              {
                materialId: {
                  $in: [b._id, extra],
                },
                deletedAt: null,
              },
              { session }
            );

          if (reference) {
            throw Error(
              "Active reference " + title
            );
          }

          console.log(
            title,
            "KEEP",
            first,
            "ARCHIVE",
            extra
          );

          ids.push(b._id);
        }

        // ==================================
        // Preview mode
        // ==================================

        if (!apply) return;

        // ==================================
        // Soft delete duplicates
        // ==================================

        const now = new Date();

        const result =
          await items.updateMany(
            {
              _id: {
                $in: ids,
              },
              deletedAt: null,
              status: "draft",
            },
            {
              $set: {
                deletedAt: now,
                updatedAt: now,
              },
            },
            { session }
          );

        if (result.modifiedCount !== 2) {
          throw Error(
            "Unexpected count"
          );
        }
      },
      {
        readConcern: {
          level: "snapshot",
        },
        writeConcern: {
          w: "majority",
        },
      }
    )
  );

  // ========================================
  // Unique index
  // ========================================

  if (apply) {
    console.log(
      "Archived 2 drafts. Creating index..."
    );

    await items.createIndex(
      {
        courseId: 1,
        folderId: 1,
        sha256: 1,
      },
      {
        unique: true,

        partialFilterExpression: {
          deletedAt: null,

          sha256: {
            $type: "string",
          },
        },
      }
    );

    console.log(
      "Unique index ready"
    );
  } else {
    console.log(
      "Preview only. No changes."
    );
  }
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message
      : "Failed"
  );

  process.exitCode = 1;
} finally {
  await client.close();
}