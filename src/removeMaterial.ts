import {
  ObjectId,
  type Db,
} from "mongodb";

import type {
  RequestHandler,
} from "express";

// ==========================================
// Reference-safe Soft Delete
// ==========================================

export function removeMaterial(
  db: Db
): RequestHandler {
  return async (req, res) => {
    const id = String(
      req.params.id
    );

    const {
      title,
      status,
    } = req.body ?? {};

    // ======================================
    // Request validation
    // ======================================

    if (
      !/^[a-f0-9]{24}$/i.test(id) ||

      typeof title !== "string" ||

      ![
        "draft",
        "published",
      ].includes(status)
    ) {
      res.status(400).json({
        error: "Invalid request.",
      });

      return;
    }

    const key = {
      _id: new ObjectId(id),

      deletedAt: null,
    };

    const refs = db.collection(
      "studyMaterialRefs"
    );

    const items = db.collection(
      "studyMaterials"
    );

    // ======================================
    // MongoDB Transaction
    // ======================================

    const result =
      await db.client.withSession(
        (session) =>
          session.withTransaction(
            async () => {
              // ============================
              // Find linked material
              // ============================

              const ref =
                await refs.findOne(
                  key,
                  { session }
                );

              // ============================
              // Find original material
              // ============================

              const file =
                await items.findOne(
                  {
                    ...key,

                    "source.kind":
                      "file",
                  },
                  { session }
                );

              if (file && ref) {
                return "ambiguous";
              }

              const entry =
                ref ?? file;

              if (!entry) {
                return "missing";
              }

              // ============================
              // Stale request protection
              // ============================

              if (
                entry.status !== status ||
                entry.title !== title
              ) {
                return "changed";
              }

              // ============================
              // Protect active references
              // ============================

              if (file) {
                const linked =
                  await refs.findOne(
                    {
                      materialId: {
                        $in: [
                          file._id,

                          String(
                            file._id
                          ),
                        ],
                      },

                      deletedAt: null,
                    },

                    { session }
                  );

                if (linked) {
                  return "linked";
                }
              }

              // ============================
              // Soft delete
              // ============================

              const now = new Date();

              const collection =
                ref ? refs : items;

              const write =
                await collection.updateOne(
                  {
                    ...key,

                    title,

                    status,

                    courseId:
                      entry.courseId,

                    folderId:
                      entry.folderId,
                  },

                  {
                    $set: {
                      deletedAt: now,

                      updatedAt: now,

                      status: "draft",
                    },
                  },

                  { session }
                );

              return write.modifiedCount === 1
                ? "ok"
                : "changed";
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

    // ======================================
    // Successful removal
    // ======================================

    if (result === "ok") {
      res.json({
        id,

        removed: true,
      });

      return;
    }

    // ======================================
    // Original PDF still in use
    // ======================================

    if (result === "linked") {
      res.status(409).json({
        error:
          "Other folders use this PDF. The original was kept. You can unpublish it instead.",
      });

      return;
    }

    // ======================================
    // Missing or changed material
    // ======================================

    res.status(
      result === "missing"
        ? 404
        : 409
    ).json({
      error:
        "Material unavailable or changed. Refresh the list.",
    });
  };
}
