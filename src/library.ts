import { Router, json, type RequestHandler } from "express";

import { ObjectId, type MongoClient } from "mongodb";

import { library as base } from "./libraryBase.js";

import { courseCounts } from "./courseCounts.js";

import { topicRoutes, readTags } from "./materialTags.js";
import {
  resourceLinks,
} from "./resourceLinks.js";

import {
  discovery,
} from "./discovery.js";

import {
  downloadCounter,
} from "./admin-hub.js";


// ==========================================
// Types
// ==========================================

type Row = {
  _id: string;
  owner: ObjectId;
  material: ObjectId;
  saved?: boolean;
  savedAt?: Date;
  page?: number;
  total?: number;
  readAt?: Date;
};

type PageRecord = {
  _id: string;
  page: number;
  marked?: boolean;
  note?: string;
};

// ==========================================
// Library Router
// ==========================================

export function library(
  client: MongoClient,
  member: RequestHandler,
  admin: RequestHandler,
) {
  const r = Router();

  const db = client.db("studymate");

  // ==========================================
// APPROVED STUDENT AUTHORIZATION
// ==========================================

const requireStudent: RequestHandler = (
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
    !(user?._id instanceof ObjectId) ||

    user.role !== "student" ||

    user.status !== "approved"
  ) {
    res.status(403).json({
      error: "Student access required.",
    });

    return;
  }

  next();
};

  // ==========================================
// BATCH 08.7
// EXTERNAL RESOURCE LINKS
// ==========================================

r.use(
  resourceLinks(
    db,

    member,

    admin
  )
);


  // ==========================================
  // ADMIN MATERIAL TOPIC TAGS
  // ==========================================

  r.use(topicRoutes(db, admin));

// ==========================================
// STUDENT COURSE MATERIAL COUNTS
// ==========================================

r.get(
  "/api/study/semesters/:sid/counts",

  member,

  requireStudent,

  courseCounts(db)
);

  const root = "/api/study/reading";

  const state = db.collection<Row>("studentReading");

  const marks = db.collection<PageRecord>("studentPages");

  const files = db.collection("studyMaterials");

  // ========================================
  // Verify Published Materials
  // ========================================

  const visible = pdfScope(db);
// STUDENT READING AUTHORIZATION
// ==========================================

r.use(
  root,

  member,

  requireStudent
);
  // ==========================================
// ==========================================
// BATCH 20.2 — RECENT STUDENT PDFS
// ==========================================

r.get(
  "/api/study/recent-pdfs",

  member,

  requireStudent,

  async (_req, res, next) => {
    try {
      const load = (
        collection: typeof files,
      ) =>
        collection
          .find(
            {
              status: "published",

              deletedAt: null,

              createdAt: {
                $type: "date",
              },
            },

            {
              projection: {
                _id: 1,
                createdAt: 1,
              },
            },
          )

          .sort({
            createdAt: -1,
            _id: -1,
          })

          .limit(24)

          .toArray();

      const rows = (
        await Promise.all([
          load(files),

          load(
            db.collection(
              "studyMaterialRefs",
            ),
          ),
        ])
      )
        .flat()

        .sort(
          (a, b) =>
            b.createdAt - a.createdAt,
        );

      // Existing material access verification

      const allowed = await visible(
        rows.map((x) => x._id),
      );

      const map = new Map(
        allowed.map((x) => [
          x._id,
          x,
        ]),
      );

      const items = rows.flatMap(
        ({ _id, createdAt }) => {
          const f = map.get(
            String(_id),
          );

          return f
            ? [
                {
                  _id: f._id,

                  title: f.title,

                  path: f.path,

                  location: f.location,

                  createdAt,
                },
              ]
            : [];
        },
      );

      res.json(
        items.slice(0, 3),
      );
    } catch (error) {
      next(error);
    }
  },
);

// BATCH 08.8 + 08.9
// SEMESTER RESOURCE LIBRARY
// ==========================================

