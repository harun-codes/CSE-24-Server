import { attachTutor } from "./tutor.js";
import { noticeScope } from "./notice-board.js";
import { Router, json } from "express";

import {
  ObjectId,
  type Db,
} from "mongodb";

// ==========================================
// TYPES
// ==========================================

type Pdf = {
  _id: string;
  title: string;
  path: string;
  location: string;
  tags?:string[];
};

type Reading = {
  _id: string;
  owner: ObjectId;
  material: ObjectId;
  saved?: boolean;
  savedAt?: Date;
};

type Kind =
  | "course"
  | "material"
  | "notice"
  | "assignment"
  | "exam"
  | "question";

type Row = {
  kind: Kind;
  id: string;
  title: string;
  subtitle?: string;
  path?: string;
  folderId?: string;
  semesterId?: string;
  version?: number;
  at?:number; searchText?:string;
};

// ==========================================
// HELPERS
// ==========================================

const valid = /^[a-f0-9]{24}$/;

const writable = [
  "material",
  "notice",
  "assignment",
  "exam",
  "question",
];

const key = (row: Row) =>
  row.kind + ":" + row.id;

const norm = (value: string) =>
  value
    .normalize("NFC")
    .replace(/[০-৯]/g, digit => String("০১২৩৪৫৬৭৮৯".indexOf(digit)))
    .toLowerCase()
    .replace(/\s+/g, "");

// ==========================================
// DISCOVERY ROUTER
// ==========================================

