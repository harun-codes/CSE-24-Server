import {
  MongoClient,
  ObjectId,
} from "mongodb";

import { hashPassword } from "better-auth/crypto";

const uri = process.env.MONGODB_URI;

const email = process.env.ADMIN_EMAIL
  ?.trim()
  .toLowerCase();

const password = process.env.ADMIN_PASSWORD;

if (
  !uri ||
  process.env.MONGODB_DB !== "studymate" ||
  !email ||
  !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
  !password ||
  password.length < 16 ||
  password.length > 128
) {
  throw new Error(
    "Check database, admin email and 16-128 character password"
  );
}

const client = new MongoClient(uri, {
  serverSelectionTimeoutMS: 8000,
});

try {
  const db = client.db("studymate");

  const users = db.collection("users");

  const hash = await hashPassword(password);

  await client
    .withSession((session) =>
      session.withTransaction(async () => {
        const existingUser = await users.findOne(
          {
            $or: [
              { email },
              { role: "admin" },
            ],
          },
          { session }
        );

        if (existingUser) {
          console.log(
            "Admin or email already exists. No changes."
          );

          return;
        }

        const userId = new ObjectId();

        const now = new Date();

        await users.insertOne(
          {
            _id: userId,

            name: "StudyMate Admin",

            email,

            emailVerified: true,

            role: "admin",

            status: "approved",

            createdAt: now,

            updatedAt: now,
          },
          { session }
        );

        await db.collection("accounts").insertOne(
          {
            userId,

            accountId: userId.toHexString(),

            providerId: "credential",

            password: hash,

            createdAt: now,

            updatedAt: now,
          },
          { session }
        );

        return true;
      })
    )
    .then((created) => {
      if (created) {
        console.log("Admin created");
      }
    });
} finally {
  await client.close();
}