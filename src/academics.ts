import { isDeepStrictEqual } from "node:util";

import type {
  Db,
  ObjectId,
} from "mongodb";

type RecordDates = {
  createdAt: Date;
  updatedAt: Date;
};

export type Semester = RecordDates & {
  batch: string;

  level: number;

  semester: number;

  status:
    | "draft"
    | "active"
    | "archived";
};

export type Course = RecordDates & {
  semesterId: ObjectId;

  code: string;

  name: string;

  credits: number;

  type:
    | "Theory"
    | "Sessional";

  status:
    | "draft"
    | "published"
    | "archived";

  weeklyHours?: number;

  teachers?: string[];

  topics?: string[];
};

export function academics(db: Db) {
  return {
    semesters: db.collection<Semester>(
      "academicSemesters"
    ),

    courses: db.collection<Course>(
      "academicCourses"
    ),
  };
}

export async function setupAcademics(
  db: Db
) {
  const {
    semesters,
    courses,
  } = academics(db);

  const dates = {
    createdAt: {
      bsonType: "date",
    },

    updatedAt: {
      bsonType: "date",
    },
  };

  const text = {
    bsonType: "string",
    pattern: "\\S",
  };

  const positiveInt = {
    bsonType: "int",
    minimum: 1,
  };

  const list = {
    bsonType: "array",
    items: text,
  };

  async function ensure(
    name: string,
    fields: Record<string, object>,
    optional: Record<string, object> = {}
  ) {
    const validator = {
      $jsonSchema: {
        bsonType: "object",

        required: [
          ...Object.keys(fields),
          ...Object.keys(dates),
        ],

        properties: {
          ...fields,
          ...dates,
          ...optional,
        },
      },
    };

    const existing = await db
      .listCollections(
        { name },
        { nameOnly: false }
      )
      .next();

    if (!existing) {
      await db.createCollection(
        name,
        {
          validator,
        }
      );
    } else if (
      !isDeepStrictEqual(
        existing.options?.validator,
        validator
      )
    ) {
      throw new Error(
        name +
          " schema differs. Review before migration."
      );
    }
  }

  // Semester collection

  await ensure(
    semesters.collectionName,
    {
      batch: {
        bsonType: "string",
        pattern:
          "^[A-Z0-9]+( [A-Z0-9]+)*$",
      },

      level: positiveInt,

      semester: positiveInt,

      status: {
        enum: [
          "draft",
          "active",
          "archived",
        ],
      },
    }
  );

  // Prevent duplicate semesters

  await semesters.createIndex(
    {
      batch: 1,
      level: 1,
      semester: 1,
    },
    {
      unique: true,
    }
  );

  // Only one active semester per batch

  await semesters.createIndex(
    {
      batch: 1,
    },
    {
      unique: true,

      partialFilterExpression: {
        status: "active",
      },
    }
  );

  // Course collection

  await ensure(
    courses.collectionName,
    {
      semesterId: {
        bsonType: "objectId",
      },

      code: {
        bsonType: "string",
        pattern:
          "^[A-Z]+ [0-9]+[A-Z]?$",
      },

      name: text,

      credits: {
        bsonType: "number",
        minimum: 0,
      },

      type: {
        enum: [
          "Theory",
          "Sessional",
        ],
      },

      status: {
        enum: [
          "draft",
          "published",
          "archived",
        ],
      },
    },
    {
      weeklyHours: {
        bsonType: "number",
        minimum: 0,
      },

      teachers: list,

      topics: list,
    }
  );

  // Prevent duplicate course codes
  // within the same semester

  await courses.createIndex(
    {
      semesterId: 1,
      code: 1,
    },
    {
      unique: true,
    }
  );

  // Improve semester-based filtering

  await courses.createIndex({
    semesterId: 1,
    status: 1,
  });
}