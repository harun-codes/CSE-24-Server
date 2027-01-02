import { broadcast } from "./device.js";
import { Router, json, type RequestHandler } from "express";

import { ObjectId, type Db } from "mongodb";

import { insights, searchFilter } from "./notice-insights.js";

import { notifications } from "./notifications.js";

import { refreshNotifications } from "./notification-live.js";

import { examRoutes } from "./exam-routes.js";

// ==========================================
// CONFIGURATION
// ==========================================

const valid = /^[a-f0-9]{24}$/i;

// ==========================================
// NOTICE BOARD ROUTES
// ==========================================

export function noticeBoard(db: Db, admin: boolean) {
  const r = Router();

  const notices = db.collection("notices");

  const access = db.collection("noticeAccess");

  const users = db.collection("users");
  const { options, visible } = noticeScope(db);

  let index: Promise<string> | undefined;

  // ========================================
  // ROLE AND ACCOUNT VALIDATION
  // ========================================

  const guard: RequestHandler = (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");

    const user = res.locals.user;

    if (
      user?.role !== (admin ? "admin" : "student") ||
      user.status !== "approved" ||
      !(user._id instanceof ObjectId)
    ) {
      res.status(403).json({
        error: "Access denied.",
      });

      return;
    }

    // DATABASE INDEX

    index ??= notices.createIndex({
      status: 1,
      deletedAt: 1,
      audience: 1,
      publishAt: 1,
    });

    void index.then(
      () => next(),

      (error) => {
        index = undefined;

        next(error);
      },
    );
  };

  // ======================================================
  // ADMIN EXAM MANAGEMENT
  // ======================================================

  if (admin) {
    r.use(
      "/exams",

      guard,

      json({
        limit: "2mb",
      }),

      examRoutes(db, options),
    );
  }

  r.use(
    guard,

    json({
      limit: "24kb",
    }),
  );

  // ========================================
  // LOAD ACTIVE SEMESTERS AND COURSES
  // ========================================


// STUDENT EXAM NOTICES
// BATCH 13 — PHASE 2
// ======================================================

if (!admin) {
  r.get(
    "/exams",
    async (req, res, next) => {
      try {
        // ==============================================
        // QUERY PARAMETERS
        // ==============================================

        const {
          view = "upcoming",
          page = "1",
        } = req.query;

        // ==============================================
        // VALIDATION
        // ==============================================

        if (
          (
            view !== "upcoming" &&
            view !== "previous"
          ) ||

          typeof page !== "string" ||

          !/^[1-9]\d{0,4}$/.test(page)
        ) {
          res.status(400).json({
            error: "Invalid exam query.",
          });

          return;
        }

        // ==============================================
        // APPROVED STUDENT VISIBILITY
        // ==============================================

        const scope = await visible(
          res.locals.user._id,
        );

        const now = Date.now();

        const past =
          view === "previous";

        const order = past ? -1 : 1;

        // ==============================================
        // EXAM QUERY
        // ==============================================

        const rows = await notices
          .find(
            {
              ...scope,

              category: "Exam",

              "exam.start": {
                $type: "number",
              },

              $and: [
                past
                  ? {
                      $or: [
                        {
                          "exam.start": {
                            $lte: now,
                          },
                        },

                        {
                          "exam.cancelled": true,
                        },
                      ],
                    }
                  : {
                      "exam.start": {
                        $gt: now,
                      },

                      "exam.cancelled": {
                        $ne: true,
                      },
                    },
              ],
            },

            {
              projection: {
                exam: 1,

                version: 1,

                fileCount: 1,
              },
            },
          )

          .sort({
            "exam.start": order,

            _id: order,
          })

          .skip(
            (Number(page) - 1) * 10,
          )

          .limit(11)

          .toArray();

        // ==============================================
        // RESPONSE
        // ==============================================

        res.json({
          rows: rows.slice(0, 10),

          more: rows.length > 10,
        });
      } catch (error) {
        next(error);
      }
    },
  );
}

  // ==========================================
  // Student Notifications and Admin Reminders
  // ==========================================

  r.use("/notifications", notifications(db, visible, admin));

  // ========================================
  // NOTICE SEARCH AND READ RECEIPTS
  // ========================================

  const summary = insights(
    r,

    db,

    admin,

    visible,

    options,
  );

  // ========================================
  // ADMIN ONLY ROUTES
  // ========================================

  if (admin) {
    // ======================================
    // STUDENT ACCESS MANAGEMENT
    // ======================================

    r.post(
      "/access",

      async (req, res, next) => {
        try {
          const data = req.body ?? {};

          const studentId =
            typeof data.studentId === "string" ? data.studentId.trim() : "";

          if (!studentId) {
            res.status(400).json({
              error: "Enter a student ID.",
            });

            return;
          }

          // FIND APPROVED STUDENT

          const matches = await users
            .find(
              {
                studentId,

                role: "student",

                status: "approved",
              },

              {
                projection: {
                  name: 1,
                },
              },
            )

            .limit(2)

            .toArray();

          const user = matches[0];

          if (!user || matches.length !== 1) {
            res.status(404).json({
              error: "Unique approved student not found.",
            });

            return;
          }

          const _id = user._id;

          const terms = await options();

          // ==================================
          // LOOKUP STUDENT
          // ==================================

          if (data.action === "lookup") {
            const saved = await access.findOne({
              _id,
            });

            res.json({
              name: user.name,

              id: String(_id),

              terms,

              batch: saved?.batch ?? "",

              courses: saved?.courses ?? [],
            });

            return;
          }

          // ==================================
          // SAVE STUDENT MEMBERSHIP
          // ==================================

          const { batch, courses } = data;

          const selected = terms.filter((term) => term.batch === batch);

          const ids = new Set(
            selected.flatMap((term) => term.courses.map((course) => course.id)),
          );

          if (
            data.action !== "save" ||
            data.id !== String(_id) ||
            (!selected.length && batch !== "") ||
            !Array.isArray(courses) ||
            !courses.every((course) => ids.has(course))
          ) {
            res.status(400).json({
              error: "Invalid student access.",
            });

            return;
          }

          await access.updateOne(
            {
              _id,
            },

            {
              $set: {
                batch,

                courses: [...new Set(courses)],

                updatedAt: new Date(),

                updatedBy: res.locals.user._id,
              },
            },

            {
              upsert: true,
            },
          );

          refreshNotifications(String(_id));

          res.json({
            ok: true,
          });
        } catch (error) {
          next(error);
        }
      },
    );

    // ======================================
    // PUBLISH, SCHEDULE, ARCHIVE AND RESTORE
    // ======================================

    r.patch(
      "/:id",

      async (req, res, next) => {
        try {
          const data = req.body ?? {};

          const id = req.params.id;

          if (
            !valid.test(id) ||
            !Number.isSafeInteger(data.version) ||
            data.version < 1
          ) {
            res.status(400).json({
              error: "Invalid notice.",
            });

            return;
          }

          const key = {
            _id: new ObjectId(id),

            version: data.version,

            deletedAt: null,
            exam: {
              $exists: false,
            },
          };

          const row = await notices.findOne(
            key,

            {
              projection: {
                audience: 1,
                category: 1,
                status: 1,
              },
            },
          );

          if (!row) {
            res.status(409).json({
              error: "Refresh notices and try again.",
            });

            return;
          }

          const now = new Date();

          let change: Record<string, unknown>;

          // ==================================
          // PUBLISH NOW OR SCHEDULE
          // ==================================

          if (data.action === "publish" && row.status === "draft") {
            const audience = row.audience;

            // VALIDATE CURRENT AUDIENCE

            if (
              audience !== "all" &&
              !(await options()).some(
                (term) =>
                  audience === "batch:" + term.batch ||
                  term.courses.some((course) => course.id === audience),
              )
            ) {
              res.status(400).json({
                error: "Edit the draft and select a valid audience.",
              });

              return;
            }

            const start = data.start === null ? now.getTime() : data.start;

            const end = data.end;

            // DATE VALIDATION

            if (
              !Number.isSafeInteger(start) ||
              start < now.getTime() ||
              start > 8640000000000000 ||
              (end !== null &&
                (!Number.isSafeInteger(end) ||
                  end <= start ||
                  end > 8640000000000000))
            ) {
              res.status(400).json({
                error: "Check publication and expiry dates.",
              });

              return;
            }
            // ==========================================
            // Assignment Deadline Validation
            // ==========================================

            const assignment = row.category === "Assignment";

            const due = data.assignmentDueAt;

            if (
              assignment &&
              (!Number.isSafeInteger(due) ||
                due <= start ||
                due > 8640000000000000 ||
                (end !== null && due > end))
            ) {
              res.status(400).json({
                error: "Check the offline submission deadline.",
              });

              return;
            }

            // ==========================================
            // Publish Notice or Assignment
            // ==========================================

            change = {
              assignmentDueAt: assignment ? new Date(due) : null,

              status: "released",

              publishAt: new Date(start), pushPending: start > +now,

              pushToken: null,

              pushTries: 0,

              pushSent: [],

              pushUntil: null,

              expiresAt: end === null ? null : new Date(end),
            };
          }

          // ==================================
          // ARCHIVE NOTICE
          // ==================================
          else if (data.action === "archive" && row.status === "released") {
            change = {
              status: "archived",

              archivedAt: now,
            };
          }

          // ==================================
          // RESTORE TO DRAFT
          // ==================================
          else if (
            data.action === "restore" &&
            ["archived", "released"].includes(row.status)
          ) {
            change = {
              status: "draft",

              assignmentDueAt: null,
              publishAt: null,

              expiresAt: null,

              archivedAt: null,
            };
          } else {
            res.status(409).json({
              error: "Invalid notice status transition.",
            });

            return;
          }

          // ==================================
          // UPDATE DATABASE
          // ==================================

          const result = await notices.updateOne(
            {
              ...key,

              status: row.status,
            },

            {
              $set: {
                ...change,

                ["activity.v" + (data.version + 1)]: {
                  action:
                    data.action === "publish"
                      ? data.start === null
                        ? "Published"
                        : "Scheduled"
                      : data.action === "archive"
                        ? "Archived"
                        : "Returned to draft",

                  at: now,

                  by: String(res.locals.user._id),

                  start: change.publishAt ?? null,

                  end: change.expiresAt ?? null,
                },

                updatedAt: new Date(),

                updatedBy: res.locals.user._id,
              },

              $inc: {
                version: 1,
              },
            },
          );

          if (!result.matchedCount) {
            res.status(409).json({
              error: "Refresh notices.",
            });

            return;
          }

          // Real-time notification refresh

          refreshNotifications();

          if (
            data.action === "publish" &&

            change.publishAt instanceof Date &&

            +change.publishAt <= +now
          ) {
            void broadcast(
              db,

              async uid =>
                !!await notices.findOne({
                  ...await visible(uid),

                  _id: key._id,
                })
            ).catch(() =>
              console.warn(
                "Push delivery failed"
              )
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
  }

  // ========================================
  // ADMIN AND STUDENT NOTICE LIST
  // ========================================

  r.get(
    "/",

    async (req, res, next) => {
      try {
        const page = Number(req.query.page ?? 1);

        if (!Number.isInteger(page) || page < 1 || page > 100000) {
          res.status(400).json({
            error: "Invalid page.",
          });

          return;
        }

        const now = new Date();

        // ADMIN OR STUDENT FILTER
        const filter = admin
          ? {
              deletedAt: null,

              exam: {
                $exists: false,
              },

              ...(req.query.view === "archive"
                ? {
                    $or: [
                      {
                        status: "archived",
                      },

                      {
                        status: "released",

                        expiresAt: {
                          $type: "date" as const,

                          $lte: now,
                        },
                      },
                    ],
                  }
                : req.query.view === "draft"
                  ? {
                      status: "draft",
                    }
                  : {
                      status: "released",

                      $or: [
                        {
                          expiresAt: null,
                        },

                        {
                          expiresAt: {
                            $gt: now,
                          },
                        },
                      ],
                    }),
            }
          : await visible(res.locals.user._id);

        // LOAD NOTICES

        // ==================================
        // STUDENT READ SUMMARY
        // ==================================

        const student: ObjectId = res.locals.user._id;

        const stats = admin ? null : await summary(student, filter);

        // ==================================
        // APPLY SEARCH AND FILTER
        // ==================================
        // ======================================================
        // SEARCH AND DEEP LINK SUPPORT
        // ======================================================

        let criteria: Record<string, unknown> = searchFilter(req, filter);

        // ======================================================
        // OPEN SPECIFIC NOTICE FROM NOTIFICATION
        // ======================================================

        if (!admin && req.query.noticeId !== undefined) {
          const id = req.query.noticeId;

          const version = Number(req.query.version);

          if (
            typeof id !== "string" ||
            !valid.test(id) ||
            !Number.isSafeInteger(version) ||
            version < 1
          ) {
            res.status(400).json({
              error: "Invalid notice link.",
            });

            return;
          }

          criteria._id = new ObjectId(id);

          criteria.version = version;
        }

        // ==========================================
        // Assignment Views
        // ==========================================

        // Apply the overview category before pagination, keeping audience filters.
        if (!admin && req.query.view === "bulletins") {
          criteria = { $and: [criteria, { category: { $ne: "Assignment" } }] };
        }

        const upcoming = !admin && req.query.view === "assignments";

        const past = !admin && req.query.view === "past-assignments";

        // ==========================================
        // Assignment Access and Deadline Filter
        // ==========================================

        if (upcoming || past) {
          criteria = {
            $and: [
              filter,

              criteria,

              {
                category: "Assignment",

                assignmentDueAt: upcoming
                  ? {
                      $gt: now,
                    }
                  : {
                      $lte: now,
                    },
              },
            ],
          };
        }

        // LOAD NOTICES

        const rows = await notices
          .find(
            criteria,

            {
              projection: {
                title: 1,

                category: 1,

                body: 1,

                priority: 1,

                pinned: 1,

                audience: 1,

                fileCount: 1,

                version: 1,

                status: 1,

                publishAt: 1,

                expiresAt: 1,
                assignmentDueAt: 1,
              },
            },
          )

          .sort(
            upcoming
              ? {
                  assignmentDueAt: 1,
                  _id: 1,
                }
              : past
                ? {
                    assignmentDueAt: -1,
                    _id: -1,
                  }
                : admin
                  ? {
                      updatedAt: -1,
                      _id: -1,
                    }
                  : {
                      pinned: -1,
                      publishAt: -1,
                      _id: -1,
                    },
          )

          .skip((page - 1) * 20)

          .limit(21)

          .toArray();

        // COURSE LABELS

        const labels = new Map<string, string>();

        for (const term of await options()) {
          for (const course of term.courses) {
            labels.set(
              course.id,

              course.label + " · " + term.batch,
            );
          }
        }
        // ==================================
        // AUDIENCE FILTER OPTIONS
        // ==================================

        const ids = stats
          ? stats.rows.map((item) => item.audience)
          : await notices.distinct(
              "audience",

              filter,
            );

        function audienceName(id: string) {
          if (id === "all") {
            return "All approved students";
          }

          if (id.startsWith("batch:")) {
            return id.slice(6);
          }

          return labels.get(id) ?? "Unavailable";
        }

        const audiences = [...new Set(ids)]
          .filter((id) => typeof id === "string" && !!id)

          .map((id) => ({
            id,

            label: audienceName(id),
          }));

        // ==================================
        // FINAL NOTICE RESPONSE
        // ==================================

        res.json({
          audiences,

          unread: stats?.unread.length,

          more: rows.length > 20,

          rows: rows
            .slice(0, 20)

            .map((row) => ({
              ...row,

              read: stats?.seen.has(
                String(student) + ":" + String(row._id) + ":" + row.version,
              ),

              target:
                row.audience === "all"
                  ? "All approved students"
                  : row.audience?.startsWith("batch:")
                    ? row.audience.slice(6)
                    : (labels.get(row.audience) ?? "Check audience"),

              state:
                row.status === "draft"
                  ? "Draft"
                  : row.status === "archived"
                    ? "Archived"
                    : row.expiresAt && row.expiresAt <= now
                      ? "Expired"
                      : row.publishAt > now
                        ? "Scheduled"
                        : "Published",
            })),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ========================================
  // PROTECTED ATTACHMENT DOWNLOAD
  // ========================================

  r.get(
    "/:id/files",

    async (req, res, next) => {
      try {
        const id = req.params.id;

        const version = Number(req.query.version);

        if (!valid.test(id) || !Number.isSafeInteger(version) || version < 1) {
          res.status(400).json({
            error: "Invalid request.",
          });

          return;
        }

        const scope = admin
          ? {
              deletedAt: null,
            }
          : await visible(res.locals.user._id);

        const row = await notices.findOne(
          {
            ...scope,

            _id: new ObjectId(id),

            version,
          },

          {
            projection: {
              files: 1,
            },
          },
        );

        if (!row) {
          res.status(404).json({
            error: "Notice unavailable.",
          });

          return;
        }

        res.json(row.files ?? []);
      } catch (error) {
        next(error);
      }
    },
  );

  return r;
}

export function noticeScope(db: Db) { const access = db.collection("noticeAccess");
  async function options() {
    const terms = await db
      .collection("academicSemesters")

      .find(
        {
          status: "active",
        },

        {
          projection: {
            batch: 1,
            level: 1,
            semester: 1,
          },
        },
      )

      .toArray();

    const courses = await db
      .collection("academicCourses")

      .find(
        {
          status: "published",

          semesterId: {
            $in: terms.map((term) => term._id),
          },
        },

        {
          projection: {
            code: 1,
            semesterId: 1,
          },
        },
      )

      .sort({
        code: 1,
      })

      .toArray();

    return terms
      .filter((term) => term.batch)

      .map((term) => ({
        batch: String(term.batch),

        courses: courses
          .filter(
            (course) =>
              String(course.semesterId) === String(term._id) && course.code,
          )

          .map((course) => ({
            id: "course:" + String(course._id),

            label: course.code + " · " + term.level + "-" + term.semester,
          })),
      }));
  }

  // ========================================
  // STUDENT ALLOWED AUDIENCES
  // ========================================

  async function allowed(id: ObjectId) {
    const membership = await access.findOne({
      _id: id,
    });

    const ids = ["all"];

    if (!membership) {
      return ids;
    }

    const terms = await options();

    for (const term of terms) {
      if (term.batch !== membership.batch) {
        continue;
      }

      ids.push("batch:" + term.batch);

      for (const course of term.courses) {
        if (
          Array.isArray(membership.courses) &&
          membership.courses.includes(course.id)
        ) {
          ids.push(course.id);
        }
      }
    }

    return ids;
  }

  // ========================================
  // STUDENT NOTICE VISIBILITY
  // ========================================

  async function visible(id: ObjectId) {
    const ids = await allowed(id);

    const now = new Date();

    return {
      deletedAt: null,

      status: "released",

      audience: {
        $in: ids,
      },

      publishAt: {
        $lte: now,
      },

      $or: [
        {
          expiresAt: null,
        },

        {
          expiresAt: {
            $gt: now,
          },
        },
      ],
    };
  }

  // ======================================================

return { visible, options }
}
