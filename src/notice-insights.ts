import type {
  Router,
  Request,
} from "express";

import {
  ObjectId,
  type Db,
  type Document,
} from "mongodb";

type Receipt = {
  _id: string;
  user: ObjectId;
  notice: ObjectId;
  version: number;
  at: Date;
  bulk: boolean;
};

type Options = () => Promise<
  {
    batch: string;
    courses: {
      id: string;
      label: string;
    }[];
  }[]
>;

function key(notice: Document) {
  return String(notice._id) + ":" + notice.version;
}

// ======================================================
// SEARCH AND FILTER
// ======================================================

export function searchFilter(
  req: Request,
  scope: Document,
) {
  const query = req.query;

  const parts: Document[] = [scope];

  const text = String(query.q ?? "")
    .trim()
    .slice(0, 100);

  if (text) {
    const escaped = text.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    );

    const pattern = new RegExp(escaped, "i");

    parts.push({
      $or: [
        { title: pattern },
        { body: pattern },
      ],
    });
  }

  for (const field of [
    "category",
    "priority",
    "audience",
  ]) {
    if (
      typeof query[field] === "string" &&
      query[field]
    ) {
      parts.push({
        [field]: query[field],
      });
    }
  }

  if (query.pin === "1") {
    parts.push({
      pinned: true,
    });
  }

  const dateField =
    query.view === "draft" &&
    req.baseUrl.includes("/admin/")
      ? "updatedAt"
      : "publishAt";

  for (const field of ["from", "to"]) {
    if (!query[field]) continue;

    const day = String(query[field]);

    const milliseconds = Date.parse(
      day + "T00:00:00+06:00",
    );

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(milliseconds)
    ) {
      return {
        _id: {
          $exists: false,
        },
      };
    }

    parts.push({
      [dateField]:
        field === "from"
          ? {
              $gte: new Date(milliseconds),
            }
          : {
              $lt: new Date(
                milliseconds + 86400000,
              ),
            },
    });
  }

  return {
    $and: parts,
  };
}

// ======================================================
// NOTICE INSIGHTS
// ======================================================

