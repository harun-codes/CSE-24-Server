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
// TAG NORMALIZATION
// ==========================================

function clean(value: string) {
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ");
}

// ==========================================
// READ AND DEDUPLICATE TAGS
// ==========================================

export function readTags(
  value: unknown
): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();

  const result: string[] = [];

  for (const raw of value) {
    if (typeof raw !== "string") {
      continue;
    }

    const tag = clean(raw);

    const key = tag.toLowerCase();

    if (
      !tag ||
      [...tag].length > 60 ||
      seen.has(key)
    ) {
      continue;
    }

    seen.add(key);

    result.push(tag);
  }

  return result;
}

// ==========================================
// ADMIN TOPIC TAG ROUTES
// ==========================================

export function topicRoutes(
  db: Db,

  admin: RequestHandler
) {
  const router = Router();

  const path =
    "/api/admin/material-tags/:id";

  const handle: RequestHandler =
    async (req, res) => {
      res.set(
        "Cache-Control",
        "private, no-store"
      );

      // ====================================
      // Validate Material ID
      // ====================================

      const id = req.params.id;

      if (
        typeof id !== "string" ||
        !/^[a-f0-9]{24}$/i.test(id)
      ) {
        res.sendStatus(400);
        return;
      }

      // ====================================
      // Find Material
      // ====================================

      const active = {
        _id: new ObjectId(id),

        deletedAt: null,

        status: {
          $in: [
            "draft",
            "published",
          ],
        },
      };

      const refs = db.collection(
        "studyMaterialRefs"
      );

      const files = db.collection(
        "studyMaterials"
      );

      const ref = await refs.findOne(
        active
      );

      const collection = ref
        ? refs
        : files;

      const filter = ref
        ? active
        : {
            ...active,

            "source.kind": "file",
          };

      const item =
        ref ??
        await files.findOne(filter);

      if (!item) {
        res.sendStatus(404);
        return;
      }

      // ====================================
      // Verify Course and Folder
      // ====================================

      const course = await db
        .collection("academicCourses")
        .findOne(
          {
            _id: item.courseId,

            status: {
              $in: [
                "draft",
                "published",
              ],
            },

            folders: {
              $elemMatch: {
                id: item.folderId,

                archived: false,
              },
            },
          },

          {
            projection: {
              semesterId: 1,

              topics: 1,
            },
          }
        );

      // ====================================
      // Verify Semester
      // ====================================

      if (
        !course ||

        !await db
          .collection(
            "academicSemesters"
          )
          .findOne({
            _id: course.semesterId,

            batch: "CSE 24",

            status: {
              $in: [
                "active",
                "draft",
              ],
            },
          })
      ) {
        res.sendStatus(404);
        return;
      }

      const version =
        item.tagVersion ?? 0;

      const suggestions = readTags(
        course.topics
      );

      // ====================================
      // GET CURRENT TAGS
      // ====================================

      if (req.method !== "PATCH") {
        res.json({
          tags: readTags(item.tags),

          suggestions,

          version,
        });

        return;
      }

      // ====================================
      // VALIDATE UPDATE REQUEST
      // ====================================

      const input: unknown =
        req.body?.tags;

      if (
        !Array.isArray(input) ||

        input.length > 100 ||

        input.some(
          (tag) =>
            typeof tag !== "string" ||

            !clean(tag) ||

            [...clean(tag)].length > 60 ||

            /[\x00-\x1f\x7f]/.test(tag)
        ) ||

        !Number.isSafeInteger(
          req.body?.version
        ) ||

        req.body.version < 0
      ) {
        res.sendStatus(400);
        return;
      }

      const tags = readTags(input);

      // Maximum 12 unique tags

      if (tags.length > 12) {
        res.sendStatus(400);
        return;
      }

      // ====================================
      // Concurrent Update Protection
      // ====================================

      if (
        version !== req.body.version
      ) {
        res.sendStatus(412);
        return;
      }

      // ====================================
      // SAVE TAGS
      // ====================================

      const result =
        await collection.updateOne(
          {
            ...filter,

            courseId: item.courseId,

            folderId: item.folderId,

            tagVersion:
              version === 0
                ? {
                    $in: [
                      null,
                      0,
                    ],
                  }
                : version,
          },

          {
            $set: {
              tags,

              tagVersion:
                version + 1,

              updatedAt: new Date(),
            },
          }
        );

      if (!result.matchedCount) {
        res.sendStatus(412);
        return;
      }

      // ====================================
      // SUCCESS RESPONSE
      // ====================================

      res.json({
        tags,

        suggestions,

        version: version + 1,
      });
    };

  // ========================================
  // REGISTER ADMIN ROUTES
  // ========================================

  router.get(
    path,

    admin,

    handle
  );

  router.patch(
    path,

    admin,

    json({
      limit: "16kb",
    }),

    handle
  );

  return router;
}