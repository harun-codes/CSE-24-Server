import test from "node:test";

import assert from "node:assert/strict";

import { once } from "node:events";

import { randomBytes } from "node:crypto";

import { MongoClient, ObjectId } from "mongodb";

import {
  MongoMemoryReplSet,
} from "mongodb-memory-server-core";

import { createApp } from "../src/app.ts";

import { authHandler } from "../src/auth.ts";

test("StudyMate permissions", async (t) => {

  // ====================================================
  // 01. Create Temporary MongoDB
  // ====================================================

  const mongo = await MongoMemoryReplSet.create({
    binary: {
      version: "7.0.14",
    },

    replSet: {
      count: 1,
      storageEngine: "wiredTiger",
    },

    instanceOpts:
      process.platform === "win32"
        ? []
        : [
            {
              args: ["--nounixsocket"],
            },
          ],
  });

  const client = new MongoClient(
    mongo.getUri()
  );

  let server;

  // ====================================================
  // 02. Cleanup After Testing
  // ====================================================

  t.after(async () => {
    if (server) {
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }

    await client.close();

    await mongo.stop();
  });

  // ====================================================
  // 03. Temporary Environment Configuration
  // ====================================================

  const origin = "http://localhost:3000";

  const password =
    randomBytes(20).toString("hex");

  Object.assign(process.env, {
    NODE_ENV: "test",

    MONGODB_URI: mongo.getUri(),

    MONGODB_DB: "studymate",

    BETTER_AUTH_SECRET:
      randomBytes(32).toString("hex"),

    BETTER_AUTH_URL:
      "http://localhost:5000",

    CLIENT_ORIGIN: origin,

    ADMIN_EMAIL: "admin@example.com",

    ADMIN_PASSWORD: password,

    GOOGLE_CLIENT_ID: "",

    GOOGLE_CLIENT_SECRET: "",
  });

  // ====================================================
  // 04. Database Setup and Admin Creation
  // ====================================================

  await import("../src/setup-db.ts");

  await import("../src/seed-admin.ts");

  await client.connect();

  // ====================================================
  // 05. Start Temporary Express Server
  // ====================================================

  server = createApp(
    undefined,
    authHandler(client)
  ).listen(0, "127.0.0.1");

  await once(server, "listening");

  const base =
    "http://127.0.0.1:" +
    server.address().port +
    "/api";

  // ====================================================
  // 06. Reusable API Testing Function
  // ====================================================

  async function call(
    path,
    expected,
    actor = {},
    body,
    method = body ? "POST" : "GET"
  ) {
    const headers = {
      origin,
    };

    if (actor.cookie) {
      headers.cookie = actor.cookie;
    }

    if (actor.token) {
      headers.authorization =
        "Bearer " + actor.token;
    }

    if (body) {
      headers["content-type"] =
        "application/json";
    }

    const res = await fetch(
      base + path,
      {
        method,

        headers,

        body: JSON.stringify(body),
      }
    );

    const data = await res
      .json()
      .catch(() => null);

    assert.equal(
      res.status,
      expected,

      method +
        " " +
        path +
        " returned " +
        res.status
    );

    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    return {
      data,
      cookie,
    };
  }

  // ====================================================
  // 07. Registration and Login Helper
  // ====================================================

  async function login(
    name,
    signup = false
  ) {
    const path = signup
      ? "/auth/sign-up/email"
      : "/auth/sign-in/email";

    const body = {
      email: name + "@example.com",

      password,
    };

    if (signup) {
      body.name = name;
    }

    const { cookie } = await call(
      path,
      200,
      {},
      body
    );

    assert.ok(cookie);

    const { data } = await call(
      "/auth/token",
      200,
      {
        cookie,
      }
    );

    assert.ok(data.token);

    return {
      cookie,
      token: data.token,
    };
  }

  // ====================================================
  // 08. Guest Access Testing
  // ====================================================

  for (const path of [
    "/me",
    "/account/status",
    "/admin/check",
    "/admin/students",
  ]) {
    await call(path, 401);
  }

  // Invalid Token

  await call(
    "/me",
    401,
    {
      token: "invalid",
    }
  );

  t.diagnostic(
    "Guest and invalid token OK"
  );

  // ====================================================
  // 09. Create Test Accounts
  // ====================================================

  const admin = await login("admin");

  const student = await login(
    "student",
    true
  );

  const other = await login(
    "other",
    true
  );

  // ====================================================
  // 10. Check Student Account Status
  // ====================================================

  const status = async () =>
    (
      await call(
        "/account/status",
        200,
        student
      )
    ).data;

  const user = await status();

  assert.equal(
    user.role,
    "student"
  );

  assert.equal(
    user.status,
    "pending"
  );

  assert.ok(user._id);

  // Admin Access

  await call(
    "/admin/check",
    200,
    admin
  );

  // Pending Student Access

  await call(
    "/me",
    403,
    student
  );

  await call(
    "/admin/students",
    403,
    student
  );

  t.diagnostic(
    "Admin and pending student OK"
  );

  // ====================================================
  // 11. Student Application Helper
  // ====================================================

  const apply = (
    actor,
    studentId,
    code
  ) =>
    call(
      "/student/apply",
      code,
      actor,
      {
        studentId,
      }
    );

  // ====================================================
  // 12. Student Review Helper
  // ====================================================

  const review = (
    actor,
    next,
    code,
    reason = ""
  ) =>
    call(
      "/admin/students/" + user._id,
      code,
      actor,

      {
        studentId: "24001",

        status: next,

        reason,
      },

      "PATCH"
    );

  // ====================================================
  // 13. Student ID Validation
  // ====================================================

  // Admin cannot submit student application

  await apply(
    admin,
    "24001",
    403
  );

  // Invalid Student ID

  await apply(
    student,
    "abc",
    400
  );

  // Valid Student ID

  await apply(
    student,
    "24001",
    200
  );

  // Duplicate Student ID

  await apply(
    other,
    "24001",
    409
  );

  // Duplicate Application

  await apply(
    student,
    "24002",
    409
  );

  // Student cannot approve their own account

  await review(
    student,
    "approved",
    403
  );

  // Admin can view submitted applications

  const list = (
    await call(
      "/admin/students",
      200,
      admin
    )
  ).data;

  assert.ok(
    list.some(
      (s) =>
        s._id === user._id &&
        s.studentId === "24001"
    )
  );

  t.diagnostic(
    "Student ID and duplicate checks OK"
  );

  // ====================================================
  // 14. Student Rejection
  // ====================================================

  // Rejection without reason must fail

  await review(
    admin,
    "rejected",
    400
  );

  // Rejection with reason

  await review(
    admin,
    "rejected",
    200,
    "Check ID"
  );

  const rejected = await status();

  assert.equal(
    rejected.status,
    "rejected"
  );

  assert.equal(
    rejected.reason,
    "Check ID"
  );

  // Student ID released after rejection

  assert.equal(
    rejected.studentId,
    undefined
  );

  // Rejected student cannot access private API

  await call(
    "/me",
    403,
    student
  );

  // ====================================================
  // 15. Student Reapplication
  // ====================================================

  await apply(
    student,
    "24001",
    200
  );

  // ====================================================
  // 16. Student Approval
  // ====================================================

  await review(
    admin,
    "approved",
    200
  );

  // Duplicate approval must fail

  await review(
    admin,
    "approved",
    409
  );

  // Approved student can access private API

  await call(
    "/me",
    200,
    student
  );

  // ==========================================
  // BATCH 20.2 — RECENT PDF TEST
  // ==========================================

  {
    const url = "/study/recent-pdfs";

    await call(url, 403, admin);

    const db = client.db("studymate");

    const semesterId = new ObjectId();

    const courseId = new ObjectId();

    const folderId = String(
      new ObjectId(),
    );

    await db
      .collection("academicSemesters")
      .insertOne({
        _id: semesterId,

        status: "active",

        batch: "CSE 24",
      });

    const courses = db.collection(
      "academicCourses",
    );

    await courses.insertOne({
      _id: courseId,

      semesterId,

      status: "published",

      code: "CSE 305",

      folders: [
        {
          id: folderId,

          name: "Slides",

          archived: false,
        },
      ],
    });

    await db
      .collection("studyMaterials")
      .insertMany(
        [
          {},
          {},
          {},
          {},
          { status: "draft" },
          { deletedAt: new Date() },
        ].map((extra, i) => ({
          courseId,

          folderId,

          status: "published",

          deletedAt: null,

          title: "PDF " + i,

          createdAt: new Date(1000 + i),

          source: {
            kind: "file",

            key: "test",

            bytes: 42,
          },

          ...extra,
        })),
      );

    const { data } = await call(
      url,
      200,
      student,
    );

    assert.deepEqual(
      data.map((x) => x.title),

      ["PDF 3", "PDF 2", "PDF 1"],
    );

    assert.ok(
      data.every(
        (x) => !("source" in x),
      ),
    );

    await courses.updateOne(
      { _id: courseId },

      {
        $set: {
          "folders.0.archived": true,
        },
      },
    );

    assert.deepEqual(
      (
        await call(
          url,
          200,
          student,
        )
      ).data,

      [],
    );
  }

  // Approved student cannot access admin API

  await call(
    "/admin/check",
    403,
    student
  );

  await call(
    "/admin/students",
    403,
    student
  );

  // Student cannot suspend another account

  await review(
    student,
    "suspended",
    403,
    "Test"
  );

  t.diagnostic(
    "Rejection, reapplication and approval OK"
  );

  // ====================================================
  // 17. Student Suspension
  // ====================================================

  await review(
    admin,
    "suspended",
    200,
    "Test"
  );

  assert.equal(
    (await status()).status,
    "suspended"
  );

  // Existing token must lose private access

  await call(
    "/me",
    403,
    student
  );

  // Suspended student cannot reapply

  await apply(
    student,
    "24002",
    403
  );

  // ====================================================
  // 18. Restore Student
  // ====================================================

  await review(
    admin,
    "approved",
    200
  );

  await call(
    "/me",
    200,
    student
  );

  t.diagnostic(
    "Suspension and restore OK"
  );

  // ====================================================
  // 19. Logout Testing
  // ====================================================

  await call(
    "/auth/sign-out",
    200,
    {
      cookie: student.cookie,
    },
    {}
  );

  // Previous JWT must no longer grant access

  await call(
    "/me",
    401,
    {
      token: student.token,
    }
  );

  await call(
    "/account/status",
    401,
    {
      token: student.token,
    }
  );

  t.diagnostic(
    "Logout invalidates access OK"
  );

  // ====================================================
  // 20. Expired Session Testing
  // ====================================================

  const fresh = await login(
    "student"
  );

  await call(
    "/me",
    200,
    fresh
  );

  const db = client.db("studymate");

  const record = await db
    .collection("users")
    .findOne({
      email: "student@example.com",
    });

  // Expire only the temporary test student's session

  const expired = await db
    .collection("sessions")
    .updateMany(
      {
        userId: record._id,
      },
      {
        $set: {
          expiresAt: new Date(0),
        },
      }
    );

  assert.ok(
    expired.modifiedCount > 0
  );

  // Expired session must be rejected

  await call(
    "/me",
    401,
    {
      token: fresh.token,
    }
  );

  // Admin session must remain active

  await call(
    "/admin/check",
    200,
    admin
  );

  t.diagnostic(
    "Expired session OK"
  );
});