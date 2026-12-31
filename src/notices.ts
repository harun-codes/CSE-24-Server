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
// CONFIGURATION
// ==========================================

const categories = [
  "General",
  "Academic",
  "Exam",
  "Assignment",
  "Routine",
  "Event",
  "Holiday",
];

const priorities = [
  "Normal",
  "Important",
  "Urgent",
];

const valid = /^[a-f\d]{24}$/i;

const maxFiles = 3;

const maxBytes = 2 * 1024 * 1024;

// ==========================================
// TYPES
// ==========================================

type FileData = {
  name: string;

  data: string;

  size: number;
};

type Target = {
  id: string;

  label: string;
};

// ==========================================
// ATTACHMENT VALIDATION
// ==========================================

function attachments(input: unknown) {
  if (
    !Array.isArray(input) ||
    input.length > maxFiles
  ) {
    return null;
  }

  const files: FileData[] = [];

  let total = 0;

  for (const item of input) {
    const name = item?.name;

    const data = item?.data;

    // FILE NAME VALIDATION

    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 150 ||
      /[\\/\x00-\x1f\u202a-\u202e]/.test(name) ||
      typeof data !== "string"
    ) {
      return null;
    }

    // DECODE BASE64 DATA

    const buffer = Buffer.from(
      data,
      "base64"
    );

    total += buffer.length;

    if (
      !buffer.length ||
      total > maxBytes ||
      buffer.toString("base64") !== data
    ) {
      return null;
    }

    // FILE SIGNATURE CHECK

    const head = buffer
      .subarray(0, 8)
      .toString("hex");

    const pdf =
      /\.pdf$/i.test(name) &&
      head.startsWith("255044462d");

    const png =
      /\.png$/i.test(name) &&
      head === "89504e470d0a1a0a";

    const jpg =
      /\.jpe?g$/i.test(name) &&
      head.startsWith("ffd8ff");

    if (!pdf && !png && !jpg) {
      return null;
    }

    files.push({
      name,

      data,

      size: buffer.length,
    });
  }

  return files;
}

// ==========================================
// NOTICE ROUTES
// ==========================================

