import type {
  Db,
  ObjectId,
  WithId,
} from "mongodb";

import type {
  Course,
  Semester,
} from "./academics.js";

// ==========================================
// MATERIAL SOURCE
// ==========================================

type Source =
  | {
      kind: "file";
      key: string;
      mime: string;
      bytes: number;
    }

  | {
      kind: "link";
      url: string;
    };

// ==========================================
// MATERIAL TYPE
// ==========================================

export type Material = {
  courseId: ObjectId;

  folderId: string;

  title: string;

  source: Source;

  status: "draft" | "published";

  // Topic Tags

  tags?: string[];

  tagVersion?: number;

  deletedAt: Date | null;

  createdBy: string;

  createdAt: Date;

  updatedAt: Date;
};

// ==========================================
// MATERIAL COLLECTION
// ==========================================

export function materials(db: Db) {
  return db.collection<Material>(
    "studyMaterials"
  );
}

// ==========================================
// MATERIAL INDEXES
// ==========================================

export async function setupMaterials(
  db: Db
) {
  const items = materials(db);

  await items.createIndex({
    courseId: 1,

    folderId: 1,

    deletedAt: 1,

    status: 1,

    updatedAt: -1,
  });

  await items.createIndex(
    {
      "source.key": 1,
    },

    {
      unique: true,

      partialFilterExpression: {
        "source.kind": "file",
      },
    }
  );
}

// ==========================================
// STUDENT VISIBILITY
// ==========================================

export function visibleToMember(
  item: Material,

  course: WithId<
    Course & {
      folders?: {
        id: string;
        archived: boolean;
      }[];
    }
  >,

  term: WithId<Semester>
) {
  return (
    term.batch === "CSE 24" &&

    (
      term.status === "active" ||
      term.status === "archived"
    ) &&

    course.semesterId.equals(
      term._id
    ) &&

    course.status === "published" &&

    item.courseId.equals(
      course._id
    ) &&

    item.status === "published" &&

    item.deletedAt === null &&

    course.folders?.some(
      (folder) =>
        folder.id === item.folderId &&
        folder.archived === false
    ) === true
  );
}