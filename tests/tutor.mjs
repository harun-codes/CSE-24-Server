// Run npm run build first. All data is temporary and Gemini is mocked.
import express from "express";
import { MongoClient, ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import assert from "node:assert/strict";
import { discovery } from "../dist/discovery.js";
import { reserve } from "../dist/askPdf.js";
import { filterRows } from "../dist/tutor.js";
const m = await MongoMemoryServer.create({
  binary: { version: "7.0.14" },
  instance: { args: process.platform === "win32" ? [] : ["--nounixsocket"] },
});
const c = await new MongoClient(m.getUri(), { monitorCommands: true }).connect(),
  db = c.db("test");
const u = { role: "student", status: "approved", _id: new ObjectId() };
const app = express();
app.use(
  (req, res, next) => {
    res.locals.user = u;
    next();
  },
  discovery(db, async () => []),
);
const server = app.listen(0, "127.0.0.1");
await new Promise((done) => server.once("listening", done));
const url = "http://127.0.0.1:" + server.address().port + "/tutor";
const call = globalThis.fetch;
const post = (b) =>
  call(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(b),
  });
const plan = { query: "", kind: "notice", lang: "bn", when: "any" };
let hits = 0;
globalThis.fetch = async (url, opts) => {
  hits++;
  assert.match(url, /gemini-3.1-flash-lite/);
  const body = JSON.parse(opts.body);
  assert.deepEqual(JSON.parse(body.contents[0].parts[0].text), {
    message: "নোটিশ",
    previous: plan,
  });
  return Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }],
  });
};
process.env.STUDY_AI_ENABLED = "true";
process.env.GEMINI_API_KEY = "mock";
try {
  const now = Date.now();
  const n = {
    status: "released",
    audience: "all",
    publishAt: new Date(now - 1000),
    category: "General",
    title: "Allowed",
    body: "hidden text",
    version: 1,
  };
  await db
    .collection("notices")
    .insertMany([
      n,
      { ...n, audience: "batch:other" },
      { ...n, status: "draft" },
      { ...n, publishAt: new Date(now + 100000) },
      { ...n, expiresAt: new Date(now - 1) },
      {
        ...n,
        category: "Exam",
        exam: { start: now + 300000, cancelled: true },
      },
    ]);
  u.status = "pending";
  assert.equal((await post({ plan })).status, 403);
  u.status = "approved";
  u.role = "admin";
  assert.equal((await post({ plan })).status, 403);
  u.role = "student";
  assert.equal((await post({ message: "hello" })).status, 400);
  const base = url.slice(0, -6);
  const foreign = await db.collection("notices").insertOne({
    ...n, _id:new ObjectId(), title:"Restricted", audience:"batch:other"
  });
  const bookmark = id => call(base+"/bookmarks", {
    method:"PATCH", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({kind:"notice", id:String(id),saved:true})
  });
  assert.equal((await bookmark(foreign.insertedId)).status,404);
  assert.equal((await (await call(base+"/search?q=Restricted")).json()).total,0);
  const found = await (await call(base+"/search?q=Allowed")).json();
  assert.equal(found.rows.filter(row=>row.kind==="notice").length,1);
  assert.ok(!JSON.stringify(found).includes("hidden text"));
  assert.equal((await bookmark(n._id)).ok,true);
  const saved = async () => (await (await call(base+"/bookmarks")).json()).total;
  assert.equal(await saved(),1);
  const changeAudience = audience => db.collection("notices").updateOne({_id:n._id},{$set:{audience}});
  await changeAudience("batch:other");
  assert.equal(await saved(),0);
  await changeAudience("all");
  const reads = [];
  const watch = e => {if(e.commandName==="find") reads.push(e.command.find)};
  c.on("commandStarted",watch);
  for (const kind of ["routine","calendar"]) {
    assert.equal((await post({plan:{...plan,kind}})).status,200);
  }
  c.off("commandStarted",watch);
  assert.ok(reads.length && reads.every(x=>["academicDocuments","studyAiQuota"].includes(x)),JSON.stringify(reads));
  const quick = await (await post({ plan })).json();
  assert.equal(quick.total, 1);
  assert.equal(quick.left, 10);
  assert.equal(quick.rows[0].searchText, undefined);
  assert.equal(
    (await (await post({ plan: { ...plan, kind: "exam" } })).json()).total,
    0,
  );
  assert.equal(hits, 0);
  const ai = await (
    await post({ message: "নোটিশ", previous: {...plan,privateNote:"omit"}, consent: true })
  ).json();
  assert.equal(ai.left, 9);
  assert.equal(ai.total, 1);
  assert.equal((await reserve(db, String(u._id))).remaining, 8);
  await db
    .collection("studyAiQuota")
    .updateOne({}, { $set: { ["users." + u._id]: 10 } });
  assert.equal(
    (await (await post({ message: "AI", consent: true })).json()).left,
    0,
  );
  assert.equal(hits, 1);
  assert.equal((await (await post({ plan })).json()).total, 1);
  const rows = [
    { kind: "course", title: "CSE 303", subtitle: "Database" },
    { kind: "material", title: "Normalization", subtitle: "CSE 303" },
  ];
  assert.equal(
    filterRows(rows, {
      ...plan,
      kind: "material",
      query: "Database Normalization",
    }).length,
    1,
  );
  assert.equal(
    filterRows(
      [{ kind: "exam", at: Date.parse("2027-01-01T18:01Z") }],
      { ...plan, kind: "exam", when: "tomorrow" },
      Date.parse("2027-01-01T17:59Z"),
    ).length,
    1,
  );
  console.log("Batch 23 tutor tests passed");
} finally {
  globalThis.fetch = call;
  server.close();
  await c.close();
  await m.stop();
}
