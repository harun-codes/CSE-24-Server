import {
  Router,
  json,
  type RequestHandler,
} from "express";

import {
  ObjectId,
  type Db,
} from "mongodb";

// ==========================================
// DEFAULT WEBSITE SETTINGS
// ==========================================

const defaults = {
  name: "StudyMate",

  university: "HSTU",

  department: "CSE",

  batch: "CSE 24",

  logo: "",

  theme: "system",

  registration: true,

  maintenance: false,

  version: 0,
};

type Site = typeof defaults;

type FileInfo = {
  _id: string;
  title: string;
  path: string;
  location: string;
};

const zone = "Asia/Dhaka";

// ==========================================
// BANGLADESH MONTH
// ==========================================

const month = (date: Date) =>
  new Date(
    date.getTime() + 21600000,
  )
    .toISOString()
    .slice(0, 7);

// ==========================================
// ADMIN HUB
// ==========================================

export function adminHub(
  db: Db,
  admin: RequestHandler,
  thumbnail: (
    value: unknown,
  ) => Promise<string>,
) {
  const router = Router();

  const config = db.collection<
    Site & { _id: string }
  >("siteConfig");

  const log =
    db.collection("adminEvents");

  const downloads =
    db.collection("pdfDownloadMonths");

  // ========================================
  // LOAD SETTINGS
  // ========================================

  async function settings() {
    const document =
      await config.findOne({
        _id: "main",
      });

    if (!document) {
      return { ...defaults };
    }

    const {
      _id,
      ...values
    } = document;

    return values;
  }

  // ========================================
  // ADMIN ACTIVITY LOG
  // ========================================

  const audit: RequestHandler = (
    req,
    res,
    next,
  ) => {
    const path = req.originalUrl
      .split("?")[0]
      .toLowerCase();

    const method = req.method;

    if (
      ![
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
      ].includes(method)
    ) {
      return next();
    }

    res.once("finish", () => {
      const user = res.locals.user;

      if (
        user?.role !== "admin" ||
        res.statusCode < 200 ||
        res.statusCode >= 300
      ) {
        return;
      }

      const area = path.includes("/exam")
        ? "Exams"
        : path.includes("/notice")
          ? "Notices & assignments"
          : path.includes("/question-bank")
            ? "Question bank"
            : path.includes("/academic-documents")
              ? "Routine & calendar"
              : path.includes("/student")
                ? "Students"
                : path.includes("/material")
                  ? "Materials"
                  : path.includes("/academic") ||
                      path.includes("/course")
                    ? "Courses"
                    : path.includes("/admin/site")
                      ? "Settings"
                      : "";

      if (!area) return;

      const data = req.body;

      const hint =
        data?.action ??
        data?.status ??
        path.split("/").pop();

      const action =
        typeof hint === "string" &&
        /^(approve[d]?|suspend(ed)?|reject(ed)?|reactivate|publish(ed)?|archive[d]?|restore|draft|cancel|rename|delete|upload|complete|move|create|update|replace|finalize|commit)$/i.test(
          hint,
        )
          ? hint
          : method === "DELETE"
            ? "Delete"
            : method === "POST"
              ? "Submit"
              : "Update";

      void log
        .insertOne({
          at: new Date(),

          actor:
            user.name || "Admin",

          area,

          action,

          method,
        })
        .catch(() => {
          console.warn(
            "Activity log write failed",
          );
        });
    });

    next();
  };

  router.use(audit);

  // ========================================
  // WEBSITE SETTINGS
  // ========================================

  router.get(
    "/api/site",

    async (_req, res, next) => {
      try {
        res
          .set(
            "Cache-Control",
            "no-store",
          )
          .json(await settings());
      } catch (error) {
        next(error);
      }
    },
  );

  // ========================================
  // UPDATE WEBSITE SETTINGS
  // ========================================

  router.patch(
    "/api/admin/site",

    admin,

    json({
      limit: "4mb",
    }),

    async (req, res, next) => {
      try {
        const body = req.body ?? {};

        const old = await settings();

        const bad = (error: string) => {
          res.status(400).json({
            error,
          });
        };

        if (
          old.version !== body.version
        ) {
          res.status(409).json({
            error:
              "Settings changed. Reload first.",
          });

          return;
        }

        if (
          ![
            body.name,
            body.university,
            body.department,
            body.batch,
          ].every(
            (value) =>
              typeof value === "string" &&
              value.trim() &&
              value.length <= 100,
          ) ||

          ![
            "system",
            "light",
            "dark",
          ].includes(body.theme) ||

          typeof body.registration !==
            "boolean" ||

          typeof body.maintenance !==
            "boolean" ||

          typeof body.logo !== "string"
        ) {
          return bad(
            "Invalid settings.",
          );
        }

        let logo = body.logo;

        if (
          logo &&
          logo !== old.logo
        ) {
          try {
            logo = await thumbnail(
              logo,
            );
          } catch {
            return bad(
              "Invalid logo. Use PNG, JPG or WebP up to 3 MB.",
            );
          }
        }

        const values: Site = {
          name: body.name.trim(),

          university:
            body.university.trim(),

          department:
            body.department.trim(),

          batch: body.batch.trim(),

          logo,

          theme: body.theme,

          registration:
            body.registration,

          maintenance:
            body.maintenance,

          version: old.version + 1,
        };

        const result =
          await config.updateOne(
            {
              _id: "main",

              version:
                old.version,
            },
            {
              $set: values,
            },
            {
              upsert:
                old.version === 0,
            },
          );

        if (
          !result.matchedCount &&
          !result.upsertedCount
        ) {
          res.status(409).json({
            error:
              "Settings changed. Reload first.",
          });

          return;
        }

        res.json(values);
      } catch (error) {
        if (
          (error as { code?: number })
            ?.code === 11000
        ) {
          res.status(409).json({
            error:
              "Settings changed. Reload first.",
          });

          return;
        }

        next(error);
      }
    },
  );

  // ========================================
  // ANALYTICS AND DATABASE INDEXES
  // ========================================

  let ready:
    | Promise<unknown>
    | undefined;

  router.get(
    "/api/admin/insights",

    admin,

    async (req, res, next) => {
      try {
        ready ??= Promise.all([
          log.createIndex({
            at: -1,
            _id: -1,
          }),

          downloads.createIndex({
            month: 1,
          }),
        ]).catch((error) => {
          ready = undefined;

          throw error;
        });

        await ready;

        res.set(
          "Cache-Control",
          "private, no-store",
        );

        // ==================================
        // ACTIVITY LOG HISTORY
        // ==================================

        if (req.query.log === "1") {
          const page = Number(
            req.query.page ?? 1,
          );

          if (
            !Number.isSafeInteger(page) ||
            page < 1 ||
            page > 100000
          ) {
            res.status(400).json({
              error: "Invalid page.",
            });

            return;
          }

          const rows = await log
            .find()
            .sort({
              at: -1,
              _id: -1,
            })
            .skip((page - 1) * 20)
            .limit(21)
            .toArray();

          res.json({
            rows: rows.slice(0, 20),

            more: rows.length > 20,
          });

          return;
        }

        // ==================================
        // LAST SIX MONTHS
        // ==================================

        const now = new Date();

        const start = new Date(
          month(now) +
            "-01T00:00:00Z",
        );

        start.setUTCMonth(
          start.getUTCMonth() - 5,
        );

        const since = new Date(
          start.getTime() - 21600000,
        );

        const months = Array.from(
          { length: 6 },

          (_, index) => {
            const date = new Date(start);

            date.setUTCMonth(
              date.getUTCMonth() + index,
            );

            return date
              .toISOString()
              .slice(0, 7);
          },
        );

        const users =
          db.collection("users");

        const files =
          db.collection("studyMaterials");

        // ==================================
        // MONTHLY AGGREGATION
        // ==================================

        function monthly(
          name: string,

          extra: Record<
            string,
            unknown
          > = {},
        ) {
          return db
            .collection(name)
            .aggregate([
              {
                $match: {
                  ...extra,

                  createdAt: {
                    $gte: since,
                    $lte: now,
                  },
                },
              },

              {
                $group: {
                  _id: {
                    $dateToString: {
                      format: "%Y-%m",

                      date: "$createdAt",

                      timezone: zone,
                    },
                  },

                  n: {
                    $sum: 1,
                  },
                },
              },
            ])
            .toArray();
        }

        // ==================================
        // LOAD STATISTICS
        // ==================================

        const [
          students,
          approved,
          pending,
          courses,
          materials,
          notices,
          questions,
          joins,
          uploads,
          stats,
        ] = await Promise.all([
          users.countDocuments({
            role: "student",
          }),

          users.countDocuments({
            role: "student",
            status: "approved",
          }),

          users.countDocuments({
            role: "student",
            status: "pending",
          }),

          db.collection(
            "academicCourses",
          ).countDocuments({
            deletedAt: null,

            status: {
              $in: [
                "published",
                "draft",
              ],
            },
          }),

          files.countDocuments({
            deletedAt: null,

            status: {
              $in: [
                "draft",
                "published",
              ],
            },
          }),

          // Notices / Assignments / Exams

          db.collection("notices")
            .aggregate([
              {
                $match: {
                  deletedAt: null,
                },
              },

              {
                $group: {
                  _id: {
                    $cond: [
                      {
                        $in: [
                          "$category",
                          [
                            "Exam",
                            "Assignment",
                          ],
                        ],
                      },

                      "$category",

                      "Other",
                    ],
                  },

                  n: {
                    $sum: 1,
                  },
                },
              },
            ])
            .toArray(),

          // Previous questions

          db.collection(
            "questionFolders",
          )
            .aggregate([
              {
                $match: {
                  deleted: false,
                },
              },

              {
                $unwind: "$files",
              },

              {
                $match: {
                  "files.deleted": false,
                },
              },

              {
                $count: "n",
              },
            ])
            .toArray(),

          // Monthly students

          monthly("users", {
            role: "student",
          }),

          // Monthly uploads

          monthly("studyMaterials"),

          // Download analytics

          downloads
            .aggregate([
              {
                $facet: {
                  total: [
                    {
                      $group: {
                        _id: null,

                        n: {
                          $sum: "$n",
                        },
                      },
                    },
                  ],

                  byMonth: [
                    {
                      $match: {
                        month: {
                          $in: months,
                        },
                      },
                    },

                    {
                      $group: {
                        _id: "$month",

                        n: {
                          $sum: "$n",
                        },
                      },
                    },
                  ],

                  courses: [
                    {
                      $group: {
                        _id: "$course",

                        n: {
                          $sum: "$n",
                        },
                      },
                    },

                    {
                      $sort: {
                        n: -1,
                        _id: 1,
                      },
                    },
                  ],

                  top: [
                    {
                      $sort: {
                        month: 1,
                      },
                    },

                    {
                      $group: {
                        _id: "$material",

                        title: {
                          $last: "$title",
                        },

                        course: {
                          $last: "$course",
                        },

                        n: {
                          $sum: "$n",
                        },
                      },
                    },

                    {
                      $sort: {
                        n: -1,
                        _id: 1,
                      },
                    },

                    {
                      $limit: 10,
                    },
                  ],
                },
              },
            ])
            .toArray(),
        ]);

        const result = stats[0];

        const count = (
          rows: {
            _id?: unknown;
            n?: number;
          }[],

          id: string,
        ) =>
          rows.find(
            (row) => row._id === id,
          )?.n ?? 0;

        // ==================================
        // RESPONSE
        // ==================================

        res.json({
          totals: {
            Students: students,

            Approved: approved,

            Pending: pending,

            Courses: courses,

            Materials: materials,

            "PDF downloads":
              result.total[0]?.n ?? 0,

            Notices:
              count(notices, "Other"),

            Assignments:
              count(notices, "Assignment"),

            Exams:
              count(notices, "Exam"),

            Questions:
              questions[0]?.n ?? 0,
          },

          months: months.map((item) => ({
            month: item,

            students:
              count(joins, item),

            uploads:
              count(uploads, item),

            downloads:
              count(
                result.byMonth,
                item,
              ),
          })),

          courses: result.courses,

          top: result.top,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return {
    router,
    settings,
  };
}

// ==========================================
// STUDENT PDF DOWNLOAD COUNTER
// ==========================================

export function downloadCounter(
  db: Db,

  visible: (
    ids: ObjectId[],
  ) => Promise<FileInfo[]>,
): RequestHandler {
  return async (req, res, next) => {
    try {
      const user = res.locals.user;

      if (
        user?.role !== "student" ||
        user.status !== "approved" ||
        !(user._id instanceof ObjectId)
      ) {
        res.sendStatus(403);

        return;
      }

      const id = req.body?.id;

      if (
        typeof id !== "string" ||
        !/^[a-f0-9]{24}$/.test(id)
      ) {
        res.sendStatus(400);

        return;
      }

      const [file] = await visible([
        new ObjectId(id),
      ]);

      if (!file) {
        res.sendStatus(404);

        return;
      }

      const currentMonth =
        month(new Date());

      const collection = db.collection<{
        _id: string;
        n: number;
        month: string;
        material: string;
        course: string;
        title: string;
      }>("pdfDownloadMonths");

      await collection.updateOne(
        {
          _id:
            currentMonth +
            ":" +
            id,
        },

        {
          $inc: {
            n: 1,
          },

          $set: {
            month: currentMonth,

            material: id,

            course:
              file.location.split(
                " / ",
              )[0],

            title: file.title,
          },
        },

        {
          upsert: true,
        },
      );

      res.json({
        ok: true,
      });
    } catch (error) {
      next(error);
    }
  };
}