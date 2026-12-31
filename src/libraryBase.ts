import { studyMaterials } from "./studyMaterials.js";
import {
  Router,
  json,
  type RequestHandler,
} from "express";

import {
  ObjectId,
  type MongoClient,
} from "mongodb";

import {
  academics,
  type Course,
} from "./academics.js";

// ==========================================
// FOLDER TYPE
// ==========================================

type Folder = {
  id: string;
  name: string;
  archived: boolean;
};

// ==========================================
// LIBRARY ROUTES
// ==========================================

export function library(
  client: MongoClient,
  member: RequestHandler,
  admin: RequestHandler
) {
  const r = Router();

  const db = client.db(
    "studymate"
  );

  const { semesters } =
    academics(db);

  const courses =
    db.collection<
      Course & {
        folders?: Folder[];
      }
    >("academicCourses");

  // ========================================
  // STUDENT SEMESTERS AND COURSES
  // ========================================

  r.get(
    "/api/study/materials/:cid/:fid",

    member,

    studyMaterials(db)
  );

  r.get(
    "/api/study/semesters",

    member,

    async (_, res) => {
      const rows =
        await semesters
          .aggregate([
            {
              $match: {
                batch: "CSE 24",

                status: {
                  $in: [
                    "active",
                    "archived",
                  ],
                },
              },
            },

            {
              $sort: {
                status: 1,
                level: -1,
                semester: -1,
              },
            },

            {
              $lookup: {
                from: "academicCourses",

                localField: "_id",

                foreignField: "semesterId",

                as: "courses",

                pipeline: [
                  {
                    $match: {
                      status: "published",
                    },
                  },

                  {
                    $sort: {
                      code: 1,
                    },
                  },

                  {
                    $project: {
                      code: 1,

                      name: 1,

                      type: 1,

                      credits: 1,

                      weeklyHours: 1,

                      topics: 1,

                      description: 1,

                      teachers: 1,

                      "faculty.name": 1,

                      "faculty.department": 1,

                      "faculty.designation": 1,

                      folders: {
                        $filter: {
                          input: {
                            $ifNull: [
                              "$folders",
                              [],
                            ],
                          },

                          as: "f",

                          cond: {
                            $eq: [
                              "$$f.archived",
                              false,
                            ],
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },

            {
              $project: {
                batch: 1,
                level: 1,
                semester: 1,
                status: 1,
                courses: 1,
              },
            },
          ])
          .toArray();

      res.json(rows);
    }
  );

  // ========================================
  // ADMIN FOLDER MANAGEMENT
  // ========================================

  r.patch(
    "/api/admin/academics/:sid/:cid/folders",

    admin,

    json({
      limit: "8kb",
    }),

    async (req, res) => {
      const {
        sid,
        cid,
      } = req.params;

      const {
        op,
        id,
        name,
        updatedAt,
      } = req.body ?? {};

      const clean =
        typeof name === "string"
          ? name
              .trim()
              .replace(/\s+/g, " ")
          : "";

      // Input validation

      if (
        typeof sid !== "string" ||

        typeof cid !== "string" ||

        !ObjectId.isValid(sid) ||

        !ObjectId.isValid(cid) ||

        ![
          "create",
          "rename",
          "archive",
          "restore",
        ].includes(op) ||

        (
          [
            "create",
            "rename",
          ].includes(op) &&
          (
            !clean ||
            clean.length > 80
          )
        )
      ) {
        res.status(400).json({
          error:
            "Check folder name and action.",
        });

        return;
      }

      const semesterId =
        new ObjectId(sid);

      // ====================================
      // TRANSACTION
      // ====================================

      const result =
        await client.withSession(
          (session) =>
            session.withTransaction(
              async () => {
                const filter = {
                  _id: new ObjectId(cid),

                  semesterId,
                };

                const c =
                  await courses.findOne(
                    filter,
                    {
                      session,
                    }
                  );

                // Course protection

                if (
                  !c ||

                  c.status ===
                    "archived" ||

                  c.updatedAt.toISOString() !==
                    updatedAt
                ) {
                  return "Course changed or locked. Refresh first.";
                }

                const folders =
                  c.folders ?? [];

                // Create folder

                if (
                  op === "create"
                ) {
                  folders.push({
                    id: new ObjectId()
                      .toHexString(),

                    name: clean,

                    archived: false,
                  });
                }

                // Rename, archive and restore

                else {
                  const f =
                    folders.find(
                      (x) =>
                        x.id === id
                    );

                  if (
                    !f ||

                    f.archived !==
                      (op === "restore")
                  ) {
                    return "Refresh folders first.";
                  }

                  if (
                    op === "rename"
                  ) {
                    f.name = clean;
                  } else {
                    f.archived =
                      op === "archive";
                  }
                }

                // Duplicate protection

                const names =
                  folders.map(
                    (f) =>
                      f.name
                        .normalize("NFC")
                        .toLowerCase()
                  );

                if (
                  new Set(names).size !==
                  names.length
                ) {
                  return "Name already used. Check archived folders too.";
                }

                // Semester protection

                const parent =
                  await semesters.updateOne(
                    {
                      _id: semesterId,

                      status: {
                        $in: [
                          "active",
                          "draft",
                        ],
                      },
                    },

                    {
                      $inc: {
                        courseRevision: 1,
                      },
                    },

                    {
                      session,
                    }
                  );

                if (
                  !parent.matchedCount
                ) {
                  return "Semester unavailable or archived.";
                }

                // Save folders

                return courses
                  .findOneAndUpdate(
                    filter,

                    {
                      $set: {
                        folders,

                        updatedAt:
                          new Date(
                            Math.max(
                              Date.now(),

                              c.updatedAt
                                .getTime() + 1
                            )
                          ),
                      },
                    },

                    {
                      session,

                      returnDocument:
                        "after",
                    }
                  );
              }
            )
        );

      // Response

      if (
        typeof result === "string"
      ) {
        res.status(409).json({
          error: result,
        });
      } else {
        res.json(result);
      }
    }
  );


  r.get(
    "/api/admin/academic-summary",

    admin,

    async (_, res) => {
      const [
        students,
        terms,
        groups,
      ] = await Promise.all([
        db.collection("users")
          .countDocuments({
            role: "student",
          }),

        semesters.countDocuments(),

        courses.aggregate([
          {
            $group: {
              _id: "$status",

              count: {
                $sum: 1,
              },

              folders: {
                $sum: {
                  $size: {
                    $ifNull: [
                      "$folders",
                      [],
                    ],
                  },
                },
              },
            },
          },
        ]).toArray(),
      ]);

      const count = (
        status: string
      ) =>
        groups.find(
          (g) =>
            g._id === status
        )?.count ?? 0;

      res.json({
        students,

        terms,

        published:
          count("published"),

        drafts:
          count("draft"),

        archived:
          count("archived"),

        folders:
          groups.reduce(
            (sum, g) =>
              sum + g.folders,
            0
          ),
      });
    }
  );

  return r;
}
// StudyMate 06.13
