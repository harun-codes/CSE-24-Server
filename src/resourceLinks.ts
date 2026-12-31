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
// TYPES
// ==========================================

type Link = {
  id: string;
  title: string;
  url: string;
  published: boolean;
};

type Group = {
  _id: string;
  version: number;
  links: Link[];
};

// ==========================================
// VALIDATE OBJECT ID
// ==========================================

function valid(
  value: unknown
): value is string {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{24}$/i.test(value)
  );
}

// ==========================================
// VALIDATE EXTERNAL URL
// ==========================================

function cleanUrl(raw: unknown) {
  if (
    typeof raw !== "string" ||
    raw.length > 2048 ||
    !/^https:\/\//i.test(raw.trim()) ||
    /[\x00-\x1f\x7f]/.test(raw)
  ) {
    return "";
  }

  try {
    const url = new URL(raw.trim());

    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !url.hostname ||
      url.href.length > 2048
    ) {
      return "";
    }

    return url.href;
  } catch {
    return "";
  }
}

// ==========================================
// RESOURCE LINK ROUTES
// ==========================================

export function resourceLinks(
  db: Db,

  member: RequestHandler,

  admin: RequestHandler
) {
  const r = Router();

  const groups =
    db.collection<Group>(
      "courseResourceLinks"
    );

  const manage =
    "/api/admin/resource-links/:cid/:fid";

  const study =
    "/api/study/resource-links/:cid/:fid";

  // ========================================
  // REQUEST HANDLER
  // ========================================

  function handle(
    student: boolean
  ): RequestHandler {
    return async (req, res) => {
      res.set(
        "Cache-Control",
        "private, no-store"
      );

      function fail(code: number) {
        res.status(code).json({
          error:
            "Resource unavailable.",
        });
      }

      // ====================================
      // STUDENT AUTHORIZATION
      // ====================================

      const user = res.locals.user;

      if (
        student &&
        (
          user?.role !== "student" ||

          user.status !== "approved" ||

          !(user._id instanceof ObjectId)
        )
      ) {
        return fail(403);
      }

      // ====================================
      // VALIDATE COURSE AND FOLDER
      // ====================================

      const {
        cid,
        fid,
      } = req.params;

      if (
        !valid(cid) ||
        !valid(fid)
      ) {
        return fail(400);
      }

      const folder =
        fid.toLowerCase();

      const course = await db
        .collection("academicCourses")
        .findOne(
          {
            _id: new ObjectId(cid),

            status: student
              ? "published"
              : {
                  $in: [
                    "draft",
                    "published",
                  ],
                },

            folders: {
              $elemMatch: {
                id: folder,

                archived: false,
              },
            },
          },

          {
            projection: {
              semesterId: 1,
            },
          }
        );

      // ====================================
      // VERIFY SEMESTER
      // ====================================

      if (
        !(course?.semesterId instanceof ObjectId) ||

        !await db
          .collection("academicSemesters")
          .findOne({
            _id: course.semesterId,

            batch: "CSE 24",

            status: {
              $in: student
                ? [
                    "active",
                    "archived",
                  ]
                : [
                    "active",
                    "draft",
                  ],
            },
          })
      ) {
        return fail(404);
      }

      // ====================================
      // LOAD FOLDER LINKS
      // ====================================

      const _id =
        cid.toLowerCase() +
        ":" +
        folder;

      const group =
        await groups.findOne({
          _id,
        });

      const links = [
        ...(group?.links ?? []),
      ];

      const version =
        group?.version ?? 0;

      // ====================================
      // STUDENT RESPONSE
      // ====================================

      if (student) {
        res.json(
          links
            .filter(
              (item) =>
                item.published === true &&
                cleanUrl(item.url)
            )
            .map(
              ({
                id,
                title,
                url,
              }) => ({
                id,
                title,
                url,
              })
            )
        );

        return;
      }

      // ====================================
      // ADMIN GET RESPONSE
      // ====================================

      if (req.method !== "POST") {
        res.json({
          links,
          version,
        });

        return;
      }

      // ====================================
      // ADMIN LINK MANAGEMENT
      // ====================================

      const body = req.body ?? {};

      const reject = (
        reason: string
      ) => {
        res.json({
          ok: false,
          reason,
        });
      };

      const conflict =
        "Links changed. Reload before saving.";

      // Concurrent update protection

      if (body.version !== version) {
        return reject(conflict);
      }

      const op = body.op;

      const index = links.findIndex(
        (item) =>
          item.id === body.id
      );

      if (
        op !== "add" &&
        index < 0
      ) {
        return reject(conflict);
      }

      // ====================================
      // ADD OR EDIT
      // ====================================

      if (
        op === "add" ||
        op === "edit"
      ) {
        const title =
          typeof body.title === "string"
            ? body.title.trim()
            : "";

        const url =
          cleanUrl(body.url);

        if (
          !title ||
          title.length > 160 ||
          !url
        ) {
          return reject(
            "Enter a title and a valid HTTPS link."
          );
        }

        // Duplicate URL prevention

        const duplicate = links.some(
          (item, i) =>
            (
              op === "add" ||
              i !== index
            ) &&
            item.url === url
        );

        if (duplicate) {
          return reject(
            "This link already exists in this folder."
          );
        }

        if (op === "add") {
          links.unshift({
            id: new ObjectId()
              .toHexString(),

            title,

            url,

            published: false,
          });
        } else {
          // Edited links return to draft.

          links[index] = {
            ...links[index]!,

            title,

            url,

            published: false,
          };
        }
      }

      // ====================================
      // DELETE
      // ====================================

      else if (op === "delete") {
        links.splice(index, 1);
      }

      // ====================================
      // PUBLISH / UNPUBLISH
      // ====================================

      else if (
        op === "publish" ||
        op === "unpublish"
      ) {
        links[index]!.published =
          op === "publish";
      }

      else {
        return fail(400);
      }

      // ====================================
      // SAVE UPDATED LINKS
      // ====================================

      const next = {
        _id,

        links,

        version: version + 1,
      };

      if (group) {
        const result =
          await groups.replaceOne(
            {
              _id,
              version,
            },

            next
          );

        if (!result.matchedCount) {
          return reject(conflict);
        }
      } else {
        try {
          await groups.insertOne(
            next
          );
        } catch (error) {
          if (
            (
              error as {
                code?: number;
              }
            )?.code === 11000
          ) {
            return reject(conflict);
          }

          throw error;
        }
      }

      // ====================================
      // SUCCESS RESPONSE
      // ====================================

      res.json({
        ok: true,

        links,

        version: next.version,
      });
    };
  }

  // ========================================
  // REGISTER ROUTES
  // ========================================

  r.get(
    study,

    member,

    handle(true)
  );

  r.get(
    manage,

    admin,

    handle(false)
  );

  r.post(
    manage,

    admin,

    json({
      limit: "16kb",
    }),

    handle(false)
  );

  return r;
}