export function discovery(
  db: Db,
  visible: (
    ids: ObjectId[],
  ) => Promise<Pdf[]>,
) {
  const r = Router();

  const reading =
    db.collection<Reading>(
      "studentReading",
    );

  const marks =
    db.collection(
      "studentBookmarks",
    );

  const folders =
    db.collection(
      "questionFolders",
    );

  const notices =
    db.collection(
      "notices",
    );

  let ready:
    | Promise<unknown>
    | undefined;

  // ========================================
  // AUTHORIZATION AND INDEXES
  // ========================================

  r.use(async (_req, res, next) => {
    res.set(
      "Cache-Control",
      "private, no-store",
    );

    const user = res.locals.user;

    if (
      user?.role !== "student" ||
      user.status !== "approved" ||
      !(user._id instanceof ObjectId)
    ) {
      res.status(403).json({
        error:
          "Student access required.",
      });

      return;
    }

    try {
      ready ??= Promise.all([
        marks.createIndex(
          {
            owner: 1,
            kind: 1,
            id: 1,
          },
          {
            unique: true,
          },
        ),

        reading.createIndex({
          owner: 1,
          saved: 1,
          material: 1,
        }),

        notices.createIndex({
          status: 1,
          deletedAt: 1,
          publishAt: -1,
        }),

        folders.createIndex({
          "files.id": 1,
          deleted: 1,
        }),
      ]);

      await ready;

      next();
    } catch (error) {
      ready = undefined;

      next(error);
    }
  });

  // ========================================
  // ACCESSIBLE CONTENT CATALOG
  // ========================================

  async function catalog(
    q: string,
    only: Map<string, number> | undefined,
    owner: ObjectId,
    tutor?: {kind:string; query:string},
  ) {
    const rows: Row[] = [];
    const wanted = tutor?.kind ?? "all";
    const wants = (kind:Kind) => wanted === "all" || wanted === kind;

    // ======================================
    // SEARCH MATCHING
    // ======================================

    function add(
      row: Row,
      extra = "",
    ) {
      if (
        only &&
        !only.has(key(row))
      ) {
        return;
      }

      if (!q || norm([row.title,row.subtitle,extra].join(" ")).includes(q)) {
        if (tutor?.query) row.searchText = extra;
        rows.push(row);
      }
    }

    // ======================================
    // BOOKMARK RESOURCE IDS
    // ======================================

    function ids(
      ...kinds: Kind[]
    ) {
      return Array.from(
        only?.keys() ?? [],
      ).flatMap((value) => {
        const [kind, id] =
          value.split(":");

        return (
          id &&
          valid.test(id) &&
          kinds.some(
            (item) => item === kind,
          )
        )
          ? [id]
          : [];
      });
    }

    // ======================================
    // 1. COURSES
    // ======================================

    if (!only && (wants("course") || tutor?.query)) {
      const terms = await db
        .collection(
          "academicSemesters",
        )
        .distinct("_id", {
          status: {
            $in: [
              "active",
              "archived",
            ],
          },
        });

      const courses = db
        .collection(
          "academicCourses",
        )
        .find(
          {
            semesterId: {
              $in: terms,
            },

            status: "published",

            deletedAt: null,
          },
          {
            projection: {
              code: 1,
              name: 1,
              semesterId: 1,
            },
          },
        );

      for await (
        const course of courses
      ) {
        add({
          kind: "course",

          id: String(
            course._id,
          ),

          title: course.code,

          subtitle: course.name,

          semesterId: String(
            course.semesterId,
          ),
        });
      }
    }

    // ======================================
    // 2. PREVIOUS QUESTIONS
    // ======================================

    const papers = ids(
      "question",
    );

    if (wants("question") && (!only || papers.length)) {
      const cursor =
        folders.aggregate([
          {
            $match: {
              deleted: false,

              ...(only
                ? {
                    "files.id": {
                      $in: papers,
                    },
                  }
                : {}),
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
            $project: {
              code: 1,
              name: 1,

              id: "$files.id",

              title:
                "$files.name",
            },
          },
        ]);

      for await (
        const file of cursor
      ) {
        add(
          {
            kind: "question",

            id: file.id,

            title: file.title,

            subtitle: file.code,

            folderId: String(
              file._id,
            ),
          },

          file.name,
        );
      }
    }

    // ======================================
    // 3. STUDY MATERIALS
    // ======================================

    const pdfIds = ids(
      "material",
    ).map(
      (id) => new ObjectId(id),
    );

    if (!only && wants("material")) {
      for (const name of [
        "studyMaterials",
        "studyMaterialRefs",
      ]) {
        const cursor = db
          .collection(name)
          .find(
            {
              status: "published",

              deletedAt: null,
            },
            {
              projection: {
                _id: 1,
              },
            },
          );

        for await (
          const doc of cursor
        ) {
          pdfIds.push(doc._id);
        }
      }
    }

    // Use the existing PDF
    // visibility verification.

    for (
      let i = 0;
      i < pdfIds.length;
      i += 200
    ) {
      const files = await visible(
        pdfIds.slice(i, i + 200),
      );

      for (const file of files) {
        add({
          kind: "material",

          id: file._id,

          title: file.title,

          subtitle:
            file.location,

          path: file.path,
        },tutor ? file.tags?.join(" ") : "");
      }
    }

    // ======================================
    // 4. NOTICES
    // 5. ASSIGNMENTS
    // 6. EXAMS
    // ======================================

    const news = ids(
      "notice",
      "assignment",
      "exam",
    );

    if (["all","assignment","exam","notice"].includes(wanted) && (!only || news.length)) {
      const audience = await noticeScope(db).visible(owner);
      const category = wanted === "assignment" ? {category:"Assignment"}
        : wanted === "exam" ? {category:"Exam"}
        : wanted === "notice" ? {category:{$nin:["Exam","Assignment"]}} : {};
      const cursor = notices.find(
          {
            ...audience,
            ...category,
            ...(tutor ? {"exam.cancelled":{$ne:true}} : {}),
            ...(only
              ? {
                  _id: {
                    $in: news.map(
                      (id) =>
                        new ObjectId(
                          id,
                        ),
                    ),
                  },
                }
              : {}),

          },
          {
            projection: {
              title: 1,
              ...((q || tutor?.query) ? {body:1} : {}),
              category: 1,
              version: 1,
              "exam.courseLabel": 1,
              assignmentDueAt:1, publishAt:1, "exam.start":1, "exam.cancelled":1,
            },
          },
        );

      for await (
        const notice of cursor
      ) {

        const kind =
          notice.category ===
          "Assignment"
            ? "assignment"
            : notice.category ===
                "Exam"
              ? "exam"
              : "notice";

        add(
          {
            kind,

            id: String(
              notice._id,
            ),

            title:
              notice.title,

            version:
              notice.version,
            ...(tutor ? {at:Number(kind==="assignment"?notice.assignmentDueAt:kind==="exam"?notice.exam?.start:notice.publishAt)||undefined}:{}),

            subtitle:
              notice.exam
                ?.courseLabel ||
              notice.category,
          },

          notice.body,
        );
      }
    }

    return rows;
  }

  // ========================================
  // LOAD PERSONAL BOOKMARKS
  // ========================================

  attachTutor(r, db, (uid,plan)=>catalog("",undefined,uid,plan));
  async function saved(
    owner: ObjectId,
  ) {
    const map =
      new Map<string, number>();

    // Project only the bookmark identifiers and save times. Keep both cursors bounded.
    await Promise.all([
      (async () => {
        for await (const item of marks.find({owner},{projection:{kind:1,id:1,savedAt:1,_id:0}}))
          map.set(item.kind + ":" + item.id, Number(item.savedAt)||0);
      })(),
      (async () => {
        for await (const item of reading.find({owner,saved:true},{projection:{material:1,savedAt:1,_id:0}}))
          map.set("material:" + item.material, Number(item.savedAt)||0);
      })()
    ]);
    return map;
  }

  // ========================================
// PERSONAL BOOKMARK KEYS
// ========================================

r.get(
  "/bookmark-keys",

  async (_req, res, next) => {
    try {
      const owner: ObjectId =
        res.locals.user._id;

      const map = await saved(owner);

      res.json({
        keys: [...map.keys()],
      });
    } catch (error) {
      next(error);
    }
  },
);

  // ========================================
  // GLOBAL SEARCH AND BOOKMARK LIST
  // ========================================

  r.get(
    [
      "/search",
      "/bookmarks",
    ],

    async (req, res, next) => {
      try {
        const list =
          req.path
            .replace(/\/$/, "")
            .toLowerCase() ===
          "/bookmarks";

        const raw =
          req.query.q;

        const q =
          typeof raw === "string" &&
          raw.length <= 100
            ? norm(raw)
            : "";

        const page = Number(
          req.query.page ?? 1,
        );

        if (
          (!list && q.length < 2) ||
          !Number.isSafeInteger(
            page,
          ) ||
          page < 1 ||
          page > 100000
        ) {
          res.status(400).json({
            error:
              "Invalid search or page.",
          });

          return;
        }

        const owner = res.locals.user._id;
        const bookmarks = saved(owner);
        const [map, rows] = await Promise.all([
          bookmarks,
          list ? bookmarks.then(m => m.size ? catalog("",m,owner) : [])
               : catalog(q,undefined,owner),
        ]);

        // ==================================
        // SORTING
        // ==================================

        const date = (item: Row) =>
          map.get(key(item)) ?? 0;

        const rank = (item: Row) =>
          norm(
            item.title,
          ).startsWith(q)
            ? 0
            : 1;

        rows.sort(
          (a, b) =>
            (
              list
                ? date(b) -
                  date(a)
                : rank(a) -
                  rank(b)
            ) ||

            a.title.localeCompare(
              b.title,
            ) ||

            key(a).localeCompare(
              key(b),
            ),
        );

        // ==================================
        // PAGINATION
        // ==================================

        const start =
          (page - 1) * 20;

        res.json({
          page,

          total: rows.length,

          more:
            start + 20 <
            rows.length,

          rows: rows
            .slice(
              start,
              start + 20,
            )
            .map((item) => ({
              ...item,

              saved: map.has(
                key(item),
              ),

              savedAt:
                date(item),
            })),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  // ========================================
  // ADD OR REMOVE BOOKMARK
  // ========================================

  r.patch(
    "/bookmarks",

    json({
      limit: "2kb",
    }),

    async (req, res, next) => {
      try {
        const {
          kind,
          id,
          saved,
        } = req.body ?? {};

        // ==================================
        // VALIDATION
        // ==================================

        if (
          !writable.includes(kind) ||
          typeof id !== "string" ||
          !valid.test(id) ||
          typeof saved !== "boolean"
        ) {
          res.status(400).json({
            error:
              "Invalid bookmark.",
          });

          return;
        }

        const owner: ObjectId =
          res.locals.user._id;

        // ==================================
        // VERIFY RESOURCE ACCESS
        // ==================================

        if (saved) {
          const target =
            new Map<string, number>([
              [
                kind + ":" + id,
                0,
              ],
            ]);

          const available =
            await catalog(
              "",
              target,
              owner,
            );

          if (!available.length) {
            res.status(404).json({
              error:
                "Content unavailable.",
            });

            return;
          }
        }

        const savedAt =
          new Date();

        // ==================================
        // PDF BOOKMARK
        // ==================================

        if (kind === "material") {
          const material =
            new ObjectId(id);

          await reading.updateOne(
            {
              _id:
                owner +
                ":" +
                id,

              owner,

              material,
            },

            {
              $set: {
                saved,
                savedAt,
              },
            },

            {
              upsert: saved,
            },
          );
        }

        // ==================================
        // GENERAL BOOKMARK
        // ==================================

        else if (saved) {
          await marks.updateOne(
            {
              owner,
              kind,
              id,
            },

            {
              $set: {
                savedAt,
              },
            },

            {
              upsert: true,
            },
          );
        }

        // ==================================
        // REMOVE GENERAL BOOKMARK
        // ==================================

        else {
          await marks.deleteOne({
            owner,
            kind,
            id,
          });
        }

        res.json({
          ok: true,
          saved,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return r;
}
