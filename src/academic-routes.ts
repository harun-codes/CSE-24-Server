import {
  Router,
  json,
  type ErrorRequestHandler,
} from "express";

import {
  ObjectId,
  MongoServerError,
  type MongoClient,
} from "mongodb";

import {
  academics,
  type Course,
  type Semester,
} from "./academics.js";

// Error handling

class Problem extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

function check(
  ok: unknown,
  message = "Invalid input",
  status = 400
): asserts ok {
  if (!ok) {
    throw new Problem(status, message);
  }
}

// MongoDB ID validation

function id(value: unknown) {
  check(
    typeof value === "string" &&
      /^[a-f0-9]{24}$/i.test(value),
    "Invalid ID"
  );

  return new ObjectId(value);
}

// Request body validation

function body(
  value: unknown,
  keys: string
): Record<string, unknown> {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value)
  );

  const fields = Object.keys(value);

  check(
    fields.some(
      (key) => key !== "updatedAt"
    ) &&
      fields.every((key) =>
        keys.split(" ").includes(key)
      ),
    "Check request fields"
  );

  return value as Record<string, unknown>;
}

// Text validation

function text(
  value: unknown,
  max: number
) {
  check(
    typeof value === "string" &&
      value.trim() &&
      value.length <= max
  );

  return value
    .trim()
    .replace(/\s+/g, " ");
}

// Number validation

function num(
  value: unknown,
  integer = false
) {
  check(
    typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0
  );

  if (integer) {
    check(
      Number.isInteger(value) &&
        value > 0 &&
        value <= 2147483647
    );
  }

  return value;
}

// Teachers and topics validation

function list(value: unknown) {
  check(
    Array.isArray(value) &&
      value.length <= 200
  );

  return value.map((item) =>
    text(item, 300)
  );
}

// Prevent outdated updates

function stamp(
  value: unknown,
  old: Date
) {
  check(
    typeof value === "string",
    "updatedAt required"
  );

  check(
    value === old.toISOString(),
    "Record changed. Refresh first.",
    409
  );

  return new Date(
    Math.max(
      Date.now(),
      old.getTime() + 1
    )
  );
}

const sf =
  "batch level semester";

const cf =
  "code name credits type weeklyHours teachers topics faculty description";

// Semester validation

function semesterData(
  b: Record<string, unknown>
) {
  const batch = text(
    b.batch,
    50
  ).toUpperCase();

  check(
    /^[A-Z0-9]+( [A-Z0-9]+)*$/.test(
      batch
    ),
    "Invalid batch"
  );

  return {
    batch,

    level: num(
      b.level,
      true
    ),

    semester: num(
      b.semester,
      true
    ),
  };
}

// Course validation


function details(
  b: Record<string, unknown>
) {
  const description =
    b.description ?? "";

  check(
    typeof description === "string" &&
      description.length <= 3000
  );

  const raw = b.faculty;

  if (raw === undefined) {
    return {
      description:
        description.trim(),
    };
  }

  check(
    Array.isArray(raw) &&
      raw.length <= 200,

    "Invalid teacher list"
  );

  const faculty = raw.map((p) => {
    check(
      p &&
      typeof p === "object" &&
      !Array.isArray(p)
    );

    function optional(v: unknown) {
      if (
        v == null ||
        v === ""
      ) {
        return "";
      }

      return text(v, 300);
    }

    const email =
      optional(p.email);

    check(
      !email ||
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),

      "Invalid teacher email"
    );

    return {
      name: text(p.name, 300),

      designation:
        optional(p.designation),

      department:
        optional(p.department),

      email,

      phone:
        optional(p.phone),
    };
  });

  return {
    description:
      description.trim(),

    faculty,

    teachers: faculty.map(
      (p) => p.name
    ),
  };
}

function courseData(
  b: Record<string, unknown>
) {
  const code = text(
    b.code,
    30
  ).toUpperCase();

  check(
    /^[A-Z]+ [0-9]+[A-Z]?$/.test(
      code
    ),
    "Use a code like CSE 303"
  );

  const type = b.type;

  check(
    type === "Theory" ||
      type === "Sessional",
    "Invalid course type"
  );

  return {
    code,

    name: text(
      b.name,
      180
    ),

    credits: num(
      b.credits
    ),

    type: type as Course["type"],

    ...(b.weeklyHours == null
      ? {}
      : {
          weeklyHours: num(
            b.weeklyHours
          ),
        }),

    teachers:
      b.teachers === undefined
        ? []
        : list(b.teachers),

    topics: b.topics === undefined ? [] : list(b.topics), ...details(b),
  };
}

// Academic API

