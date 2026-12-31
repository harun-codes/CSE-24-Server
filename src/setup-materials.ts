import { MongoClient } from "mongodb";
import { setupMaterials } from "./materials.js";

const uri = process.env.MONGODB_URI?.trim();

if (!uri || process.env.MONGODB_DB !== "studymate") {
  throw new Error(
    "Check MONGODB_URI and MONGODB_DB=studymate"
  );
}

const client = new MongoClient(uri, {
  serverSelectionTimeoutMS: 8000,
});

try {
  await setupMaterials(client.db("studymate"));

  console.log("Study materials indexes ready");
} finally {
  await client.close();
}