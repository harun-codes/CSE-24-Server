import { broadcast } from "./device.js";
import {
  ObjectId,
  type Db,
} from "mongodb";

import type {
  RequestHandler,
} from "express";

import {
  driveReader,
  validHash,
} from "./dedup.js";

// ==========================================
// Publish / Unpublish
// ==========================================

export function materialStatus(
  db: Db
): RequestHandler {
  return async (req, res) => {
    // ======================================
    // Error response
    // ======================================

    const fail = (
      code: number,
      message: string
    ) => {
      res.status(code).json({
        error: message,
      });
    };

    // ======================================
    // Read request
    // ======================================

    const id = String(
      req.params.id
    );

    const {
      status,
      previous,
      title,
    } = req.body ?? {};

    const publish =
      status === "published";

    // ======================================
    // Validate request
    // ======================================

    if (
      !/^[a-f0-9]{24}$/i.test(id) ||

      typeof title !== "string" ||

      !(
        (
          publish &&
          previous === "draft"
        ) ||
        (
          status === "draft" &&
          previous === "published"
        )
      )
    ) {
      return fail(
        400,
        "Invalid status change."
      );
    }

    // ======================================
    // Find active material
    // ======================================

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

    const ref = await refs.findOne(
      key
    );

    const entry =
      ref ??
      await items.findOne({
        ...key,

        "source.kind": "file",
      });

    if (!entry) {
      return fail(
        404,
        "Material unavailable."
      );
    }

    // ======================================
    // Prevent outdated changes
    // ======================================

    if (
      entry.status !== previous ||
      entry.title !== title
    ) {
      return fail(
        412,
        "Material changed. Refresh the list."
      );
    }

    // ======================================
    // Publish verification
    // ======================================

    if (publish) {
      // ====================================
      // Course and folder
      // ====================================

      const course = await db
        .collection("academicCourses")
        .findOne({
          _id: entry.courseId,

          status: "published",

          folders: {
            $elemMatch: {
              id: entry.folderId,

              archived: false,
            },
          },
        });

      // ====================================
      // Active semester
      // ====================================

      if (
        !course ||

        !(await db
          .collection(
            "academicSemesters"
          )
          .findOne({
            _id: course.semesterId,

            batch: "CSE 24",

            status: "active",
          }))
      ) {
        return fail(
          409,
          "Check that the semester is active, the course published and the folder available."
        );
      }

      // ====================================
      // Linked material verification
      // ====================================

      if (
        ref &&
        !(ref.materialId instanceof ObjectId)
      ) {
        return fail(
          409,
          "Invalid linked material."
        );
      }

      const file = ref
        ? await items.findOne({
            _id: ref.materialId,

            deletedAt: null,

            "source.kind": "file",

            status: {
              $in: [
                "draft",
                "published",
              ],
            },
          })
        : entry;

      // ====================================
      // File integrity verification
      // ====================================

      if (
        !file ||

        !file.source?.key ||

        !Number.isSafeInteger(
          file.source.bytes
        ) ||

        file.source.bytes < 1 ||

        typeof file.sha256 !==
          "string" ||

        !validHash.test(
          file.sha256
        ) ||

        (
          ref &&
          (
            ref.bytes !==
              file.source.bytes ||

            ref.sha256 !==
              file.sha256
          )
        )
      ) {
        return fail(
          409,
          "Verify the original PDF and its checksum first."
        );
      }

      // ====================================
      // Google Drive verification
      // ====================================

      try {
        const verify =
          await driveReader();

        const actualHash =
          await verify(
            file.source.key,

            file.source.bytes
          );

        if (
          actualHash !== file.sha256
        ) {
          return fail(
            409,
            "PDF content has changed."
          );
        }

      } catch {
        return fail(
          502,
          "Could not verify the private Drive PDF. Check file access and retry."
        );
      }
    }

    // ======================================
    // Atomic status update
    // ======================================

    const collection = ref
      ? refs
      : items;

    const result =
      await collection.updateOne(
        {
          ...key,

          title,

          status: previous,

          courseId:
            entry.courseId,

          folderId:
            entry.folderId,

          updatedAt:
            entry.updatedAt ?? null,

          ...(
            ref
              ? {
                  materialId:
                    ref.materialId,
                }
              : {
                  "source.kind":
                    "file",
                }
          ),
        },

        {
          $set: {
            status, digestAt: publish ? new Date() : null,

            updatedAt:
              new Date(),
          },
        }
      );

    if (!result.matchedCount) {
      return fail(
        412,
        "Material changed. Refresh the list."
      );
    }

    // ======================================
    // Success
    // ======================================

    if (publish) {
      void broadcast(db).catch(() =>
        console.warn(
          "Push delivery failed"
        )
      );
    }

    res.json({
      id,
      status,
    });
  };
}