export function academicRoutes(
  client: MongoClient
) {
  const r = Router();

  const {
    semesters,
    courses,
  } = academics(
    client.db("studymate")
  );

  // Prevent stale dashboard data

  r.use((_, res, next) => {
    res.set(
      "Cache-Control",
      "no-store"
    );

    next();
  });

  r.use(
    json({
      limit: "128kb",
    })
  );

  // =====================================
  // SEMESTER MANAGEMENT
  // =====================================

  // Get all semesters

  r.get(
    "/semesters",
    async (_, res) => {
      const result = await semesters
        .find()
        .sort({
          batch: 1,
          level: -1,
          semester: -1,
        })
        .toArray();

      res.json(result);
    }
  );

  // Create semester

  r.post(
    "/semesters",
    async (req, res) => {
      const now = new Date();

      const doc: Semester = {
        ...semesterData(
          body(req.body, sf)
        ),

        status: "draft",

        createdAt: now,

        updatedAt: now,
      };

      const result =
        await semesters.insertOne(
          doc
        );

      res.status(201).json({
        ...doc,
        _id: result.insertedId,
      });
    }
  );

  // Update, activate, archive
  // and restore semester

  r.patch(
    "/semesters/:sid",
    async (req, res) => {
      const _id = id(
        req.params.sid
      );

      const b = body(
        req.body,
        sf + " updatedAt status"
      );

      const old =
        await semesters.findOne({
          _id,
        });

      check(
        old,
        "Semester not found",
        404
      );

      const updatedAt = stamp(
        b.updatedAt,
        old.updatedAt
      );

      let status = old.status;

      if ("status" in b) {
        check(
          Object.keys(b).length === 2,
          "Change status separately"
        );

        const s = b.status;

        check(
          s === "draft" ||
            s === "active" ||
            s === "archived"
        );

        check(
          old.status === "archived"
            ? s === "draft"
            : s === "archived" ||
                (
                  old.status === "draft" &&
                  s === "active"
                ),

          "Invalid semester transition",
          409
        );

        status = s;
      } else {
        check(
          status === "draft",
          "Only draft semesters can be edited",
          409
        );
      }

      const doc =
        await semesters.findOneAndUpdate(
          {
            _id,
            updatedAt: old.updatedAt,
          },
          {
            $set: {
              ...semesterData({
                ...old,
                ...b,
              }),

              status,

              updatedAt,
            },
          },
          {
            returnDocument: "after",
          }
        );

      check(
        doc,
        "Refresh semester",
        409
      );

      res.json(doc);
    }
  );

  // =====================================
  // COURSE MANAGEMENT
  // =====================================

  const path =
    "/semesters/:sid/courses";

  // Get courses by semester

  r.get(
    path,
    async (req, res) => {
      const semesterId = id(
        req.params.sid
      );

      check(
        await semesters.findOne({
          _id: semesterId,
        }),

        "Semester not found",
        404
      );

      const result = await courses
        .find({
          semesterId,
        })
        .sort({
          code: 1,
        })
        .toArray();

      res.json(result);
    }
  );

  // Create and update courses

  async function save(
    sid: string,
    input: unknown,
    cid?: string
  ) {
    const semesterId = id(sid);

    const b = body(
      input,
      cid
        ? cf + " status updatedAt"
        : cf
    );

    return client.withSession(
      (session) =>
        session.withTransaction(
          async () => {
            const parent =
              await semesters.findOneAndUpdate(
                {
                  _id: semesterId,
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

            check(
              parent,
              "Semester not found",
              404
            );

            check(
              parent.status !==
                "archived",

              "Restore semester first",
              409
            );

            // Create a new course

            if (!cid) {
              const now =
                new Date();

              const doc: Course = {
                ...courseData(b),

                semesterId,

                status: "draft",

                createdAt: now,

                updatedAt: now,
              };

              const result =
                await courses.insertOne(
                  doc,
                  {
                    session,
                  }
                );

              return {
                ...doc,
                _id: result.insertedId,
              };
            }

            // Find existing course

            const filter = {
              _id: id(cid),
              semesterId,
            };

            const old =
              await courses.findOne(
                filter,
                {
                  session,
                }
              );

            check(
              old,
              "Course not found",
              404
            );

            const updatedAt =
              stamp(
                b.updatedAt,
                old.updatedAt
              );

            let status =
              old.status;

            // Publish, archive and restore

            if ("status" in b) {
              check(
                Object.keys(b)
                  .length === 2,

                "Change status separately"
              );

              const s = b.status;

              check(
                s === "draft" ||
                  s === "published" ||
                  s === "archived"
              );

              check(
                s !== status &&
                  (
                    status !==
                      "archived" ||
                    s === "draft"
                  ),

                "Restore to draft first",
                409
              );

              status = s;
            } else {
              check(
                status !==
                  "archived",

                "Restore course first",
                409
              );
            }

            // Update existing course

            return courses.findOneAndUpdate(
              filter,
              {
                ...(b.weeklyHours === null ? { $unset: { weeklyHours: "" as const } } : {}), $set: { ...courseData({
                    ...old,
                    ...b,
                  }),

                  status,

                  updatedAt,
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
  }

  // Create course

  r.post(
    path,
    async (req, res) => {
      const doc = await save(
        req.params.sid,
        req.body
      );

      res.status(201).json(doc);
    }
  );

  // Update course

  r.patch(
    "/semesters/:sid/courses/:cid",
    async (req, res) => {
      const doc = await save(
        req.params.sid,
        req.body,
        req.params.cid
      );

      res.json(doc);
    }
  );

  // =====================================
  // ERROR HANDLING
  // =====================================

  const errors: ErrorRequestHandler =
    (
      error,
      _,
      res,
      next
    ) => {
      if (
        error instanceof Problem
      ) {
        res
          .status(error.status)
          .json({
            error: error.message,
          });

        return;
      }

      if (
        error instanceof
          MongoServerError &&
        error.code === 11000
      ) {
        res.status(409).json({
          error:
            "Duplicate semester, active batch or course code",
        });

        return;
      }

      next(error);
    };

  r.use(errors);

  return r;
}