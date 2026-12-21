import {addPS,positiveEvidence} from '../../server/postscript.js'
import {identity} from './input.js'
import {launch,inspectLead,domain,workers} from './scan.js'
import {draftFor} from './ranking.js'
async function call(body){
 for(let i=0;i<(body.action==='instantly_export_batch'||body.action==='daily_scan_jobs'?1:4);i++){
  try{
   const auth=await fetch(process.env.ACTIONS_ID_TOKEN_REQUEST_URL+'&audience=sitesnap-overture',{headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN},signal:AbortSignal.timeout(15000)})
   if(!auth.ok)throw Error('OIDC')
   const {value}=await auth.json()
   const r=await fetch('https://trysitesnap.com/api/overture-leads',{method:'POST',redirect:'error',body:JSON.stringify(body),headers:{Authorization:'Bearer '+value,'Content-Type':'application/json'},signal:AbortSignal.timeout(120000)})
   if(r.ok)return await r.json()
   console.log('API',r.status)
  }catch{console.log('Request failed')}
  await new Promise(resolve=>setTimeout(resolve,2000*(i+1)))
 }
 throw Error('Copy worker request failed')
}
import {clean,neutralCopy,validCopy} from '../../server/first-email-rules.js'
async function prepare(browser,job){
 const company=clean(job.company)||'your business'
 let website
 try{
  const url=new URL(/^https?:\/\//i.test(job.website)?job.website:'https://'+job.website)
  const host=domain(url)
  if(!/(^|\.)(facebook|instagram|linkedin|youtube|yelp|google|linktr|tiktok|sitesnap|trysitesnap|instantly)\./i.test(host)&&url.pathname==='/')website='https://'+url.hostname+'/'
 }catch{}
 let d,candidates=[]
 if(website){
   try{
    const {first,second,checks}=await inspectLead(browser,website)
    d=draftFor({website,company},first,second,checks)
    if(d.note==='identity')d=null
    else candidates=positiveEvidence(company,first,second,identity)
   }catch{}
 }
 if(!validCopy(d))d=neutralCopy(job)
 d=addPS(d,candidates)
 const {subject,body,type,score,importance,url,note,ranked,ps}=d
 return {id:job.id,candidates,result:{ps,subject,body,type,score,importance,url,note,proof:ranked?.[0]?.proof,metrics:ranked?.[0]?.metrics}}
}
async function daily(){
 const limit=Number(process.env.DAILY_LIMIT)
 if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('Invalid daily limit')
 const browser=await launch()
 try{
   for(let i=0;i<Math.ceil(limit/15);i++){
     const {jobs,remaining}=await call({action:'daily_scan_jobs',daily_limit:limit,run_limit:15})
     if(!remaining)break
     const results=[]
     await workers(jobs,async job=>{
       const row=await prepare(browser,job)
       results.push({...row,company:job.company,website:job.website})
     },3)
     const batch=await call({action:'instantly_export_batch',confirm:'EXPORT_VERIFIED_BATCH',daily_limit:limit,limit:15,run_limit:15,scanned:results})
     console.log({scanned:results.length,drafted:batch.drafts?.drafted,uploaded:batch.upload?.uploaded,failed:batch.upload?.failed})
     if(batch.upload?.failed||batch.drafts?.errors)throw Error('Queue batch incomplete')
   }
 }finally{await browser.close()}
}
if(process.argv[2]==='daily')await daily()
else{
 const {jobs}=await call({action:'copy_candidates',shard:Number(process.argv[2])})
 console.log('Selected',jobs.length)
 if(jobs.length){
  const browser=await launch()
  try{
   await workers(jobs,async job=>{
    const {id,candidates}=await prepare(browser,job)
    await call({action:'copy_results',results:[{id,candidates}]})
   },3)
  }finally{await browser.close()}
 }
}
