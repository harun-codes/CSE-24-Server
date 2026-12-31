import { MongoClient, ObjectId } from "mongodb";

const uri = process.env.MONGODB_URI;

if (!uri || process.env.MONGODB_DB !== "studymate") {
  throw new Error("Check MONGODB_URI and MONGODB_DB=studymate");
}

const client = new MongoClient(uri, {
  serverSelectionTimeoutMS: 8000,
});

const db = client.db("studymate");
const users = db.collection("users");
const id = new ObjectId();

try {
  const probe = db.collection("courses");

  try {
    await probe.insertOne({
      _id: id,
      setupProbe: true,
    });

    const result = await probe.findOne({
      _id: id,
      setupProbe: true,
    });

    if (!result) {
      throw new Error("Probe read failed");
    }
  } finally {
    await probe.deleteOne({
      _id: id,
      setupProbe: true,
    });
  }

  if (await probe.findOne({ _id: id })) {
    throw new Error("Probe cleanup failed");
  }

  console.log("Read, write and cleanup OK");

  await users.createIndex(
    { email: 1 },
    { unique: true }
  );

  await users.createIndex(
    { studentId: 1 },
    {
      unique: true,
      partialFilterExpression: {
        studentId: { $type: "string" },
      },
    }
  );

  await db.collection("sessions").createIndex(
    { token: 1 },
    { unique: true }
  );

  await db.collection("accounts").createIndex(
    {
      providerId: 1,
      accountId: 1,
    },
    {
      unique: true,
    }
  );

  for (const name of ["sessions", "accounts"]) {
    await db.collection(name).createIndex({
      userId: 1,
    });
  }

  await db.collection("verifications").createIndex({
    identifier: 1,
  });

  console.log("Auth indexes ready");
} finally {
  await client.close();
}