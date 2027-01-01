import {MongoMemoryServer} from 'mongodb-memory-server-core'
import {MongoClient,ObjectId} from 'mongodb'
import express from 'express'
import {discovery} from '../dist/discovery.js'
import assert from 'node:assert/strict'
import {run,jobs} from '../dist/jobs.js'
import {reserve} from '../dist/askPdf.js'
const m=await MongoMemoryServer.create({binary:{version:'7.0.14'},instance:{args:process.platform==='win32'?[]:['--nounixsocket']}})
const c=await new MongoClient(m.getUri(),{monitorCommands:true}).connect(),db=c.db("bench")
const users=Array.from({length:43},(_,i)=>({_id:new ObjectId(),role:'student',status:'approved',emailVerified:true,email:'s'+i+'@example.invalid'}))
const app=express()
process.env.STUDY_JOB_SECRET=crypto.randomUUID()
app.post('/job',jobs(db))
app.use((req,res,next)=>{res.locals.user=users[Number(req.query.i)];next()},discovery(db,async()=>[]))
const server=app.listen(0,'127.0.0.1')
try{
await db.collection('users').insertMany(users)
await db.collection('devicePrefs').insertMany(users.map(u=>({_id:u._id,email:true})))
const now=new Date(); now.setUTCHours(16,1,0,0);if(now>Date.now())now.setUTCDate(now.getUTCDate()-1)
await db.collection('notices').insertMany(Array.from({length:100},(_,i)=>({status:'released',audience:'all',title:'Lesson '+i,body:'study',publishAt:new Date(+now-200000-i),category:'General',version:1})))
let counts={}
c.on('commandStarted',e=>{if(e.commandName==='find')counts[e.command.find]=(counts[e.command.find]||0)+1})
const arr=[],sent=new Set(),receipts=[]
for(let i=0;i<10;i++){const r=await run(db,5,now);arr.push(r.length);r.forEach(x=>{sent.add(x.to);receipts.push(x.receipt)})}
console.log('Digest',arr,'unique',sent.size,counts)
assert.equal(sent.size,43)
assert.equal(new Set(receipts).size,43)
assert.deepEqual(arr,[5,5,5,5,5,5,5,5,3,0])
const statusURL="http://127.0.0.1:"+server.address().port+"/job?mode=status"
assert.equal((await fetch(statusURL,{method:"POST"})).status,403)
assert.deepEqual(await (await fetch(statusURL,{method:"POST",headers:{Authorization:"Bearer "+process.env.STUDY_JOB_SECRET}})).json(),{version:25})
const ack=async ids=>fetch('http://127.0.0.1:'+server.address().port+'/job?mode=ack',{method:'POST',headers:{Authorization:'Bearer '+process.env.STUDY_JOB_SECRET,'X-Study-Receipts':ids.join(',')}})
assert.equal((await ack(['bad'])).status,400)
for(let i=0;i<40;i+=5)assert.ok((await ack(receipts.slice(i,i+5))).ok)
assert.ok((await ack(receipts.slice(0,5))).ok)
assert.equal(await db.collection('devicePrefs').countDocuments({digestDay:{$exists:true}}),40)
const retry=async minutes=>run(db,5,new Date(+now+minutes*60000))
assert.equal((await retry(9)).length,0)
assert.deepEqual((await retry(11)).map(x=>x.receipt).sort(),receipts.slice(40).sort())
assert.equal((await retry(22)).length,3)
assert.equal((await retry(33)).length,0)
assert.equal((await retry(120)).length,0)
assert.equal((await retry(-2)).length,0)
for(const mode of ['search','quick','quick','quick']){
counts={}
const data=await Promise.all(users.map(async(u,i)=>{
const start=performance.now()
const resp=await fetch('http://127.0.0.1:'+server.address().port+(mode==='search'?'/search?q=Lesson&':'/tutor?')+'i='+i,mode==='search'?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan:{kind:'notice',query:'',when:'any',lang:'en'}})})
const j=await resp.json()
return {ms:Math.round(performance.now()-start),state:j.error||j.total||resp.status}
}))
assert.equal(data.filter(x=>x.state===100).length,43)
console.log(mode,Object.fromEntries([...new Set(data.map(x=>x.state))].map(k=>[k,data.filter(x=>x.state===k).length])),data.sort((a,b)=>a.ms-b.ms)[40].ms,counts)
}
const slots=await Promise.all(users.map(u=>reserve(db,String(u._id))))
assert.equal(slots.filter(x=>!x.error).length,15)
console.log('AI granted',slots.filter(x=>!x.error).length,'busy',slots.filter(x=>x.error).length)
}finally{server.close();await c.close();await m.stop()}
