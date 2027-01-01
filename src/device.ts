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
      key: enabled ? pub : "",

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
      action === "email" &&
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
      action === "on" &&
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

      await devices(db).deleteMany({
        user,

        sid,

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
  ) => Promise<boolean>
) {
  if (!pub || !priv || !subject) {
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
        console.warn(
          "Push failed",
          error.statusCode
        );
      }
    }
  }
}
