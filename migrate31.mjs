import {
  MongoClient,
} from "mongodb";

import {
  academics,
  setupAcademics,
} from "./src/academics.ts";

import {
  courses as source,
} from "./src/catalog.ts";

// =====================================
// DATABASE CONFIGURATION
// =====================================

const uri =
  process.env.MONGODB_URI?.trim();

if (
  !uri ||
  process.env.MONGODB_DB !== "studymate"
) {
  throw Error(
    "Check MONGODB_URI and MONGODB_DB"
  );
}

// =====================================
// SEMESTER INFORMATION
// =====================================

const key = {
  batch: "CSE 24",
  level: 3,
  semester: 1,
};

// =====================================
// VALIDATE EXISTING COURSE CATALOGUE
// =====================================

const codes = new Set(
  source.map((course) => course.code)
);

if (
  source.length !== 8 ||

  codes.size !== 8 ||

  !codes.has("CSE 305") ||

  !codes.has("ECN 305") ||

  source.filter(
    (course) =>
      course.type === "Theory"
  ).length !== 5 ||

  source.filter(
    (course) =>
      course.type === "Sessional"
  ).length !== 3 ||

  source.reduce(
    (sum, course) =>
      sum + course.credits,
    0
  ) !== 18.5
) {
  throw Error(
    "Unexpected catalogue. Check src/catalog.ts"
  );
}

// =====================================
// MONGODB CONNECTION
// =====================================

const client = new MongoClient(
  uri,
  {
    serverSelectionTimeoutMS: 10000,
  }
);

try {
  const db = client.db(
    "studymate"
  );

  // Ensure collections and indexes

  await setupAcademics(db);

  const {
    semesters,
    courses,
  } = academics(db);

  // =====================================
  // MIGRATION TRANSACTION
  // =====================================

  const result =
    await client.withSession(
      (session) =>
        session.withTransaction(
          async () => {
            const opts = {
              session,
            };

            // Check existing semester

            const old =
              await semesters.findOne(
                key,
                opts
              );

            // Protect existing semester

            if (
              old &&
              old.status !== "active"
            ) {
              throw Error(
                "3-1 already exists as draft or archived. No changes."
              );
            }

            // Prevent multiple active semesters

            if (
              !old &&
              await semesters.findOne(
                {
                  batch: key.batch,
                  status: "active",
                },
                opts
              )
            ) {
              throw Error(
                "Another semester is active. No changes."
              );
            }

            const now =
              new Date();

            const dates = {
              createdAt: now,
              updatedAt: now,
            };

            // Create semester if missing

            const semesterId =
              old?._id ??
              (
                await semesters.insertOne(
                  {
                    ...key,

                    ...dates,

                    status: "active",
                  },
                  opts
                )
              ).insertedId;

            // Check existing courses

            const rows =
              await courses
                .find(
                  {
                    semesterId,
                  },
                  opts
                )
                .toArray();

            const missing =
              source.filter(
                (course) =>
                  !rows.some(
                    (row) =>
                      row.code ===
                      course.code
                  )
              );

            // Protect existing course data

            if (
              old &&
              missing.length
            ) {
              throw Error(
                "Existing 3-1 has different courses. Review before importing."
              );
            }

            // =====================================
            // INSERT ALL EIGHT COURSES
            // =====================================

            if (!old) {
              await courses.insertMany(
                source.map(
                  (course) => ({
                    code:
                      course.code,

                    name:
                      course.name,

                    type:
                      course.type,

                    credits:
                      course.credits,

                    semesterId,

                    ...dates,

                    status:
                      "published",

                    teachers: [],

                    topics: [],
                  })
                ),
                opts
              );
            }

            // =====================================
            // VERIFY SAVED COURSES
            // =====================================

            const saved =
              await courses
                .find(
                  {
                    semesterId,
                  },
                  opts
                )
                .toArray();

            if (
              !old &&
              saved.length !== 8
            ) {
              throw Error(
                "Course count mismatch"
              );
            }

            return {
              saved,

              created: !old,
            };
          }
        )
    );

  // =====================================
  // MIGRATION RESULT
  // =====================================

  console.log(
    result.created
      ? "3-1 imported"
      : "3-1 already exists. No changes."
  );

  console.table(
    result.saved.map(
      ({
        code,
        name,
        credits,
        type,
        status,
      }) => ({
        code,
        name,
        credits,
        type,
        status,
      })
    )
  );

  console.log(
    "Courses:",
    result.saved.length
  );

  console.log(
    "Credits:",

    result.saved.reduce(
      (sum, course) =>
        sum + course.credits,

      0
    )
  );
} finally {
  await client.close();
}