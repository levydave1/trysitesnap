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
