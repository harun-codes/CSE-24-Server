import {
  ObjectId,
  type Db,
} from "mongodb";

import type {
  RequestHandler,
} from "express";

// ==========================================
// Rename Material
// ==========================================

export function renameMaterial(
  db: Db
): RequestHandler {
  return async (req, res) => {
    const id = String(
      req.params.id
    );

    const {
      title,
      previous,
    } = req.body ?? {};

    function fail(code: number) {
      res.status(code).json({
        error: "Rename failed",
      });
    }

    // ======================================
    // Validate request
    // ======================================

    if (
      !/^[a-f0-9]{24}$/i.test(id) ||
      typeof previous !== "string" ||
      typeof title !== "string"
    ) {
      return fail(400);
    }

    // ======================================
    // Normalize title
    // ======================================

    const name = title
      .trim()
      .replace(/\.pdf$/i, "")
      .trim();

    if (
      !name ||
      [...name].length > 180 ||
      /[\/\\\x00-\x1f\x7f]/u.test(name)
    ) {
      return fail(400);
    }

    // ======================================
    // Active material filter
    // ======================================

    const filter = {
      _id: new ObjectId(id),

      deletedAt: null,

      status: {
        $in: [
          "draft",
          "published",
        ],
      },
    };

    const refs = db.collection(
      "studyMaterialRefs"
    );

    const items = db.collection(
      "studyMaterials"
    );

    // ======================================
    // Resolve original or linked material
    // ======================================

    const ref = await refs.findOne(
      filter
    );

    const collection = ref
      ? refs
      : items;

    const entry =
      ref ??
      await items.findOne({
        ...filter,

        "source.kind": "file",
      });

    if (!entry) {
      return fail(404);
    }

    // ======================================
    // Verify course and folder
    // ======================================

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

    // ======================================
    // Atomic title update
    // ======================================

    const result =
      await collection.updateOne(
        {
          ...filter,

          courseId:
            entry.courseId,

          folderId:
            entry.folderId,

          title:
            previous,
        },

        {
          $set: {
            title: name,

            updatedAt:
              new Date(),
          },
        }
      );

    // Another admin may have renamed it

    if (!result.matchedCount) {
      return fail(412);
    }

    // ======================================
    // Success response
    // ======================================

    res.json({
      id,

      title: name,
    });
  };
}
