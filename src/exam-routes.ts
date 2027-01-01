import { Router } from "express";

import {
  ObjectId,
  type Db,
} from "mongodb";

import {
  refreshNotifications,
} from "./notification-live.js";

// ======================================================
// TYPES
// ======================================================

type Options = () => Promise<
  {
    batch: string;

    courses: {
      id: string;
      label: string;
    }[];
  }[]
>;

// ======================================================
// EXAM TYPES
// ======================================================

const types = [
  "Quiz",
  "Class Test",
  "Midterm",
  "Final Exam",
  "Lab Test",
  "Lab Final",
  "Viva",
  "Improvement",
  "Other",
];

// ======================================================
// HELPERS
// ======================================================

const text = (value: unknown) =>
  typeof value === "string"
    ? value.trim()
    : "";

const fmt = new Intl.DateTimeFormat(
  "en-GB",
  {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "short",
  },
);

// ======================================================
// ATTACHMENT VALIDATION
// ======================================================

function fileOf(file: unknown) {
  if (
    !file ||
    typeof file !== "object"
  ) {
    return null;
  }

  const f = file as {
    name?: unknown;
    data?: unknown;
  };

  const name = text(f.name);

  if (
    !name ||
    name.length > 150 ||
    /[\\/\x00-\x1f\u202a-\u202e]/.test(name) ||
    typeof f.data !== "string"
  ) {
    return null;
  }

  const buffer = Buffer.from(
    f.data,
    "base64",
  );

  if (
    !buffer.length ||
    buffer.length > 1048576 ||
    buffer.toString("base64") !== f.data
  ) {
    return null;
  }

  const signature = buffer
    .subarray(0, 8)
    .toString("hex");

  const pdf =
    /\.pdf$/i.test(name) &&
    signature.startsWith("255044462d");

  const png =
    /\.png$/i.test(name) &&
    signature === "89504e470d0a1a0a";

  const jpeg =
    /\.jpe?g$/i.test(name) &&
    signature.startsWith("ffd8ff");

  if (!pdf && !png && !jpeg) {
    return null;
  }

  return {
    name,
    data: f.data,
    size: buffer.length,
  };
}

// ======================================================
// EXAM ROUTER
// ======================================================

