import * as webpush from "web-push";

import {
  Router,
  json,
} from "express";

import {
  ObjectId,
  type Db,
} from "mongodb";

import {
  createHash
} from "node:crypto";

const pub =
  process.env.VAPID_PUBLIC_KEY;

const priv =
  process.env.VAPID_PRIVATE_KEY;

const subject =
  process.env.VAPID_SUBJECT;

const enabled =
  !!(pub && priv && subject);

type Device = {
  _id: string;

  user: ObjectId;

  sid: ObjectId;

  sub: webpush.PushSubscription;
};

const devices = (db: Db) =>
  db.collection<Device>("devicePush");

export function device(db: Db) {
  const router = Router();

  const prefs =
    db.collection("devicePrefs");

  router.use(
    json({
      limit: "4kb"
    })
  );

  router.get("/", async (_, res) => {
    const p = await prefs.findOne({
      _id: res.locals.user._id
    });

    res.json({
      owner: String(res.locals.user._id), key: enabled ? pub : "",

      email: p?.email === true,
    });
  });

  router.post("/", async (req, res) => {
    const user =
      res.locals.user._id as ObjectId;

    const sid =
      new ObjectId(res.locals.sid);

    const {
      action,
      value,
      sub,
    } = req.body ?? {};

    if (
      res.locals.user.role !== "student"
    ) {
      res.sendStatus(403);

      return;
    }

    if (
      req.body?.owner && req.body.owner !== String(user)) return void res.sendStatus(409);
    if (action === "email" &&
      typeof value === "boolean"
    ) {
      await prefs.updateOne(
        {
          _id: user
        },

        {
          $set: {
            email: value
          }
        },

        {
          upsert: true
        }
      );
    }

    else if (action === "off") {
      await devices(db).deleteMany({
        user,
        sid
      });
    }

    else if (
      (action === "on" || action === "check") &&
      enabled
    ) {
      let url: URL;

      try {
        url = new URL(sub.endpoint);
      } catch {
        res.sendStatus(400);

        return;
      }

      const allowedHosts = [
        "fcm.googleapis.com",
        "updates.push.services.mozilla.com",
        "web.push.apple.com",
      ];

      if (
        url.protocol !== "https:" ||
        url.port ||
        url.username ||
        url.password ||

        !allowedHosts.includes(
          url.hostname
        ) ||

        typeof sub.keys?.auth !== "string" ||

        typeof sub.keys?.p256dh !== "string" ||

        Buffer.from(
          sub.keys.auth,
          "base64url"
        ).length !== 16 ||

        Buffer.from(
          sub.keys.p256dh,
          "base64url"
        ).length !== 65
      ) {
        res.sendStatus(400);

        return;
      }

      const _id = createHash("sha256")
        .update(url.href)
        .digest("hex");

      
      if (action === "check") {
        const own = await devices(db)
          .findOne({_id,user});

        return void res.json({
          own: !!own
        });
      }

      await devices(db).deleteMany({
        user, sid,


        _id: {
          $ne: _id
        }
      });

    await devices(db).replaceOne(
  { _id },
  {
    user,
    sid,
    sub: {
      endpoint: url.href,
      keys: {
        auth: sub.keys.auth,
        p256dh: sub.keys.p256dh,
      },
    },
  },
  { upsert: true }
);
    }

    else {
      res.sendStatus(400);

      return;
    }

    res.json({
      ok: true
    });
  });

  return router;
}

// ==========================================
// SEND PUSH TO ELIGIBLE DEVICES
// ==========================================

export async function broadcast(
  db: Db,

  visible?: (
    id: ObjectId
  ) => Promise<boolean>,
  job?: {
    id: ObjectId,
    token: string,
    sent: string[]
  }
) {
  
  const stats = {
    accepted: 0,
    failed: 0,
    skipped: 0
  };

  if (!pub || !priv || !subject) {
    if (job) {
      throw Error("Missing VAPID settings");
    }

    return;
  }

  const table = devices(db);

  for await (const device of table.find()) {
    const {
      _id,
      user,
      sid,
      sub,
    } = device;

    
    if (job?.sent.includes(_id)) {
      continue;
    }

    stats.skipped++;

    const session =
      await db.collection("sessions")
        .findOne({
          _id: sid,

          userId: user,

          expiresAt: {
            $gt: new Date()
          },
        });

    if (!session) {
      await table.deleteOne({
        _id,
        sid
      });

      continue;
    }

    const approved =
      await db.collection("users")
        .findOne({
          _id: user,

          role: "student",

          status: "approved",
        });

    if (!approved) {
      continue;
    }

    if (visible) {
      if (!await visible(user)) {
        continue;
      }

      const prefs =
        await db.collection(
          "notificationPreferences"
        ).findOne({
          _id: user
        });

      if (prefs?.notices === false) {
        continue;
      }
    }

    
    stats.skipped--;

    try {
      await webpush.sendNotification(
        sub,

        "update",

        {
          TTL: 900,

          timeout: 8000,

          vapidDetails: {
            subject,

            publicKey: pub,

            privateKey: priv,
          }
        }
      );
    
      stats.accepted++;
    } catch (error: any) {
      if (
        [404, 410].includes(
          error.statusCode
        )
      ) {
        await table.deleteOne({
          _id,
          sid
        });
      } else {
        stats.failed++;

        console.warn(
          "Push failed",
          error.statusCode
        );
      }

      continue;
    }

    if (job) {
      await db.collection("notices")
        .updateOne(
          {
            _id: job.id,
            pushToken: job.token
          },
          {
            $addToSet: {
              pushSent: _id
            }
          }
        );
    }
  }

  return stats;
}
