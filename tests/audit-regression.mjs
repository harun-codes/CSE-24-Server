// npm run build && node tests/audit-regression.mjs
import express from "express";
import assert from "node:assert/strict";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import { MongoClient, ObjectId } from "mongodb";
import { discovery } from "../dist/discovery.js";
import { noticeBoard } from "../dist/notice-board.js";

const mongo = await MongoMemoryServer.create({
  binary: {version:"7.0.14"},
  instance: {args:process.platform==="win32"?[]:["--nounixsocket"]},
});
const client = await new MongoClient(mongo.getUri()).connect();
const db = client.db("regression");
const app = express();
const user = {_id:new ObjectId(),role:"student",status:"approved"};
app.use((req,res,next)=>{res.locals.user=user;next()});
app.use("/notices",noticeBoard(db,false));
app.use(discovery(db,async()=>[]));
const server = app.listen(0,"127.0.0.1");
try {
  await db.collection("users").insertOne(user);
  const url = "http://127.0.0.1:"+server.address().port;
  async function find(path,body) {
    const r = await fetch(url+path,body && {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    assert.equal(r.status,200,path);
    return (await r.json()).rows.map(row=>row.title);
  }
  const quick = query => find("/tutor",{plan:{kind:"all",query,when:"any",lang:"en"}});
  const row = (title,category="General",age=0) => ({
    title,body:"",category,status:"released",audience:"all",
    publishAt:new Date(Date.now()-1000-age),version:1,
  });
  const notices=db.collection("notices");
  await notices.insertMany(["C++","CSE 303","Physics"].map(t=>row(t)));
  assert.deepEqual(await quick("C++"),["C++"]);
  assert.deepEqual(await quick("???"),[]);
  assert.deepEqual(await quick("+++"),[]);
  assert.equal((await quick("")).length,3);
  assert.deepEqual(await quick("CSE ৩০৩"),["CSE 303"]);
  assert.deepEqual(await find("/search?q="+encodeURIComponent("CSE ৩০৩")),["CSE 303"]);
  for (const category of ["Assignment","General"]) {
    await notices.deleteMany({});
    const other=category==="Assignment"?"General":"Assignment";
    await notices.insertMany([
      {...row("Old",category,60000),assignmentDueAt:new Date(Date.now()+60000)},
      ...Array.from({length:21},(_,i)=>row("New "+i,other)),
      {...row("Hidden",category),status:"draft"},
      {...row("Private",category),audience:"batch:other"}
    ]);
    const query=category==="Assignment"?"view=live&category=Assignment":"view=bulletins";
    assert.deepEqual(await find("/notices?page=1&"+query),["Old"]);
    assert.equal((await find("/notices?page=1&view=live")).length,20);
  }
  console.log("PASS search, overview pagination and visibility");
} finally {
  server.close();
  await client.close();
  await mongo.stop();
}
