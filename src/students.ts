import {
  Router,
  json,
  type RequestHandler,
} from "express";

import {
  ObjectId,
  MongoServerError,
  type Db,
} from "mongodb";

export function studentRoutes(
  db: Db,
  signedIn: RequestHandler,
  admin: RequestHandler
) {
  const router = Router();

  const users = db.collection("users");

  const body = json({
    limit: "8kb",
  });

  router.get(
    "/api/account/status",
    signedIn,
    (_, res) => {
      res.json(res.locals.user);
    }
  );

  router.post(
    "/api/student/apply",
    signedIn,
    body,
    async (req, res) => {
      const user = res.locals.user;

      const id = req.body?.studentId;

      if (
        user.role !== "student" ||
        !["pending", "rejected"].includes(
          user.status
        )
      ) {
        res.status(403).json({
          error: "Forbidden",
        });

        return;
      }

      if (
        typeof id !== "string" ||
        !/^[0-9]{1,32}$/.test(id)
      ) {
        res.status(400).json({
          error: "Use a numeric student ID string",
        });

        return;
      }

      try {
        const result = await users.updateOne(
          {
            _id: user._id,

            role: "student",

            $or: [
              {
                status: "pending",
                studentId: null,
              },
              {
                status: "rejected",
              },
            ],
          },
          {
            $set: {
              studentId: id,
              status: "pending",
              updatedAt: new Date(),
            },

            $unset: {
              reason: "",
            },
          }
        );

        if (!result.matchedCount) {
          res.status(409).json({
            error: "Application conflict",
          });

          return;
        }

        res.json({
          status: "pending",
        });
      } catch (e) {
        if (
          !(e instanceof MongoServerError) ||
          e.code !== 11000
        ) {
          throw e;
        }

        res.status(409).json({
          error: "Student ID unavailable",
        });
      }
    }
  );

  router.get(
    "/api/admin/students",
    admin,
    async (_, res) => {
      const students = await users
        .find(
          {
            role: "student",

            studentId: {
              $type: "string",
            },
          },
          {
            projection: {
              name: 1,
              email: 1,
              studentId: 1,
              status: 1,
              reason: 1,
            },
          }
        )
        .sort({
          updatedAt: -1,
        })
        .toArray();

      res.json(students);
    }
  );

  router.patch(
    "/api/admin/students/:id",
    admin,
    body,
    async (req, res) => {
      const id = String(req.params.id);

      const {
        status,
        reason = "",
        studentId,
      } = req.body || {};

      if (
        !ObjectId.isValid(id) ||
        typeof studentId !== "string" ||
        ![
          "approved",
          "rejected",
          "suspended",
        ].includes(status) ||
        typeof reason !== "string" ||
        reason.length > 300 ||
        (
          status !== "approved" &&
          !reason.trim()
        )
      ) {
        res.status(400).json({
          error: "Invalid review",
        });

        return;
      }

      const from =
        status === "approved"
          ? ["pending", "suspended"]
          : status === "rejected"
            ? ["pending"]
            : ["approved"];

      const result = await users.updateOne(
        {
          _id: new ObjectId(id),

          role: "student",

          studentId,

          status: {
            $in: from,
          },
        },
        {
          ...(status === "rejected"
            ? {
                $unset: {
                  studentId: "",
                },
              }
            : {}),

          $set: {
            status,

            reason:
              status === "approved"
                ? ""
                : reason.trim(),

            updatedAt: new Date(),
          },
        }
      );

      if (!result.matchedCount) {
        res.status(409).json({
          error: "Application conflict",
        });

        return;
      }

      res.json({
        status,
      });
    }
  );

  return router;
}