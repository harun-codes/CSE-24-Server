import {
  ObjectId,
  type Db,
  type Document,
} from "mongodb";

import type {
  RequestHandler,
} from "express";

// ==========================================
// STUDENT COURSE MATERIAL COUNTS
// ==========================================

export function courseCounts(
  db: Db
): RequestHandler {
  return async (req, res) => {
    res.set(
      "Cache-Control",
      "private, no-store"
    );

    // ======================================
    // Student Authorization
    // ======================================

    const user = res.locals.user;

    if (
      !user ||
      user.role !== "student" ||
      user.status !== "approved" ||
      !(user._id instanceof ObjectId)
    ) {
      res.sendStatus(403);
      return;
    }

    // ======================================
    // Validate Semester ID
    // ======================================

    const sid = req.params.sid;

    if (
      typeof sid !== "string" ||
      !/^[a-f0-9]{24}$/i.test(sid)
    ) {
      res.sendStatus(400);
      return;
    }

    const semesterId =
      new ObjectId(sid);

    // ======================================
    // Verify Semester
    // ======================================

    const semester = await db
      .collection("academicSemesters")
      .findOne(
        {
          _id: semesterId,

          batch: "CSE 24",

          status: {
            $in: [
              "active",
              "archived",
            ],
          },
        },
        {
          projection: {
            _id: 1,
          },
        }
      );

    if (!semester) {
      res.sendStatus(404);
      return;
    }

    // ======================================
    // Load Published Courses
    // ======================================

    const courses = await db
      .collection("academicCourses")
      .find(
        {
          semesterId,

          status: "published",
        },
        {
          projection: {
            folders: 1,
          },
        }
      )
      .toArray();

    const counts: Record<
      string,
      number
    > = {};

    const folders =
      new Set<string>();

    // ======================================
    // Collect Available Folders
    // ======================================

    for (const course of courses) {
      counts[String(course._id)] = 0;

      for (
        const folder of
        course.folders ?? []
      ) {
        if (
          folder?.archived === false &&
          typeof folder.id === "string" &&
          /^[a-f0-9]{24}$/.test(folder.id)
        ) {
          folders.add(
            course._id +
              "/" +
              folder.id
          );
        }
      }
    }

    if (!folders.size) {
      res.json(counts);
      return;
    }

    // ======================================
    // Material Collections
    // ======================================

    const files = db.collection(
      "studyMaterials"
    );

    const refs = db.collection(
      "studyMaterialRefs"
    );

    const filter = {
      courseId: {
        $in: courses.map(
          (course) => course._id
        ),
      },

      status: "published",

      deletedAt: null,
    };

    const source = {
      "source.kind": "file",

      "source.key": {
        $type: "string",
        $ne: "",
      },
    };

    const projection = {
      courseId: 1,

      folderId: 1,

      title: 1,

      "source.bytes": 1,
    };

    // ======================================
    // Direct and Linked PDFs
    // ======================================

    const [
      direct,
      links,
    ] = await Promise.all([
      files
        .find(
          {
            ...filter,
            ...source,
          },
          {
            projection,
          }
        )
        .toArray(),

      refs
        .find(
          filter,
          {
            projection: {
              courseId: 1,

              folderId: 1,

              title: 1,

              materialId: 1,

              bytes: 1,

              sha256: 1,
            },
          }
        )
        .toArray(),
    ]);

    // ======================================
    // Resolve Original Files
    // ======================================

    const ids = links
      .map((item) => item.materialId)
      .filter(
        (id): id is ObjectId =>
          id instanceof ObjectId
      );

    const originals = ids.length
      ? await files
          .find(
            {
              _id: {
                $in: ids,
              },

              deletedAt: null,

              status: {
                $in: [
                  "draft",
                  "published",
                ],
              },

              ...source,
            },
            {
              projection: {
                sha256: 1,

                "source.bytes": 1,
              },
            }
          )
          .toArray()
      : [];

    const byId = new Map(
      originals.map((item) => [
        String(item._id),

        item,
      ])
    );

    // ======================================
    // Validate and Count Materials
    // ======================================

    function count(
      row: Document,
      bytes: number
    ) {
      if (
        typeof row.title === "string" &&
        row.title.trim() &&

        Number.isSafeInteger(bytes) &&
        bytes > 0 &&

        typeof row.folderId === "string" &&

        folders.has(
          row.courseId +
            "/" +
            row.folderId
        )
      ) {
        counts[String(row.courseId)]++;
      }
    }

    // Direct PDFs

    for (const row of direct) {
      count(
        row,
        row.source?.bytes
      );
    }

    // Linked PDFs

    for (const row of links) {
      if (
        !(row.materialId instanceof ObjectId)
      ) {
        continue;
      }

      const file = byId.get(
        String(row.materialId)
      );

      if (
        file &&

        typeof row.sha256 === "string" &&

        /^[a-f0-9]{64}$/.test(
          row.sha256
        ) &&

        row.sha256 === file.sha256 &&

        row.bytes === file.source?.bytes
      ) {
        count(
          row,
          row.bytes
        );
      }
    }

    // ======================================
    // Response
    // ======================================

    res.json(counts);
  };
}