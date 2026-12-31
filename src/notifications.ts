import { issueTicket, refreshNotifications } from "./notification-live.js";

import { Router } from "express";

import { ObjectId, type Db, type Document } from "mongodb";

// ==========================================
// Notification Types
// ==========================================

type Item = {
  user: ObjectId;
  source: string;
  publishedAt: Date;
  readAt: Date | null;
};

type Source = {
  _id: ObjectId;
  version: number;
  publishAt: Date;
  prefix: string;
};

// ==========================================
// Default Notification Preferences
// ==========================================

const defaults = {
  notices: true,
  changes: true,
  exams: true,
  assignments: true,
  deadlines: true,
  h72: true,
  h24: true,
  h3: true,
};

const keys = Object.keys(defaults) as (keyof typeof defaults)[];

const kinds = ["Exam", "Assignment", "Deadline"];

// ==========================================
// Bangladesh Date Formatter
// ==========================================

const format = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dhaka",
  dateStyle: "medium",
  timeStyle: "short",
});

// ==========================================
// Notification Router
// ==========================================

export function notifications(
  db: Db,

  visible: (id: ObjectId) => Promise<Document>,

  admin = false,
) {
  const router = Router();

  const items = db.collection<Item>("notifications");

  const notices = db.collection("notices");

  const settings = db.collection<
    typeof defaults & {
      _id: ObjectId;
    }
  >("notificationPreferences");

  let ready: Promise<unknown> | undefined;

  // ========================================
  // Authentication and Authorization
  // ========================================

  router.use(async (_req, res, next) => {
    const user = res.locals.user;

    if (
      user?.role !== (admin ? "admin" : "student") ||
      user.status !== "approved" ||
      !(user._id instanceof ObjectId)
    ) {
      res.status(403).json({
        error: "Access denied.",
      });

      return;
    }

    res.set("Cache-Control", "private, no-store");

    try {
      ready ??= Promise.all([
        items.createIndex(
          {
            user: 1,
            source: 1,
          },
          {
            unique: true,
          },
        ),

        items.createIndex({
          user: 1,
          publishedAt: -1,
          _id: -1,
        }),

        items.createIndex({
          user: 1,
          readAt: 1,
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
  // ADMIN REMINDER MANAGEMENT
  // ========================================

  if (admin) {
    router.post("/schedule", async (req, res) => {
      const { id, version, action, kind, due, revision } = req.body ?? {};

      // Validate Notice

      if (
        typeof id !== "string" ||
        !/^[a-f0-9]{24}$/i.test(id) ||
        !Number.isSafeInteger(version) ||
        version < 1
      ) {
        res.status(400).json({
          error: "Invalid notice.",
        });

        return;
      }

      const now = new Date();

      const filter = {
        _id: new ObjectId(id),

        version,

        deletedAt: null,

        status: "released",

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
      };

      const row = await notices.findOne(filter, {
        projection: {
          publishAt: 1,

          expiresAt: 1,

          reminder: 1,

          category: 1,

          assignmentDueAt: 1,

          "exam.start": 1,
        },
      });

      if (!row) {
        res.status(404).json({
          error: "Notice unavailable.",
        });

        return;
      }

      // ======================================================
// AUTOMATIC EXAM REMINDER PROTECTION
// ======================================================

if (
  row.category === "Exam" &&
  Number.isSafeInteger(
    row.exam?.start,
  )
) {
  res.status(409).json({
    error:
      "Exam reminders follow the exam start time.",
  });

  return;
}

      // ==========================================
      // Prevent Manual Assignment Reminder
      // ==========================================

      if (row.category === "Assignment" && row.assignmentDueAt) {
        res.status(409).json({
          error: "Reminders follow the assignment deadline.",
        });

        return;
      }
      // ====================================
      // Current Reminder
      // ====================================

      const old = row.reminder?.version === version ? row.reminder : null;

      // ====================================
      // Load Reminder
      // ====================================

      if (action === "load") {
        res.json({
          reminder: old,
        });

        return;
      }

      // ====================================
      // Prevent Concurrent Update
      // ====================================

      if (revision !== (old?.revision ?? null)) {
        res.status(409).json({
          error: "Reload reminder.",
        });

        return;
      }

      const cancel = action === "cancel";

      // ====================================
      // Validate Reminder Schedule
      // ====================================

      if (
        cancel
          ? !old?.due
          : action !== "save" ||
            !kinds.includes(kind) ||
            !Number.isSafeInteger(due) ||
            due > 8640000000000000 ||
            due <= Math.max(Date.now(), +row.publishAt) ||
            (row.expiresAt && due > +row.expiresAt)
      ) {
        res.status(400).json({
          error: "Invalid reminder time or type.",
        });

        return;
      }

      // ====================================
      // Prevent Duplicate Schedule
      // ====================================

      if (!cancel && old?.kind === kind && old.due === due) {
        res.json({
          reminder: old,
        });

        return;
      }

      // ====================================
      // Prepare Reminder
      // ====================================

      const reminder = {
        version,

        kind: cancel ? old.kind : kind,

        due: cancel ? null : due,

        revision: new ObjectId().toHexString(),

        at: now,
      };

      // ====================================
      // Save Reminder
      // ====================================

      const result = await notices.updateOne(
        {
          ...filter,

          "reminder.revision": row.reminder?.revision ?? null,
        },
        {
          $set: {
            reminder,
          },
        },
      );

      if (!result.matchedCount) {
        res.status(409).json({
          error: "Reload reminder.",
        });

        return;
      }

      // ====================================
      // Real-Time Refresh
      // ====================================

      refreshNotifications();

      res.json({
        reminder,
      });
    });

    return router;
  }

  // ========================================
  // STUDENT SOCKET TICKET
  // ========================================

  router.post("/ticket", (_req, res) => {
    res.json({
      ticket: issueTicket(String(res.locals.user._id)),
    });
  });

  // ========================================
  // LOAD STUDENT PREFERENCES
  // ========================================

  async function prefs(user: ObjectId) {
    const data = await settings.findOne(
      {
        _id: user,
      },
      {
        projection: {
          _id: 0,
        },
      },
    );

    return {
      ...defaults,
      ...data,
    };
  }

  // ========================================
  // GET NOTIFICATION PREFERENCES
  // ========================================

  router.get("/preferences", async (_req, res) => {
    const data = await prefs(res.locals.user._id);

    res.json(data);
  });

  // ========================================
  // SAVE NOTIFICATION PREFERENCES
  // ========================================

  router.post("/preferences", async (req, res) => {
    const user: ObjectId = res.locals.user._id;

    if (!keys.every((key) => typeof req.body?.[key] === "boolean")) {
      res.status(400).json({
        error: "Invalid preferences.",
      });

      return;
    }

    const data = {
      ...defaults,
    };

    for (const key of keys) {
      data[key] = req.body[key];
    }

    await settings.updateOne(
      {
        _id: user,
      },
      {
        $set: data,
      },
      {
        upsert: true,
      },
    );

    // Refresh all connected devices
    // belonging to the current student.

    refreshNotifications(String(user));

    res.json(data);
  });
  // ==========================================
  // Notification and Automatic Reminder Scope
  // ==========================================

  async function scope(user: ObjectId) {
    // ========================================
    // Preferences and Accessible Notices
    // ========================================

    const [p, rows] = await Promise.all([
      prefs(user),

      notices
        .find(await visible(user), {
         projection: {
  version: 1,

  publishAt: 1,

  updatedAt: 1,

  category: 1,

  assignmentDueAt: 1,

  reminder: 1,

  activity: 1,

  "exam.start": 1,

  "exam.cancelled": 1,
}
        })
        .toArray(),
    ]);

    const current = new Map<string, Source>();

    const now = Date.now();

    // ========================================
    // Process Accessible Notices
    // ========================================

    for (const row of rows) {
      const base = String(row._id) + ":" + row.version;

      // ======================================
      // Register Notification Source
      // ======================================

      const add = (
        key: string,

        publishAt: Date,

        prefix = "",
      ) => {
        current.set(key, {
          _id: row._id,

          version: row.version,

          publishAt,

          prefix,
        });
      };

      // ======================================================
// BATCH 13.7 AND 13.8
// AUTOMATIC EXAM NOTIFICATIONS
// ======================================================

if (
  row.category === "Exam" &&
  Number.isSafeInteger(
    row.exam?.start,
  )
) {
  // ====================================================
  // EXAM INFORMATION
  // ====================================================

  const start = row.exam.start;

  const cancelled =
    row.exam.cancelled === true;

  const action =
    row.activity?.[
      "v" + row.version
    ]?.action;

  const changed =
    cancelled ||
    action === "Updated" ||
    action === "Rescheduled";

  // ====================================================
  // BANGLADESH EXAM TIME
  // ====================================================

  const when =
    format.format(start) +
    " Dhaka";

  // ====================================================
  // NOTIFICATION TIMESTAMP
  // ====================================================

  const at =
    changed &&
    row.updatedAt instanceof Date
      ? row.updatedAt
      : row.publishAt;

  // ====================================================
  // EXAM PUBLISH AND CHANGE NOTIFICATIONS
  // ====================================================

  if (
    changed
      ? p.changes
      : p.notices
  ) {
    const prefix =
      cancelled
        ? ""
        : action === "Rescheduled"
          ? "Exam rescheduled · "
          : action === "Updated"
            ? "Exam updated · "
            : "Exam · ";

    add(
      "notice:" + base,

      at,

      cancelled
        ? ""
        : prefix +
          when +
          " — ",
    );
  }

  // ====================================================
  // AUTOMATIC EXAM REMINDERS
  // ====================================================

  if (
    !cancelled &&
    p.exams &&
    start > now
  ) {
    for (
      const h of [3, 24, 72] as const
    ) {
      const trigger =
        start - h * 3600000;

      // ================================================
      // CHECK STUDENT PREFERENCES
      // ================================================

      if (
        !p[`h${h}`] ||
        trigger > now
      ) {
        continue;
      }

      // ================================================
      // PREVENT RETROACTIVE REMINDERS
      // ================================================

      if (trigger > +at) {
        add(
          "exam:" +
            base +
            ":" +
            h,

          new Date(trigger),

          "Exam reminder · " +
            when +
            " — ",
        );
      }

      // Only the closest applicable reminder
      // remains active.

      break;
    }
  }

  // ====================================================
  // PREVENT DUPLICATE GENERIC NOTIFICATIONS
  // ====================================================

  continue;
}

      // ======================================
      // Normal Published Notification
      // ======================================

      if (p.notices) {
        add(
          "notice:" + base,

          row.publishAt,
        );
      }

      // ======================================
      // Automatic Assignment Detection
      // ======================================

      const automaticAssignment =
        row.category === "Assignment" && row.assignmentDueAt instanceof Date;

      // ======================================
      // Build Automatic Assignment Reminder
      // ======================================

      const reminder = automaticAssignment
        ? {
            kind: "Assignment",

            due: row.assignmentDueAt.getTime(),

            version: row.version,

            revision: "auto-" + row.assignmentDueAt.getTime(),

            at: row.publishAt,
          }
        : row.reminder;

      // ======================================
      // Validate Reminder Version
      // ======================================

      if (!reminder || reminder.version !== row.version) {
        continue;
      }

      const key = base + ":" + reminder.revision;

      const at = Math.max(
        +row.publishAt,

        +reminder.at,
      );

      const date = reminder.due ? format.format(reminder.due) + " Dhaka" : "";

      // ======================================
      // Manual Schedule Change Notifications
      // ======================================

      if (
        !automaticAssignment &&
        p.changes &&
        (!reminder.due || now < reminder.due)
      ) {
        add(
          "change:" + key,

          new Date(at),

          reminder.kind +
            (reminder.due ? " · " + date : " reminder cancelled") +
            " — ",
        );
      }

      // ======================================
      // Check Student Preferences
      // ======================================

      const enabled =
        reminder.kind === "Exam"
          ? p.exams
          : reminder.kind === "Assignment"
            ? p.assignments
            : p.deadlines;

      // ======================================
      // Skip Disabled or Expired Reminders
      // ======================================

      if (!enabled || !reminder.due || now >= reminder.due) {
        continue;
      }

      // ======================================
      // Automatic Reminder Calculation
      // ======================================

      for (const hours of [3, 24, 72] as const) {
        const start = reminder.due - hours * 3600000;

        const preference = `h${hours}` as const;

        if (p[preference] && now >= start) {
          // Remove the previous schedule
          // change from the active inbox.

          current.delete("change:" + key);

          // Generate a stable source ID.
          // Repeated syncs reuse the same ID.

          const source = "reminder:" + key + ":" + hours;

          // ==================================
          // Reminder Notification Title
          // ==================================

          const prefix = reminder.kind + " reminder · " + date + " — ";

          // ==================================
          // Register Reminder
          // ==================================

          add(
            source,

            new Date(Math.max(at, start)),

            prefix,
          );

          // Keep only the latest applicable
          // reminder window.

          break;
        }
      }
    }

    // ========================================
    // Return Authorized Notification Scope
    // ========================================

    return {
      current,

      filter: {
        user,

        source: {
          $in: [...current.keys()],
        },
      },
    };
  }
  // ========================================
  // SYNC NOTIFICATIONS
  // ========================================

  router.post("/sync", async (_req, res) => {
    const user: ObjectId = res.locals.user._id;

    const { current, filter } = await scope(user);

    const existing = await items.distinct("source", filter);

    const seen = new Set(existing);

    const missing = [...current].filter(([key]) => !seen.has(key));

    let added = 0;

    if (missing.length) {
      const result = await items.bulkWrite(
        missing.map(([source, row]) => ({
          updateOne: {
            filter: {
              user,
              source,
            },

            update: {
              $setOnInsert: {
                publishedAt: row.publishAt,

                readAt: null,
              },
            },

            upsert: true,
          },
        })),
        {
          ordered: false,
        },
      );

      added = result.upsertedCount;
    }

    const unread = await items.countDocuments({
      ...filter,

      readAt: null,
    });

    res.json({
      added,
      unread,
    });
  });

  // ========================================
  // NOTIFICATION HISTORY
  // ========================================

  router.get("/", async (req, res) => {
    const user: ObjectId = res.locals.user._id;

    const page = Number(req.query.page ?? 1);

    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) {
      res.status(400).json({
        error: "Invalid page.",
      });

      return;
    }

    const { current, filter } = await scope(user);

    // ====================================
    // Read Status Filter
    // ====================================

    const state = req.query.state ?? "all";

    if (state !== "all" && state !== "read" && state !== "unread") {
      res.status(400).json({
        error: "Invalid filter.",
      });

      return;
    }

    const query =
      state === "all"
        ? filter
        : {
            ...filter,

            readAt:
              state === "read"
                ? {
                    $ne: null,
                  }
                : null,
          };

    const size = 20;

    const [list, unread] = await Promise.all([
      items
        .find(query)
        .sort({
          publishedAt: -1,
          _id: -1,
        })
        .skip((page - 1) * size)
        .limit(size + 1)
        .toArray(),

      items.countDocuments({
        ...filter,

        readAt: null,
      }),
    ]);

    const slice = list.slice(0, size);

    const ids = slice.map((item) => current.get(item.source)!._id);

    // ====================================
    // Verify Current Notice Access
    // ====================================

    const details = await notices
      .find(
        {
          $and: [
            await visible(user),

            {
              _id: {
                $in: ids,
              },
            },
          ],
        },
        {
          projection: {
            title: 1,
            category: 1,
            priority: 1,
            version: 1,
          },
        },
      )
      .toArray();

    const lookup = new Map(details.map((row) => [String(row._id), row]));

    // ====================================
    // Prepare Notification Rows
    // ====================================

    const rows = slice.flatMap((item) => {
      const original = current.get(item.source)!;

      const row = lookup.get(String(original._id));

      if (!row || row.version !== original.version) {
        return [];
      }

      return [
        {
          _id: item._id,

          noticeId: row._id,

          version: row.version,

          title: original.prefix + row.title,

          category: row.category,

          priority: row.priority ?? "Normal",

          publishedAt: item.publishedAt,

          readAt: item.readAt,
        },
      ];
    });

    res.json({
      page,

      rows,

      unread,

      more: list.length > size,
    });
  });

  // ========================================
  // UNREAD NOTIFICATION COUNT
  // ========================================

  router.get("/unread", async (_req, res) => {
    const { filter } = await scope(res.locals.user._id);

    const count = await items.countDocuments({
      ...filter,

      readAt: null,
    });

    res.json({
      count,
    });
  });

  // ========================================
  // MARK ONE OR ALL AS READ
  // ========================================

  router.post("/read", async (req, res) => {
    const { id, all } = req.body ?? {};

    const bulk = all === true;

    if (!bulk && (typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))) {
      res.status(400).json({
        error: "Invalid notification ID.",
      });

      return;
    }

    const { filter } = await scope(res.locals.user._id);

    const target = bulk
      ? filter
      : {
          ...filter,

          _id: new ObjectId(id),
        };

    const result = await items.updateMany(
      {
        ...target,

        readAt: null,
      },
      {
        $set: {
          readAt: new Date(),
        },
      },
    );

    if (
      !bulk &&
      !result.matchedCount &&
      !(await items.findOne(target, {
        projection: {
          _id: 1,
        },
      }))
    ) {
      res.status(404).json({
        error: "Notification unavailable.",
      });

      return;
    }

    const unread = await items.countDocuments({
      ...filter,

      readAt: null,
    });

    if (result.modifiedCount) {
      refreshNotifications(String(res.locals.user._id));
    }

    res.json({
      updated: result.modifiedCount,

      unread,
    });
  });

  return router;
}