export function noticeRoutes(db: Db) {
  const r = Router();

  const col = db.collection("notices");

  const active = {
    status: "draft",

    deletedAt: null,
  };

  let ready:
    | Promise<string>
    | undefined;

  // ========================================
  // DYNAMIC AUDIENCE OPTIONS
  // ========================================

  async function targets() {
    // ACTIVE SEMESTERS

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
        }
      )

      .toArray();

    const map = new Map(
      terms.map((term) => [
        String(term._id),

        term,
      ])
    );

    // PUBLISHED COURSES

    const courses = await db
      .collection("academicCourses")

      .find(
        {
          status: "published",

          semesterId: {
            $in: terms.map(
              (term) => term._id
            ),
          },
        },

        {
          projection: {
            code: 1,

            semesterId: 1,
          },
        }
      )

      .sort({
        code: 1,
      })

      .toArray();

    // ALL APPROVED STUDENTS

    const result: Target[] = [
      {
        id: "all",

        label: "All approved students",
      },
    ];

    // UNIQUE BATCHES

    const batches = new Set(
      terms
        .map((term) =>
          String(term.batch || "")
        )

        .filter(Boolean)
    );

    for (const batch of batches) {
      result.push({
        id: "batch:" + batch,

        label: "Batch · " + batch,
      });
    }

    // COURSE-WISE AUDIENCE

    for (const course of courses) {
      const term = map.get(
        String(course.semesterId)
      );

      if (
        term?.batch &&
        course.code
      ) {
        result.push({
          id:
            "course:" +
            String(course._id),

          label:
            course.code +
            " · " +
            term.batch +
            " · " +
            term.level +
            "-" +
            term.semester,
        });
      }
    }

    return result;
  }

  // ========================================
  // ADMIN ACCESS CONTROL
  // ========================================

  const guard: RequestHandler = (
    _req,

    res,

    next
  ) => {
    res.set(
      "Cache-Control",
      "private, no-store"
    );

    const user = res.locals.user;

    if (
      user?.role !== "admin" ||
      user.status !== "approved" ||
      !(user._id instanceof ObjectId)
    ) {
      res.status(403).json({
        error: "Admin access required.",
      });

      return;
    }

    // DATABASE INDEX

    ready ??= col.createIndex({
      status: 1,

      deletedAt: 1,

      pinned: -1,

      updatedAt: -1,

      _id: -1,
    });

    void ready.then(
      () => next(),

      (error) => {
        ready = undefined;

        next(error);
      }
    );
  };

  // ========================================
  // REQUEST BODY LIMIT
  // ========================================

  r.use(
    guard,

    json({
      limit: "3mb",
    })
  );

  // ========================================
  // GET ALL DRAFT NOTICES
  // ========================================

  r.get("/", async (req, res, next) => {
    try {
      const page = Number(
        req.query.page ?? 1
      );

      if (
        !Number.isInteger(page) ||
        page < 1 ||
        page > 100000
      ) {
        res.status(400).json({
          error: "Invalid page.",
        });

        return;
      }

      const [options, rows] =
        await Promise.all([
          targets(),

          col
            .find(active, {
              projection: {
                title: 1,

                body: 1,

                category: 1,

                version: 1,

                updatedAt: 1,

                audience: 1,

                priority: 1,

                pinned: 1,

                fileCount: 1,
              },
            })

            .sort({
              pinned: -1,

              updatedAt: -1,

              _id: -1,
            })

            .skip(
              (page - 1) * 20
            )

            .limit(21)

            .toArray(),
        ]);

      res.json({
        categories,

        priorities,

        options,

        rows: rows.slice(0, 20),

        more: rows.length > 20,
      });
    } catch (error) {
      next(error);
    }
  });

  // ========================================
  // GET NOTICE ATTACHMENTS
  // ========================================

  r.get(
    "/:id/files",

    async (req, res, next) => {
      try {
        const id = req.params.id;

        const version = Number(
          req.query.version
        );

        if (
          !valid.test(id) ||
          !Number.isSafeInteger(version) ||
          version < 1
        ) {
          res.status(400).json({
            error: "Invalid request.",
          });

          return;
        }

        const row = await col.findOne(
          {
            ...active,

            _id: new ObjectId(id),

            version,
          },

          {
            projection: {
              files: 1,
            },
          }
        );

        if (!row) {
          res.status(409).json({
            error:
              "Draft changed. Refresh the draft list.",
          });

          return;
        }

        res.json(row.files ?? []);
      } catch (error) {
        next(error);
      }
    }
  );

  // ========================================
  // CREATE, UPDATE AND DELETE
  // ========================================

  function write(
    action: "add" | "edit" | "remove"
  ): RequestHandler {
    return async (req, res, next) => {
      try {
        const data = req.body ?? {};

        const id = String(
          req.params.id
        );

        const actor: ObjectId =
          res.locals.user._id;

        const now = new Date();

        const audit = {
          updatedAt: now,

          updatedBy: actor,
        };

        // ==================================
        // VALIDATE ID AND VERSION
        // ==================================

        if (
          action !== "add" &&
          (
            !valid.test(id) ||
            !Number.isSafeInteger(
              data.version
            ) ||
            data.version < 1
          )
        ) {
          res.status(400).json({
            error: "Invalid ID or version.",
          });

          return;
        }

        let change:
          Record<string, unknown>;

        // ==================================
        // SOFT DELETE
        // ==================================

        if (action === "remove") {
          change = {
            ...audit,

            deletedAt: now,

            deletedBy: actor,
          };
        }

        // ==================================
        // CREATE OR EDIT
        // ==================================

        else {
          const title =
            typeof data.title === "string"
              ? data.title.trim()
              : "";

          const body =
            typeof data.body === "string"
              ? data.body.trim()
              : "";

          const {
            category,

            priority,

            pinned,

            audience,
          } = data;

          const files = attachments(
            data.files
          );

          // VALIDATE NOTICE DATA

          if (
            !title ||
            title.length > 160 ||
            !body ||
            body.length > 5000 ||
            !categories.includes(category) ||
            !priorities.includes(priority) ||
            typeof pinned !== "boolean" ||
            !files
          ) {
            res.status(400).json({
              error:
                "Check notice fields and attachments.",
            });

            return;
          }

          // VALIDATE AUDIENCE

          const target =
            (await targets()).find(
              (item) =>
                item.id === audience
            );

          if (!target) {
            res.status(400).json({
              error:
                "Choose an active audience.",
            });

            return;
          }

          // PREPARE DATABASE FIELDS

          change = {
            ...audit,

            title,

            body,

            category,

            priority,

            pinned: pinned || null,

            audience: target.id,

            files,

            fileCount: files.length,
          };
        }

        // ==================================
        // INSERT NEW NOTICE
        // ==================================

        if (action === "add") {
          const result =
            await col.insertOne({
              ...active,

              ...change,

              createdAt: now,

              createdBy: actor,

              version: 1,
            });

          res.status(201).json({
            id: result.insertedId,
          });

          return;
        }

        // ==================================
        // UPDATE EXISTING NOTICE
        // ==================================

        const result =
          await col.updateOne(
            {
              ...active,

              _id: new ObjectId(id),

              version: data.version,
            },

            {
             $set: {
  ...change,

  ["activity.v" + (data.version + 1)]: {
    action:
      action === "edit"
        ? "Edited"
        : "Deleted",

    at: now,

    by: String(actor),
  },
},

$inc: {
  version: 1,
},
            }
          );

        // CONFLICT PROTECTION

        if (!result.matchedCount) {
          res.status(409).json({
            error:
              "Draft changed. Refresh and reopen it.",
          });

          return;
        }

        res.json({
          ok: true,
        });
      } catch (error) {
        next(error);
      }
    };
  }

  // ========================================
  // REGISTER ROUTES
  // ========================================

  r.post(
    "/",
    write("add")
  );

  r.patch(
    "/:id",
    write("edit")
  );

  r.patch(
    "/:id/remove",
    write("remove")
  );

  return r;
}