export function insights(
  router: Router,
  db: Db,
  admin: boolean,
  visible: (
    id: ObjectId,
  ) => Promise<Document>,
  options: Options,
) {
  const notices = db.collection("notices");

  const reads =
    db.collection<Receipt>("noticeReads");

  let ready: Promise<unknown> | undefined;

  // ====================================================
  // DATABASE INDEXES
  // ====================================================

  router.use((_req, _res, next) => {
    ready ??= Promise.all([
      reads.createIndex({
        user: 1,
      }),

      reads.createIndex({
        notice: 1,
        version: 1,
      }),
    ]);

    void ready.then(
      () => next(),

      (error) => {
        ready = undefined;
        next(error);
      },
    );
  });

  // ====================================================
  // OPTIMIZED READ SUMMARY
  // ====================================================

  async function summary(
    user: ObjectId,
    scope: Document,
  ) {
    const rows = await notices
      .find(scope, {
        projection: {
          version: 1,
          audience: 1,
        },
      })
      .toArray();

    const ids = rows.map(
      (row) =>
        String(user) + ":" + key(row),
    );

    const receipts = ids.length
      ? await reads
          .find(
            {
              user,

              _id: {
                $in: ids,
              },
            },
            {
              projection: {
                _id: 1,
              },
            },
          )
          .toArray()
      : [];

    const seen = new Set(
      receipts.map(
        (receipt) => receipt._id,
      ),
    );

    const unread = rows.filter(
      (notice) =>
        !seen.has(
          String(user) +
            ":" +
            key(notice),
        ),
    );

    return {
      unread,
      seen,
      rows,
    };
  }

  // ====================================================
  // STUDENT ROUTES
  // ====================================================

  if (!admin) {
    // --------------------------------------------------
    // UNREAD NOTICE COUNT
    // --------------------------------------------------

    router.get(
      "/unread",
      async (_req, res, next) => {
        try {
          const id: ObjectId =
            res.locals.user._id;

          const scope = await visible(id);

          const { unread } =
            await summary(id, scope);

          res.json({
            count: unread.length,
          });
        } catch (error) {
          next(error);
        }
      },
    );

    // --------------------------------------------------
    // MARK AS READ AND MARK ALL AS READ
    // --------------------------------------------------

    router.post(
      "/read",
      async (req, res, next) => {
        try {
          const user: ObjectId =
            res.locals.user._id;

          const {
            id,
            version,
            all,
          } = req.body ?? {};

          const bulk = all === true;

          if (
            !bulk &&
            (
              typeof id !== "string" ||
              !/^[a-f0-9]{24}$/i.test(id) ||
              !Number.isSafeInteger(version) ||
              version < 1
            )
          ) {
            res.status(400).json({
              error: "Invalid notice.",
            });

            return;
          }

          const scope = await visible(user);

          // Only unread notices are included
          // during Mark All as Read.

          const rows = bulk
            ? (
                await summary(
                  user,
                  scope,
                )
              ).unread
            : await notices
                .find(
                  {
                    ...scope,
                    _id: new ObjectId(id),
                    version,
                  },
                  {
                    projection: {
                      version: 1,
                    },
                  },
                )
                .toArray();

          if (!bulk && !rows.length) {
            res.status(404).json({
              error: "Notice unavailable.",
            });

            return;
          }

          const at = new Date();

          if (rows.length) {
            await reads.bulkWrite(
              rows.map((notice) => ({
                updateOne: {
                  filter: {
                    _id:
                      String(user) +
                      ":" +
                      key(notice),
                  },

                  update: {
                    $setOnInsert: {
                      user,

                      notice: notice._id,

                      version:
                        notice.version,

                      at,

                      bulk,
                    },
                  },

                  upsert: true,
                },
              })),
              {
                ordered: false,
              },
            );
          }

          res.json({
            ok: true,
          });
        } catch (error) {
          next(error);
        }
      },
    );
  } else {
    // ==================================================
    // ADMIN ROUTES
    // ==================================================

    // --------------------------------------------------
    // READ REPORT AND ACTIVITY HISTORY
    // --------------------------------------------------

    router.get(
      "/:id/report",
      async (req, res, next) => {
        try {
          if (
            !/^[a-f0-9]{24}$/i.test(
              req.params.id,
            )
          ) {
            res.status(400).json({
              error: "Invalid notice ID.",
            });

            return;
          }

          const notice = new ObjectId(
            req.params.id,
          );

          const row = await notices.findOne(
            {
              _id: notice,
              deletedAt: null,
            },
            {
              projection: {
                version: 1,
                status: 1,
                audience: 1,
                activity: 1,
                createdAt: 1,
                publishAt: 1,
                expiresAt: 1,
              },
            },
          );

          if (!row) {
            res.status(404).json({
              error: "Notice unavailable.",
            });

            return;
          }

          const now = new Date();

          // ============================================
          // ACTIVITY HISTORY
          // ============================================

          const events = Object.values(
            row.activity ?? {},
          ) as Document[];

          if (row.createdAt) {
            events.push({
              action: "Created",
              at: row.createdAt,
            });
          }

          const release =
            row.activity?.[
              "v" + row.version
            ];

          // Prevent duplicate history entries
          // when Publish Now was used.

          if (
            row.status === "released" &&
            row.publishAt &&
            row.publishAt <= now &&
            release?.action !== "Published"
          ) {
            events.push({
              action: "Publication time",
              at: row.publishAt,
            });
          }

          if (
            row.status === "released" &&
            row.expiresAt &&
            row.expiresAt <= now
          ) {
            events.push({
              action: "Expired",
              at: row.expiresAt,
            });
          }

          events.sort(
            (a, b) =>
              +b.at - +a.at,
          );

          // ============================================
          // NOTICE CURRENT STATE
          // ============================================

          const live =
            row.status === "released" &&
            row.publishAt <= now &&
            (
              !row.expiresAt ||
              row.expiresAt > now
            );

          const version =
            row.status === "archived"
              ? row.version - 1
              : row.version;

          // ============================================
          // READ RECEIPTS
          // ============================================

          const receipts = await reads
            .find({
              notice,
              version,
            })
            .toArray();

          const seen = new Map(
            receipts.map((item) => [
              String(item.user),
              item,
            ]),
          );

          const ids = new Set(
            receipts.map(
              (item) =>
                String(item.user),
            ),
          );

          const eligible =
            new Set<string>();

          // ============================================
          // ELIGIBLE STUDENTS
          // ============================================

          if (live) {
            const terms = await options();

            const batches = terms
              .filter(
                (term) =>
                  row.audience ===
                    "batch:" + term.batch ||
                  term.courses.some(
                    (course) =>
                      course.id ===
                      row.audience,
                  ),
              )
              .map(
                (term) => term.batch,
              );

            const members =
              row.audience === "all"
                ? null
                : await db
                    .collection(
                      "noticeAccess",
                    )
                    .find(
                      {
                        batch: {
                          $in: batches,
                        },

                        ...(
                          String(
                            row.audience,
                          ).startsWith(
                            "course:",
                          )
                            ? {
                                courses:
                                  row.audience,
                              }
                            : {}
                        ),
                      },
                      {
                        projection: {
                          _id: 1,
                        },
                      },
                    )
                    .toArray();

            const students = await db
              .collection("users")
              .find(
                {
                  role: "student",
                  status: "approved",

                  ...(members
                    ? {
                        _id: {
                          $in: members.map(
                            (item) =>
                              item._id,
                          ),
                        },
                      }
                    : {}),
                },
                {
                  projection: {
                    _id: 1,
                  },
                },
              )
              .toArray();

            for (const student of students) {
              eligible.add(
                String(student._id),
              );

              ids.add(
                String(student._id),
              );
            }
          }

          // ============================================
          // STUDENT INFORMATION
          // ============================================

          const people = await db
            .collection("users")
            .find(
              {
                _id: {
                  $in: [...ids].map(
                    (id) =>
                      new ObjectId(id),
                  ),
                },
              },
              {
                projection: {
                  name: 1,
                  studentId: 1,
                },
              },
            )
            .sort({
              studentId: 1,
            })
            .toArray();

          // ============================================
          // REPORT ROWS
          // ============================================

          const rows = people.map(
            (student) => {
              const id = String(
                student._id,
              );

              const receipt =
                seen.get(id);

              return {
                name: student.name,

                studentId:
                  student.studentId,

                at: receipt?.at,

                bulk: receipt?.bulk,

                current:
                  eligible.has(id),
              };
            },
          );

          // ============================================
          // FINAL REPORT RESPONSE
          // ============================================

          res.json({
            events,

            live,

            rows,

            total: eligible.size,

            read: [...eligible].filter(
              (id) => seen.has(id),
            ).length,

            recorded: receipts.length,
          });
        } catch (error) {
          next(error);
        }
      },
    );
  }

  return summary;
}