export function examRoutes(
  db: Db,
  options: Options,
) {
  const router = Router();

  const notices =
    db.collection("notices");

  const base = {
    category: "Exam",

    exam: {
      $exists: true,
    },

    deletedAt: null,
  };

  let index: Promise<string> | undefined;

  // ====================================================
  // ADMIN AUTHORIZATION
  // ====================================================

  router.use((_req, res, next) => {
    const user = res.locals.user;

    if (
      user?.role !== "admin" ||
      user.status !== "approved" ||
      !(user._id instanceof ObjectId)
    ) {
      res.status(403).json({
        error: "Access denied.",
      });

      return;
    }

    index ??= notices.createIndex({
      category: 1,
      deletedAt: 1,
      updatedAt: -1,
      _id: -1,
    });

    void index.then(
      () => next(),

      (error) => {
        index = undefined;
        next(error);
      },
    );
  });

  // ====================================================
  // GET EXAM LIST
  // ====================================================

  router.get(
    "/",
    async (req, res, next) => {
      try {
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

        const [terms, rows] =
          await Promise.all([
            options(),

            notices
              .find(base, {
                projection: {
                  exam: 1,
                  status: 1,
                  version: 1,
                  publishAt: 1,
                  fileCount: 1,
                },
              })
              .sort({
                updatedAt: -1,
                _id: -1,
              })
              .skip((page - 1) * 20)
              .limit(21)
              .toArray(),
          ]);

        const now = new Date();

        res.json({
          types,

          terms,

          more: rows.length > 20,

          rows: rows
            .slice(0, 20)
            .map((row) => ({
              ...row,

              state:
                row.status === "archived"
                  ? "Archived"
                  : row.exam.cancelled
                    ? "Cancelled"
                    : row.status === "examDraft"
                      ? "Draft"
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

  // ====================================================
  // CREATE AND UPDATE EXAMS
  // ====================================================

  router.post(
    "/",
    async (req, res, next) => {
      try {
        const data = req.body ?? {};

        const {
          action,
          id,
          version,
        } = data;

        const user: ObjectId =
          res.locals.user._id;

        const now = new Date();

        const fail = (
          error: string,
          code = 400,
        ) => {
          res.status(code).json({
            error,
          });
        };

        const create = id == null;

        // =================================================
        // VALIDATE EXISTING EXAM
        // =================================================

        if (
          !create &&
          (
            typeof id !== "string" ||
            !/^[a-f0-9]{24}$/i.test(id) ||
            !Number.isSafeInteger(version) ||
            version < 1
          )
        ) {
          return fail("Invalid exam.");
        }

        const _id = create
          ? new ObjectId()
          : new ObjectId(id);

        const key = {
          ...base,
          _id,
          version,
        };

        const old = create
          ? null
          : await notices.findOne(key);

        if (!create && !old) {
          return fail(
            "Reload the exam list.",
            409,
          );
        }

        // =================================================
        // ACTIVITY HISTORY
        // =================================================

        const event = (name: string) => ({
          action: name,
          at: now,
          by: String(user),
        });

        // =================================================
        // SAFE UPDATE
        // =================================================

        async function update(
          fields: Record<string, unknown>,
          name: string,
        ) {
          const result =
            await notices.updateOne(
              key,

              {
                $set: {
                  ...fields,

                  updatedAt: now,
                  updatedBy: user,

                  ["activity.v" + (version + 1)]:
                    event(name),
                },

                $inc: {
                  version: 1,
                },
              },
            );

          if (!result.matchedCount) {
            return fail(
              "Reload the exam list.",
              409,
            );
          }

          refreshNotifications();

          res.json({
            ok: true,
          });
        }

        // =================================================
        // DELETE / ARCHIVE / CANCEL
        // =================================================

        if (
          action === "delete" ||
          action === "archive" ||
          action === "cancel"
        ) {
          if (!old) {
            return fail("Select an exam.");
          }

          // ===============================================
          // SOFT DELETE
          // ===============================================

          if (action === "delete") {
            if (old.status === "released") {
              return fail("Archive first.");
            }

            return await update(
              {
                deletedAt: now,
              },

              "Deleted",
            );
          }

          // ===============================================
          // ARCHIVE EXAM
          // ===============================================

          if (action === "archive") {
            if (old.status !== "released") {
              return fail("Cannot archive.");
            }

            return await update(
              {
                status: "archived",
                archivedAt: now,
              },

              "Archived",
            );
          }

          // ===============================================
          // CANCEL EXAM
          // ===============================================

          if (
            old.status !== "released" ||
            old.exam.cancelled ||
            old.exam.start <= Date.now()
          ) {
            return fail(
              "Cannot cancel this exam.",
            );
          }

          const live =
            old.publishAt <= now;

          return await update(
            {
              exam: {
                ...old.exam,
                cancelled: true,
              },

              title:
                "Cancelled · " +
                old.exam.title,

              body:
                old.exam.courseLabel +
                "\nExam cancelled.\nPrevious time: " +
                fmt.format(old.exam.start) +
                " Dhaka",

              status: live
                ? "released"
                : "examCancelled",

              publishAt: live
                ? now
                : null,

              files: [],

              fileCount: 0,

              reminder: null,
            },

            "Cancelled",
          );
        }

        // =================================================
        // VALIDATE ACTION
        // =================================================

        if (
          !["draft", "publish"].includes(action) ||
          old?.exam.cancelled ||

          (
            old &&
            ![
              "examDraft",
              "released",
            ].includes(old.status)
          ) ||

          (
            old?.status === "released" &&
            action === "draft"
          )
        ) {
          return fail("Invalid action.");
        }

        // =================================================
        // EXAM INFORMATION
        // =================================================

        const title = text(data.title);

        const syllabus =
          text(data.syllabus);

        const room = text(data.room);

        const instructions =
          text(data.instructions);

        const {
          course,
          kind,
          marks,
          start,
          duration,
        } = data;

        // =================================================
        // FIELD VALIDATION
        // =================================================

        if (
          !title ||
          title.length > 180 ||

          !syllabus ||
          syllabus.length > 3000 ||

          room.length > 100 ||
          instructions.length > 1000 ||

          !types.includes(kind) ||

          !Number.isFinite(marks) ||
          marks <= 0 ||
          marks > 10000 ||

          (
            duration !== null &&
            (
              !Number.isSafeInteger(duration) ||
              duration < 1 ||
              duration > 1440
            )
          )
        ) {
          return fail(
            "Check exam details.",
          );
        }

        // =================================================
        // BATCH AND COURSE VALIDATION
        // =================================================

        const term = (
          await options()
        ).find(
          (item) =>
            item.batch === data.batch &&
            item.courses.some(
              (item) => item.id === course,
            ),
        );

        const selected =
          term?.courses.find(
            (item) => item.id === course,
          );

        if (!term || !selected) {
          return fail(
            "Select an active batch and course.",
          );
        }

        // =================================================
        // PUBLISHED AUDIENCE PROTECTION
        // =================================================

        const live =
          old?.status === "released" &&
          old.publishAt <= now;

        if (
          live &&
          old?.audience !== course
        ) {
          return fail(
            "Published audience cannot change.",
          );
        }

        // =================================================
        // DATE AND TIME VALIDATION
        // =================================================

        const scheduled =
          action === "publish" &&
          data.publishAt != null;

        const time = Date.now();

        if (
          !Number.isSafeInteger(start) ||
          start <= time ||
          start > 8640000000000000 ||

          (
            scheduled &&
            (
              live ||
              !Number.isSafeInteger(data.publishAt) ||
              data.publishAt <= time ||
              data.publishAt >= start
            )
          )
        ) {
          return fail(
            "Check exam and publication times.",
          );
        }

        if (
          old?.status === "released" &&
          old.exam.start <= time
        ) {
          return fail(
            "Exam already started.",
          );
        }

        // =================================================
        // SYLLABUS ATTACHMENT
        // =================================================

        let files = old?.files ?? [];

        if (data.file === null) {
          files = [];
        } else if (data.file !== undefined) {
          const file = fileOf(data.file);

          if (!file) {
            return fail(
              "Use a PDF, PNG or JPEG up to 1 MB.",
            );
          }

          files = [file];
        }

        // =================================================
        // STRUCTURED EXAM DATA
        // =================================================

        const exam = {
          title,

          batch: term.batch,

          course,

          courseLabel: selected.label,

          kind,

          start,

          duration,

          marks,

          room,

          syllabus,

          instructions,

          cancelled: false,
        };

        // =================================================
        // GENERATE STUDENT NOTICE BODY
        // =================================================

        const body = [
          selected.label +
            " · " +
            term.batch,

          kind +
            " · " +
            fmt.format(start) +
            " Dhaka",

          "Total marks: " + marks,

          duration
            ? "Duration: " +
              duration +
              " minutes"
            : "",

          room
            ? "Room: " + room
            : "",

          "\nSyllabus\n" + syllabus,

          instructions
            ? "\nInstructions\n" +
              instructions
            : "",
        ]
          .filter(Boolean)
          .join("\n");

        // =================================================
        // FINAL DOCUMENT
        // =================================================

        const fields = {
          pushPending: action === "publish" && !live,

          pushToken: null,

          pushTries: 0,

          pushSent: [],

          pushUntil: null,
          title,

          body,

          exam,

          category: "Exam",

          priority: "Normal",

          pinned: false,

          audience: course,

          files,

          fileCount: files.length,

          expiresAt: null,

          status:
            action === "draft"
              ? "examDraft"
              : "released",

          publishAt:
            action === "draft"
              ? null
              : scheduled
                ? new Date(data.publishAt)
                : live
                  ? old!.publishAt
                  : now,

          updatedAt: now,

          updatedBy: user,
        };

        const name =
          action === "draft"
            ? "Draft"
            : live
              ? old!.exam.start !== start
                ? "Rescheduled"
                : "Updated"
              : scheduled
                ? "Scheduled"
                : "Published";

        // =================================================
        // UPDATE EXISTING EXAM
        // =================================================

        if (old) {
          return await update(
            fields,
            name,
          );
        }

        // =================================================
        // CREATE NEW EXAM
        // =================================================

        await notices.insertOne({
          ...fields,

          _id,

          version: 1,

          deletedAt: null,

          createdAt: now,

          createdBy: user,

          activity: {
            v1: event(name),
          },
        });

        if (action === "publish") {
          refreshNotifications();
        }

        res.status(201).json({
          ok: true,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}