r.get(
  root + "/semester/:sid",

  async (req, res) => {
    const sid = req.params.sid;

    // ======================================
    // VALIDATE SEMESTER
    // ======================================

    if (
      typeof sid !== "string" ||
      !/^[a-f0-9]{24}$/i.test(sid)
    ) {
      res.sendStatus(400);
      return;
    }

    const semesterId =
      new ObjectId(sid);

    const semester = await db
      .collection("academicSemesters")
      .findOne(
        {
          _id: semesterId,

          batch: "CSE 24",

          status: {
            $in: [
              "active",
              "archived",
            ],
          },
        },

        {
          projection: {
            _id: 1,
          },
        }
      );

    if (!semester) {
      res.sendStatus(404);
      return;
    }

    // ======================================
    // LOAD PUBLISHED COURSES
    // ======================================

    const courses = await db
      .collection("academicCourses")
      .find(
        {
          semesterId,

          status: "published",
        },

        {
          projection: {
            folders: 1,
          },
        }
      )
      .toArray();

    // ======================================
    // AVAILABLE FOLDER LOCATIONS
    // ======================================

    const locations = new Map<
      string,
      {
        cid: string;
        fid: string;
        folder: string;
      }
    >();

    for (const course of courses) {
      for (
        const folder of
        course.folders ?? []
      ) {
        if (
          folder?.archived !== false ||

          typeof folder.id !== "string" ||

          !/^[a-f0-9]{24}$/.test(
            folder.id
          ) ||

          typeof folder.name !== "string"
        ) {
          continue;
        }

        const cid = String(
          course._id
        );

        locations.set(
          cid + ":" + folder.id,

          {
            cid,

            fid: folder.id,

            folder: folder.name,
          }
        );
      }
    }

    if (!locations.size) {
      res.json([]);
      return;
    }

    // ======================================
    // EXTERNAL LINK TYPE
    // ======================================

    type Group = {
      _id: string;

      links: {
        id: string;
        title: string;
        url: string;
        published: boolean;
      }[];
    };

    // ======================================
    // FIND PUBLISHED RESOURCE IDS
    // ======================================

    const query = {
      courseId: {
        $in: courses.map(
          (course) => course._id
        ),
      },

      status: "published",

      deletedAt: null,
    };

    const projection = {
      _id: 1,
    };

    const [
      direct,
      refs,
      groups,
    ] = await Promise.all([
      files
        .find(
          query,
          { projection }
        )
        .toArray(),

      db.collection(
        "studyMaterialRefs"
      )
        .find(
          query,
          { projection }
        )
        .toArray(),

      db.collection<Group>(
        "courseResourceLinks"
      )
        .find({
          _id: {
            $in: [
              ...locations.keys(),
            ],
          },
        })
        .toArray(),
    ]);

    // ======================================
    // RESOURCE IDS
    // ======================================

    const ids = [
      ...direct,
      ...refs,
    ].map(
      (entry) => entry._id
    );

    // ======================================
    // LOAD CURRENT STUDENT PROGRESS
    // ======================================

    const [
      pdfs,
      readings,
    ] = await Promise.all([
      visible(ids),

      state.find({
        owner: res.locals.user._id,

        material: {
          $in: ids,
        },
      }).toArray(),
    ]);

    const byId = new Map(
      readings.map((row) => [
        String(row.material),

        row,
      ])
    );

    const list: object[] = [];

    // ======================================
    // PREPARE PDF RESOURCES
    // ======================================

    for (const pdf of pdfs) {
      const [
        cid,
        fid,
      ] = pdf.path
        .split("/")
        .slice(-2);

      const place = locations.get(
        cid + ":" + fid
      );

      if (!place) continue;

      const row = byId.get(
        pdf._id
      );

      list.push({
        ...place,

        kind: "pdf",

        id: pdf._id,

        title: pdf.title,

        bytes: pdf.bytes,

        tags: pdf.tags ?? [],

        page: row?.page ?? 0,

        total: row?.total ?? 0,

        saved: row?.saved === true,

        readAt:
          Number(row?.readAt) || 0,
      });
    }

    // ======================================
    // PREPARE EXTERNAL LINKS
    // ======================================

    for (const group of groups) {
      const place = locations.get(
        group._id
      );

      if (!place) continue;

      for (
        const item of
        group.links ?? []
      ) {
        if (
          item.published !== true ||

          typeof item.url !== "string" ||

          typeof item.title !== "string" ||

          typeof item.id !== "string"
        ) {
          continue;
        }

        try {
          const url = new URL(
            item.url
          );

          if (
            url.protocol !== "https:" ||
            url.username ||
            url.password
          ) {
            continue;
          }

          list.push({
            ...place,

            kind: "link",

            id: item.id,

            title: item.title,

            url: url.href,
          });
        } catch {
          continue;
        }
      }
    }

    // ======================================
    // FINAL RESPONSE
    // ======================================

    res.json(list);
  }
);

  // ========================================
  // GET Reading History and Bookmarks
  // ========================================

  r.get(
    root,

    async (_, res) => {
      const rows = await state
        .find({
          owner: res.locals.user._id,

          $or: [
            { saved: true },

            {
              page: { $gt: 0 },
            },
          ],
        })
        .toArray();

      const items = await visible(rows.map((x) => x.material));

      const map = new Map(items.map((x) => [x._id, x]));

      res.json(
        rows.flatMap((x) => {
          const item = map.get(String(x.material));

          if (!item) return [];

          return [
            {
              ...item,

              saved: !!x.saved,

              savedAt: Number(x.savedAt) || 0,

              page: x.page || 0,

              total: x.total || 0,

              readAt: Number(x.readAt) || 0,
            },
          ];
        }),
      );
    },
  );


  // ========================================
