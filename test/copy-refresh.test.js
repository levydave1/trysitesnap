import {test} from 'node:test'
import assert from 'node:assert/strict'
import {patchPending,campaign,validCopy,templateOK} from '../server/copy-refresh.js'
const result={subject:'A homepage idea',body:'Hi, I’m David from SiteSnap.\n\nWould you like me to create a free homepage preview for Bright?'}
const b={lead_id:'lead',raw_id:'rec',result,original:{recipient:'lead@example.org',variables:{subject:'old',emailBody:'old body'}}}
const fresh=()=>({campaign,id:b.lead_id,status:1,email:b.original.recipient,payload:{businessId:'rec',city:'Metro',...b.original.variables}})
test('only patch first email variables and verify by re-reading; safe to retry',async()=>{
 const l=fresh()
 let count=0
 const api=async(path,data,method)=>{
   assert.equal(path,'leads/lead')
   if(data){assert.equal(method,'PATCH');assert.deepEqual(Object.keys(data.custom_variables),['subject','emailBody']);count++;Object.assign(l.payload,data.custom_variables)}
   return structuredClone(l)
 }
 for(let i=0;i<2;i++)assert.equal(await patchPending(b,api),'verified')
 assert.equal(count,1)
})
test('never update contacted, replied, wrong business or edited leads',async()=>{
 for(const patch of [{status:2},{status:-1},{timestamp_last_contact:'today'},{status_summary:{step:1}},{campaign:'other'},{email:'different'}, {email_reply_count:1},{payload:{businessId:'other'}},{payload:{businessId:'rec',subject:'edited'}}]){
 let calls=0
 assert.notEqual(await patchPending(b,async()=>{calls++;return {...fresh(),...patch}}),'verified')
 assert.equal(calls,1)
 }
})
test('readback and template are required',async()=>{
 await assert.rejects(patchPending(b,async()=>fresh()),{code:'COPY_VERIFY_FAILED'})
 assert.ok(validCopy(result))
 assert.ok(!validCopy({...result,subject:'{{unsafe}}'}))
 assert.ok(!templateOK({name:'sitesnap V1'}))
})
