import type { RequestHandler } from "express";
import type { Db } from "mongodb";
import { timingSafeEqual } from "node:crypto";

import { noticeScope } from "./notice-board.js";
import { pdfScope } from "./library.js";
import { broadcast } from "./device.js";
import { refreshNotifications } from "./notification-live.js";

// ==========================================
// STUDYMATE BATCH 22.2
// DAILY EMAIL DIGEST
// ==========================================

export async function run(
  db: Db,
  take: number,
  now = new Date()
) {
  const board = db.collection("notices");

  const { visible } = noticeScope(db);

  const mails: {
    receipt: string;
    to: string;
    lines: string[];
  }[] = [];

  // Bangladesh 10 PM = UTC 16:00

  const end = new Date(now);

  end.setUTCHours(16, 0, 0, 0);

  // Delivery window: 10 PM to midnight

  if (
    now < end ||
    +now - +end >= 7200000 ||
    !take
  ) {
    return mails;
  }

  const prefs = db.collection("devicePrefs");

  const due = {
    email: true,

    $or: [
      {digestFor: {$ne: end}},
      {digestUntil: {$lte: now}, digestTries: {$lt: 3}}
    ],
    digestDay: {
      $ne: end,
    },
  };

  if (!await prefs.findOne(due,{projection:{_id:1}})) return mails;

  // Previous 24 hours

  const range = {
    $gte: new Date(+end - 86400000),
    $lt: end,
  };

  // ========================================
  // PUBLISHED STUDY MATERIALS
  // ========================================

  const ids = await Promise.all(
    [
      "studyMaterials",
      "studyMaterialRefs",
    ].map((name) =>
      db.collection(name).distinct("_id", {
        digestAt: range,
        status: "published",
        deletedAt: null,
      })
    )
  );

  const pdfs = await pdfScope(db)(
    ids.flat()
  );

  // ========================================
  // EMAIL PREFERENCES
  // ========================================

  for await (const p of prefs.find(due)) {
    // Check student eligibility

    const user = await db
      .collection("users")
      .findOne({
        _id: p._id,

        role: "student",

        status: "approved",

        emailVerified: true,
      });

    if (
      !user ||
      !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(
        user.email
      )
    ) {
      continue;
    }

    // ======================================
    // VISIBLE NOTICES ONLY
    // ======================================

    const rows = await board
      .find(
        {
          ...(await visible(p._id)),

          publishAt: range,
        },
        {
          projection: {
            title: 1,
            category: 1,
          },
        }
      )
      .sort({
        publishAt: -1,
      })
      .toArray();

    // ======================================
    // BUILD PERSONALIZED EMAIL
    // ======================================

    const lines = [
      ...rows.map(
        (row) =>
          String(row.category || "Notice") +
          " · " +
          row.title
      ),

      ...pdfs.map(
        (pdf) => "Material · " + pdf.title
      ),
    ];

    if (!lines.length) {
      continue;
    }

    // ======================================
    // Keep a stable receipt across retries, even when the claim response is lost.
    const retry = p.digestFor instanceof Date && +p.digestFor === +end;
    const receipt = retry ? p.digestReceipt : crypto.randomUUID();
    const claim = await prefs.updateOne(
      { ...due, _id:p._id },
      { $set: {
        digestFor:end, digestReceipt:receipt,
        digestUntil:new Date(+now + 10 * 60000),
        digestTries:retry ? p.digestTries + 1 : 1,
      }}
    );
    if (claim.modifiedCount) {
      mails.push({
        receipt,
        to: user.email,
        lines,
      });
    }

    if (mails.length >= take) {
      break;
    }
  }

  return mails;
}

// ==========================================
// PROTECTED SCHEDULER ENDPOINT
// ==========================================

export function jobs(
  db: Db
): RequestHandler {
  return async (req, res) => {
    res.set(
      "Cache-Control",
      "no-store"
    );

    const key =
      process.env.STUDY_JOB_SECRET || "";

    const a = Buffer.from(
      req.get("Authorization") || ""
    );

    const b = Buffer.from(
      "Bearer " + key
    );

    if (
      key.length < 32 ||
      a.length !== b.length ||
      !timingSafeEqual(a, b)
    ) {
      res.sendStatus(403);

      return;
    }

    // ======================================
    // SCHEDULED PUSH NOTIFICATION
    // ======================================

    if (req.query.mode === "status") {
      res.json({version:25});
      return;
    }
    if (req.query.mode === "push") {
      const token = crypto.randomUUID();
      const board = db.collection("notices");

      const { visible } = noticeScope(db);

      const now = new Date();

      const row =
        await board.findOneAndUpdate(
          {
            status: "released",

            deletedAt: null,

            pushPending: true,

            $and: [
              {
                $or: [
                  { pushUntil: null },
                  {
                    pushUntil: {
                      $lte: now
                    }
                  }
                ]
              }
            ],

            publishAt: {
              $lte: now,
            },

            $or: [
              {
                expiresAt: null,
              },
              {
                expiresAt: {
                  $gt: now,
                },
              },
            ],
          },
          {
            $set: {
              pushToken: token,

              pushUntil:
                new Date(+now + 600000),
            },
          },
          {
            sort: {
              publishAt: 1,
            },
          }
        );

      if (row) {
        refreshNotifications();


        const stats = await broadcast(
          db,

          async id =>
            !!await board.findOne({
              ...await visible(id),

              _id: row._id,

              pushToken: token,

              publishAt: row.publishAt
            }),

          {
            id: row._id,

            token,

            sent: row.pushSent || []
          }
        );

        const tries =
          (row.pushTries || 0) + 1;

        const retry =
          !!stats?.failed && tries < 4;

        await board.updateOne(
          {
            _id: row._id,
            pushToken: token
          },
          {
            $set: {
              pushPending: retry,

              pushTries: tries,

              pushUntil: retry
                ? new Date(
                    Date.now() + 240000
                  )
                : null
            },

            $unset: retry
              ? {
                  pushToken: 1
                }
              : {
                  pushToken: 1,
                  pushSent: 1
                }
          }
        );

        console.log(
          "Scheduled push",

          String(row._id),

          stats,

          {
            tries,
            retry
          }
        );

        return void res.json({
          more: true,

          stats,

          tries,

          retry
        });
      }

      res.json({
        more: !!row,
      });

      return;
    }

    // ======================================
    // DAILY EMAIL DIGEST
    // ======================================

    // Only the trusted scheduler can acknowledge MailApp acceptance.
    if (req.query.mode === "ack") {
      const tokens = (req.get("X-Study-Receipts") || "").split(",");
      if (tokens.length > 5 || tokens.some(t => !/^[a-f0-9-]{36}$/.test(t))) {
        res.sendStatus(400);
        return;
      }
      const prefs = db.collection("devicePrefs");
      await prefs.updateMany(
        {digestReceipt:{$in:tokens}, digestFor:{$type:"date"}},
        [{$set:{digestDay:"$digestFor"}}]
      );
      res.json({ok:true});
      return;
    }
    const n = Number(req.query.take);

    if (
      req.query.mode !== "claim" ||
      !Number.isInteger(n) ||
      n < 1 ||
      n > 5
    ) {
      res.sendStatus(400);

      return;
    }

    res.json({
      mails: await run(db, n),
    });
  };
}