// BATCH 19 — PDF DOWNLOAD ANALYTICS
// ========================================

r.post(
  root + "/download",

  json({
    limit: "2kb",
  }),

  downloadCounter(
    db,
    visible,
  ),
);

  // ========================================
  // Save PDF Bookmark / Progress
  // ========================================

  r.patch(
    root + "/:id",

    json({ limit: "2kb" }),

    async (req, res) => {
      const id = req.params.id;

      const { saved, page, total } = req.body ?? {};
// ==========================================
// VALIDATE READING OR BOOKMARK REQUEST
// ==========================================

const bookmark =
  typeof saved === "boolean" &&

  page === undefined &&

  total === undefined;

const progress =
  saved === undefined &&

  Number.isSafeInteger(page) &&

  Number.isSafeInteger(total) &&

  page >= 1 &&

  total >= 1 &&

  page <= total &&

  total <= 1000000;

if (
  typeof id !== "string" ||

  !/^[a-f0-9]{24}$/i.test(id) ||

  (!bookmark && !progress)
) {
  res.status(400).json({
    error: "Invalid reading data.",
  });

  return;
}

      const owner: ObjectId = res.locals.user._id;

      const material = new ObjectId(id);

      if ((await visible([material])).length !== 1) {
        res.status(404).json({
          error: "PDF unavailable.",
        });

        return;
      }

      const _id = String(owner) + ":" + String(material);

      const change = bookmark
        ? {
            saved,
            savedAt: new Date(),
          }
        : {
            page,
            total,
            readAt: new Date(),
          };

      await state.updateOne(
        { _id },

        {
          $set: change,

          $setOnInsert: {
            owner,
            material,
          },
        },

        { upsert: true },
      );

      res.json({ ok: true });
    },
  );

  // ========================================
  // Verify Individual PDF Access
  // ========================================

  const access: RequestHandler = async (req, res, next) => {
    const id = req.params.id;

    if (typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id)) {
      res.status(400).json({
        error: "Invalid material.",
      });

      return;
    }

    const material = new ObjectId(id);

    if ((await visible([material])).length !== 1) {
      res.status(404).json({
        error: "PDF unavailable.",
      });

      return;
    }

    res.locals.prefix =
      String(res.locals.user._id) + ":" + material.toHexString() + ":";

    next();
  };

  // ========================================
  // GET Individual PDF Pages
  // ========================================

  const route = root + "/:id/pages";

  r.get(
    route,

    access,

    async (_, res) => {
      const prefix: string = res.locals.prefix;

      const rows = await marks
        .find(
          {
            _id: {
              $gte: prefix,
              $lt: prefix + ";",
            },
          },

          {
            projection: {
              _id: 0,
              page: 1,
              marked: 1,
              note: 1,
            },
          },
        )
        .toArray();

      res.json(
        rows.map((x) => ({
          page: x.page,
          marked: !!x.marked,
          note: x.note ?? "",
        })),
      );
    },
  );

  // ========================================
  // Save Page Bookmark or Note
  // ========================================

  r.patch(
    route,

    json({ limit: "16kb" }),

    access,

    async (req, res) => {
      const { page, total, marked, note } = req.body ?? {};

      const isMark = typeof marked === "boolean" && note === undefined;

      const isNote =
        typeof note === "string" && note.length <= 2000 && marked === undefined;

      if (
        !Number.isSafeInteger(page) ||
        !Number.isSafeInteger(total) ||
        page < 1 ||
        page > total ||
        total > 1000000 ||
        (!isMark && !isNote)
      ) {
        res.status(400).json({
          error: "Invalid page or note.",
        });

        return;
      }

      const _id = res.locals.prefix + page;

      const change = isMark ? { marked } : { note: note.trim() };

      const row = await marks.findOneAndUpdate(
        { _id },

        {
          $set: change,

          $setOnInsert: { page },
        },

        {
          upsert: true,

          returnDocument: "after",
        },
      );

      if (!row) {
        throw Error("Page save failed");
      }

      if (!row.marked && !row.note) {
        await marks.deleteOne({
          _id,

          marked: { $ne: true },

          $or: [
            { note: "" },

            {
              note: { $exists: false },
            },
          ],
        });
      }

      res.json({
        page,
        marked: !!row.marked,
        note: row.note ?? "",
      });
    },
  );

  // ========================================
  // 07.11.11
  // GET All Personal Notes
  // ========================================

  r.get(
    root + "/notes",

    async (_, res) => {
      const prefix = String(res.locals.user._id) + ":";

      const rows = await marks
        .find({
          _id: {
            $gte: prefix,

            $lt: prefix + "g",
          },

          note: {
            $type: "string",

            $ne: "",
          },
        })
        .toArray();

      // Verify ownership and document format

      const own = rows.filter(
        (x) =>
          x._id.startsWith(prefix) &&
          /^[a-f0-9]{24}:[0-9]+$/.test(x._id.slice(prefix.length)),
      );

      const ids = [...new Set(own.map((x) => x._id.split(":")[1]))];

      // Resolve only accessible PDFs

      const available = await visible(ids.map((id) => new ObjectId(id)));

      const lookup = new Map(available.map((x) => [x._id, x]));

      const result = own.flatMap((x) => {
        const materialId = x._id.split(":")[1];

        const f = lookup.get(materialId);

        if (!f) return [];

        return [
          {
            ...f,

            page: x.page,

            note: x.note,
          },
        ];
      });

      res.json(result);
    },
  );

  // ========================================
  // Edit or Delete Personal Note
  // ========================================

  r.patch(
    root + "/:id/notes",

    json({ limit: "32kb" }),

    access,

    async (req, res) => {
      const { page, note, previous } = req.body ?? {};

      if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        page > 1000000 ||
        typeof previous !== "string" ||
        !previous.trim() ||
        typeof note !== "string" ||
        note.length > 2000
      ) {
        res.status(400).json({
          error: "Invalid note.",
        });

        return;
      }

      const _id = res.locals.prefix + page;

      // Prevent overwriting a changed note

      const result = await marks.updateOne(
        {
          _id,

          note: previous,
        },

        {
          $set: {
            note: note.trim(),
          },
        },
      );

      if (!result.matchedCount) {
        res.status(412).json({
          error: "Note changed. Reload.",
        });

        return;
      }

      // Preserve page bookmarks

      if (!note.trim()) {
        await marks.deleteOne({
          _id,

          note: "",

          marked: {
            $ne: true,
          },
        });
      }

      res.json({
        ok: true,
      });
    },
  );

  // ========================================
  // 07.11.12
  // Reading History Management
  // ========================================

  r.patch(
    root + "/history/actions",

    json({ limit: "2kb" }),

    async (req, res) => {
      const { action, id, confirm } = req.body ?? {};

      const owner: ObjectId = res.locals.user._id;

      // Clear all reading history

      if (action === "clear" && confirm === true) {
        await state.updateMany(
          { owner },

          {
            $unset: {
              page: "",
              total: "",
              readAt: "",
            },
          },
        );
      }

      // Reset or remove individual history
      else if (
        (action === "reset" || action === "remove") &&
        typeof id === "string" &&
        /^[a-f0-9]{24}$/i.test(id)
      ) {
        await state.updateOne(
          {
            owner,

            material: new ObjectId(id),

            page: {
              $gt: 0,
            },
          },

          action === "reset"
            ? {
                $set: {
                  page: 1,
                },
              }
            : {
                $unset: {
                  page: "",
                  total: "",
                  readAt: "",
                },
              },
        );
      } else {
        res.status(400).json({
          error: "Invalid history action.",
        });

        return;
      }

      res.json({
        ok: true,
      });
    },
  );

  // ========================================
