import {MongoMemoryServer} from 'mongodb-memory-server-core'
import {MongoClient,ObjectId} from 'mongodb'
import express from 'express'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {askPdf} from '../dist/askPdf.js'
const m=await MongoMemoryServer.create(process.platform==="win32"?{}:{instance:{args:["--nounixsocket"]}})
const c=await new MongoClient(m.getUri()).connect(), db=c.db('test')
const u={_id:new ObjectId(),role:'student',status:'approved'}
const app=express(), server=app.listen(0)
app.post('/',express.json(),(req,res,next)=>{res.locals.user=u;next()},askPdf(db))
const call=fetch.bind(globalThis)
let count=0
globalThis.fetch=async (url,opts)=>{
  assert.match(url,/gemini-3\.1-flash-lite:generateContent$/)
  const parts=JSON.parse(opts.body).contents[0].parts
  if(++count===2) assert.equal(parts[1].inlineData.mimeType,'image/jpeg')
  return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'ok'}]}}]})
}
process.env.GEMINI_API_KEY='mock'
process.env.STUDY_AI_ENABLED='true'
const id=new ObjectId(),courseId=new ObjectId(),semesterId=new ObjectId(),folderId=String(new ObjectId())
const send=(o={})=>call('http://localhost:'+server.address().port+'/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:String(id),page:2,text:"example",question:"কি?",consent:true,...o})})
try{
assert.equal((await send()).status,403)
await db.collection('academicSemesters').insertOne({_id:semesterId,batch:"CSE 24",status:"active"})
await db.collection('academicCourses').insertOne({_id:courseId,semesterId,status:'published',folders:[{id:folderId,archived:false}]})
await db.collection('studyMaterials').insertOne({_id:id,courseId,folderId,title:"Lecture",status:"published",source:{kind:'file',key:'test',bytes:1024}})
assert.equal((await send({consent:false})).status,400)
u.status='blocked';assert.equal((await send()).status,403);u.status='approved'
assert.deepEqual(await (await send()).json(),{answer:"ok",title:"Lecture",page:2,remaining:9})
const image=(await sharp({create:{width:8,height:8,channels:3,background:'white'}}).jpeg().toBuffer()).toString('base64')
assert.equal((await (await send({image,text:undefined})).json()).remaining,8)
await db.collection('studyAiQuota').updateOne({},{$set:{['users.'+u._id]:10}})
assert.equal((await (await send()).json()).remaining,0)
assert.equal(count,2)
console.log("StudyMate AI mock tests passed")
}finally{server.close();await c.close();await m.stop()}
