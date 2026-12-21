import {test} from 'node:test'
import assert from 'node:assert/strict'
import {jobFor,ruleEmail,neutralCopy} from '../server/first-email-rules.js'
import {runDailyColdOutreachBatch} from '../server/backlog-preparation.js'
import {config} from '../server/config.js'
const record={id:'recDemo',fields:{'Business Name':'Demo Homes',Website:'https://homes.example/',Category:'Real estate'}}
test('scanned copy is bound to the selected website and business',()=>{
 const job=jobFor(record),result={...neutralCopy(job),subject:'Property searches on your homepage',score:8}
 const map=new Map([[job.id,{...job,result}]])
 assert.equal(ruleEmail(record,map).subject,result.subject)
 assert.equal(ruleEmail(record,map).evidence.score,8)
 assert.notEqual(ruleEmail({...record,fields:{...record.fields,Website:'https://other.example/'}},map).subject,result.subject)
})
test('scan phase returns jobs without creating drafts or uploading leads',async()=>{
 const now=new Date()
 const approved={...record,fields:{...record.fields,'Website Quality Decision':'eligible','Source System':'outscraper',Email:'test@example.org','Lead Decision':'approved','Email Eligible':'yes','Email Status':'verified','Email Validation Status':'GOOD','Email Validation Provider':'millionverifier','Email Validation Checked At':now.toISOString()}}
 const snapshot={rawRecords:[approved],threadRecords:[]}
 const data={coldOutreachSnapshot:async()=>snapshot}
 const initial=await runDailyColdOutreachBatch({data,config},{scanOnly:true,now})
 assert.deepEqual(initial.jobs,[jobFor(approved)])
 assert.ok(!JSON.stringify(initial.jobs).includes('test@example.org'))
})
test('daily pipeline passes the same scanned copy to local storage and the mocked Instantly client',async()=>{
 const now=new Date()
 const f=config.airtable.emailThreadFields
 const approved={...record,fields:{...record.fields,'Website Quality Decision':'eligible','Source System':'overture',Email:'test@example.org','Lead Decision':'approved','Email Eligible':'yes','Email Status':'verified','Email Validation Status':'GOOD','Email Validation Provider':'millionverifier','Email Validation Checked At':now.toISOString()}}
 const rawTableId=config.airtable.rawOutscraperTableId,threadTableId=config.airtable.emailThreadsTableId
 const snapshot={rawTableId,threadTableId,rawRecords:[approved],threadRecords:[]}
 let sent,stored
 const data={coldOutreachSnapshot:async()=>snapshot,createRecord:async(table,fields)=>{
   assert.equal(table,threadTableId)
   stored=fields
   return {id:'recDraft',fields:{'Business ID':fields[f.rawBusinessRecord],'Reply Status':'draft','Draft Prompt Version':fields['Draft Prompt Version'],Subject:fields[f.subject],Body:fields[f.body]}}
 },updateRecordInTable:async()=>{}}
 const instantly={createLead:async payload=>{sent=payload;return {id:'instant-test'}}}
 const job=jobFor(approved),result={...neutralCopy(job),subject:'Home tours on your mobile homepage',score:8}
 const scanned=new Map([[job.id,{...job,result}]])
 const outcome=await runDailyColdOutreachBatch({data,config,instantly},{now,scanned})
 assert.equal(outcome.upload.uploaded,1)
 assert.equal(stored[f.subject],result.subject)
 assert.equal(stored['SiteSnap Evidence'].score,8)
 assert.equal(sent.custom_variables.subject,result.subject)
 assert.equal(sent.custom_variables.emailBody,result.body)
})