// GLOBAL SEARCH AND UNIVERSAL BOOKMARKS
// ========================================

r.use(
  "/api/study/discovery",

  member,

  discovery(
    db,
    visible,
  ),
);

// ========================================
// Existing Library Routes
// ========================================

r.use(
  base(
    client,
    member,
    admin
  )
);

return r;
}

export function pdfScope(db: import("mongodb").Db) { const files = db.collection("studyMaterials");
  async function visible(ids: ObjectId[]) {
    if (!ids.length) return [];

    const q = {
      _id: { $in: ids },
      status: "published",
      deletedAt: null,
    };

    const fields = {
      title: 1,

      tags: 1,

      courseId: 1,

      folderId: 1,

      sha256: 1,

      source: 1,

      bytes: 1,

      materialId: 1,
    };

    const [direct, links] = await Promise.all([
      files.find(q, { projection: fields }).toArray(),

      db
        .collection("studyMaterialRefs")
        .find(q, { projection: fields })
        .toArray(),
    ]);

   // ==========================================
// COMBINE DIRECT AND LINKED MATERIALS
// ==========================================

const entries = [
  ...direct,
  ...links,
];

// Efficient linked-material lookup

const linkedEntries = new Set(
  links
);

    const [sources, terms] = await Promise.all([
      files
        .find(
          {
            _id: {
              $in: links
                .map((x) => x.materialId)
                .filter((x) => x instanceof ObjectId),
            },

            status: {
              $in: ["draft", "published"],
            },

            deletedAt: null,
          },

          { projection: fields },
        )
        .toArray(),

      db.collection("academicSemesters").distinct("_id", {
        batch: "CSE 24",

        status: {
          $in: ["active", "archived"],
        },
      }),
    ]);

    const courses = await db
      .collection("academicCourses")
      .find(
        {
          _id: {
            $in: entries
              .map((x) => x.courseId)
              .filter((x) => x instanceof ObjectId),
          },

          semesterId: {
            $in: terms,
          },

          status: "published",
        },

        {
          projection: {
            folders: 1,
            code: 1,
          },
        },
      )
      .toArray();

    const byCourse = new Map(courses.map((c) => [String(c._id), c]));

    const byId = new Map(sources.map((f) => [String(f._id), f]));

    return entries.flatMap((e) => {
      if (
        !(e.courseId instanceof ObjectId) ||
        typeof e.folderId !== "string" ||
        !/^[a-f0-9]{24}$/.test(e.folderId) ||
        typeof e.title !== "string" ||
        !e.title.trim()
      ) {
        return [];
      }

      const course = byCourse.get(String(e.courseId));

      const folder = course?.folders?.find(
        (x: { id: string; archived: boolean }) =>
          x.id === e.folderId && x.archived === false,
      );

      if (!folder) return [];
const linked =
  linkedEntries.has(e);

      const file = linked ? byId.get(String(e.materialId)) : e;

      const src = file?.source;

      if (
        !file ||
        src?.kind !== "file" ||
        typeof src.key !== "string" ||
        !/^[\w-]+$/.test(src.key) ||
        !Number.isSafeInteger(src.bytes) ||
        src.bytes < 1
      ) {
        return [];
      }

      if (
        linked &&
        (!(e.materialId instanceof ObjectId) ||
          typeof e.sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(e.sha256) ||
          e.sha256 !== file.sha256 ||
          e.bytes !== src.bytes)
      ) {
        return [];
      }

      return [
        {
          _id: String(e._id),

          title: e.title,
          tags: readTags(e.tags),
          bytes: src.bytes,

          path: "/study/materials/" + e.courseId + "/" + e.folderId,

          location: course?.code + " / " + folder.name,
        },
      ];
    });
  }

 // ==========================================

return visible
}
