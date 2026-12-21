import {addPS} from './postscript.js'
import {neon} from '@neondatabase/serverless'
import {config} from './config.js'
export const campaign=config.emailExport.campaignId
export async function instant(path,body,method=body?'POST':'GET'){
 const response=await fetch('https://api.instantly.ai/api/v2/'+path,{method,redirect:'error',headers:{Authorization:'Bearer '+process.env.INSTANTLY_API_KEY,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)})
 if(!response.ok)throw Object.assign(Error('Instantly '+response.status),{code:'INSTANTLY_'+response.status})
 return response.json()
}
export const pendingQuery={campaign,filter:'FILTER_VAL_NOT_CONTACTED',limit:100}
export function vars(l){
 return l.custom_variables||l.payload?.custom_variables||l.payload||{}
}
export async function auditCopy(data,backup=false){
 const c=await instant('campaigns/'+campaign)
 const pending=[]
 let cursor
 do{
   const page=await instant('leads/list',{...pendingQuery,starting_after:cursor})
   pending.push(...page.items)
   cursor=page.next_starting_after
   if(pending.length>5000)throw Error('Unexpected campaign size')
 }while(cursor)
 const rows=await data.listRecords(config.airtable.emailThreadsTableId,{fields:['Reply Status','Gmail Thread ID','Instantly Lead ID','Business ID','Subject','Body','Sent At','Direction','To Email','Business Name','Draft Prompt Version','SiteSnap Evidence']})
 const first=c.sequences?.[0]?.steps?.[0]?.variants||[]
 if(backup)return saveSnapshot(c,rows,pending)
 const counts={}
 for(const l of pending){
   const key=JSON.stringify([l.status,Object.keys(l.status_summary||{}),Object.keys(vars(l)).sort(),!!l.timestamp_last_contact,!!l.website])
   counts[key]=(counts[key]||0)+1
 }
 const threads=rows.filter(r=>['draft','queued'].includes(r.fields['Reply Status']))
 const ids=new Set(pending.map(l=>l.id))
 return {steps:c.sequences.map(s=>s.steps.map(t=>t.variants.map(v=>({ps:/\bp\.?\s*s\.?\s*<br/i.test(v.body),unsubscribe:/unsubscribe_instantly/i.test(v.body)})))),name:c.name,status:c.status,first:first.map(v=>({subject:v.subject,body:v.body,disabled:v.v_disabled})),total:pending.length,counts,keys:Object.keys(pending[0]||{}),payload:Object.keys(pending[0]?.payload||{}),drafts:threads.filter(r=>r.fields['Reply Status']==='draft').length,linked:threads.filter(r=>ids.has(r.fields['Gmail Thread ID']||r.fields['Instantly Lead ID'])).length}
}
export const db=()=>neon(process.env.DATABASE_URL)
export function templateOK(c){
 const variants=c.sequences?.[0]?.steps?.[0]?.variants?.filter(x=>!x.v_disabled)
 return c.name==='sitesnap V1'&&variants?.length===1&&variants[0].subject==='{{subject}}'&&variants[0].body.includes('{{emailBody}}')
}
export function untouched(l){
 return l?.campaign===campaign&&l.status===1&&!l.timestamp_last_contact&&!l.email_reply_count&&!l.email_open_count&&!l.email_click_count&&!Object.keys(l.status_summary||{}).length&&!l.lead_interest_status&&!l.is_unsubscribed&&!l.timestamp_last_reply
}
const key=x=>String(x||'').toLowerCase().trim()
async function saveSnapshot(c,rows,pending){
 if(!templateOK(c))throw Error('Template changed')
 const sql=db()
 await sql.query("CREATE TABLE IF NOT EXISTS sitesnap_copy_ps1 (id text PRIMARY KEY, lead_id text, raw_id text, original jsonb NOT NULL, result jsonb, applied_at timestamptz, created_at timestamptz DEFAULT now())")
 const byLead=new Map(pending.map(l=>[l.id,l]))
 const blocked=new Set(rows.filter(r=>key(r.fields['Reply Status'])!=='draft').map(r=>key(r.fields['To Email'])))
 const batch=[],skips={}
 for(const r of rows){
   const f=r.fields, remote=f['Gmail Thread ID']||f['Instantly Lead ID'],l=byLead.get(remote),status=key(f['Reply Status'])
   if(status!=='draft'&&!(status==='queued'&&l))continue
   const raw=String(f['Business ID']||'').match(/rec[a-zA-Z0-9]+/)?.[0]
   const reason=f['Sent At']?'sent':key(f.Direction)!=='outgoing'?'direction':!raw?'raw':!key(f['To Email'])?'missing':status==='draft'?(remote||blocked.has(key(f['To Email']))?'history':''):!untouched(l)?'status':key(l.email)!==key(f['To Email'])?'email':vars(l).businessId!==raw?'business':''
   if(reason){skips[reason]=(skips[reason]||0)+1;continue}
   batch.push({id:r.id,raw_id:raw,lead_id:l?.id||null,original:{status,subject:f.Subject,body:f.Body,recipient:f['To Email'],company:f['Business Name'],website:l?.website,variables:l?vars(l):null,evidence:f['SiteSnap Evidence'],version:f['Draft Prompt Version']}})
 }
 const inserted=await sql.query("INSERT INTO sitesnap_copy_ps1(id,lead_id,raw_id,original) SELECT id,lead_id,raw_id,original FROM jsonb_to_recordset($1::jsonb) AS x(id text,lead_id text,raw_id text,original jsonb) ON CONFLICT DO NOTHING RETURNING id",[JSON.stringify(batch)])
 return {pending:pending.length,queued:batch.filter(r=>r.lead_id).length,drafts:batch.filter(r=>!r.lead_id).length,inserted:inserted.length,skips}
}
export async function scanJobs(body){
 const sql=db()
 if(body.action==='copy_candidates'){
   const shard=Number(body.shard)
   if(!Number.isInteger(shard)||shard<0||shard>=16)throw Error('Invalid partition')
   return {jobs:await sql.query("SELECT b.id,coalesce(nullif(b.original->>'company',''),r.fields->>'Business Name') AS company,coalesce(nullif(b.original->>'website',''),r.fields->>'Website','') AS website,r.fields->>'Category' AS category,r.fields->>'City' AS city FROM sitesnap_copy_ps1 b LEFT JOIN sitesnap_records r ON b.raw_id=r.id AND r.table_id=$1 WHERE b.result IS NULL AND get_byte(decode(md5(b.id),'hex'),0)%16=$2 ORDER BY b.lead_id NULLS LAST,b.id",[config.airtable.rawOutscraperTableId,shard])}
 }
 if(!Array.isArray(body.results)||body.results.length!==1)throw Error('Bad batch')
 const [{id,candidates}]=body.results
 const [b]=await sql.query('SELECT original FROM sitesnap_copy_ps1 WHERE id=$1 AND result IS NULL',[id])
 if(!b)return {saved:0}
 const o=b.original
 const base={...o.evidence,subject:o.subject,body:o.body}
 const result=addPS(base,candidates)
 const results=[{id,result}]
 const updated=await sql.query("UPDATE sitesnap_copy_ps1 b SET result=x.result FROM jsonb_to_recordset($1::jsonb) AS x(id text,result jsonb) WHERE b.id=x.id AND b.result IS NULL RETURNING b.id",[JSON.stringify(results)])
 return {saved:updated.length}
}
import {validCopy,version} from './first-email-rules.js'
export {validCopy}
export async function progress(){
 return db().query("SELECT (lead_id IS NOT NULL) AS queued,coalesce(result->>'type','pending') AS kind,count(*)::int AS total,count(applied_at)::int AS applied FROM sitesnap_copy_ps1 GROUP BY 1,2 ORDER BY 1,2")
}
const table=config.airtable.emailThreadsTableId
const originalMatches=(f,b)=>f['Reply Status']===b.original.status&&!f['Sent At']&&key(f['To Email'])===key(b.original.recipient)&&f.Subject===b.original.subject&&f.Body===b.original.body&&(f['Gmail Thread ID']||f['Instantly Lead ID']||null)===b.lead_id
export async function patchPending(b,api=instant){
 const path='leads/'+encodeURIComponent(b.lead_id)
 const l=await api(path)
 if(!untouched(l)||l.id!==b.lead_id||key(l.email)!==key(b.original.recipient)||vars(l).businessId!==b.raw_id)return 'status-changed'
 const old=b.original.variables
 const same=x=>vars(x).subject===b.result.subject&&vars(x).emailBody===b.result.body
 if(same(l))return 'verified'
 {
   if(vars(l).subject!==old.subject||vars(l).emailBody!==old.emailBody)return 'edited'
   await api(path,{custom_variables:{subject:b.result.subject,emailBody:b.result.body}},'PATCH')
 }
 let check=await api(path)
 for(const delay of [750,1700]){
   if(same(check))break
   await new Promise(resolve=>setTimeout(resolve,delay))
   check=await api(path)
 }
 if(!same(check)||check.id!==b.lead_id||!Object.keys(vars(l)).every(k=>['subject','emailBody'].includes(k)||JSON.stringify(vars(l)[k])===JSON.stringify(vars(check)[k])))throw Object.assign(Error('Lead not verified'),{code:'COPY_VERIFY_FAILED'})
 return 'verified'
}
export async function applyCopies(body){
 if(body.confirm!=='REPLACE_UNSENT_FIRST_ONLY')throw Error('Confirmation required')
 const sql=db(),queued=body.queued===true,limit=Math.max(1,Math.min(queued?20:100,Number(body.limit)||1))
 if(queued&&!templateOK(await instant('campaigns/'+campaign)))throw Error('Campaign changed')
 const rows=await sql.query("SELECT b.*,t.fields FROM sitesnap_copy_ps1 b JOIN sitesnap_records t ON t.id=b.id AND t.table_id=$1 WHERE (b.lead_id IS NOT NULL)=$2 AND b.result IS NOT NULL AND b.applied_at IS NULL AND b.original->>'hold' IS NULL ORDER BY b.lead_id,b.id LIMIT $3",[table,queued,limit])
 await sql.query("UPDATE sitesnap_copy_ps1 SET original=original-'hold' WHERE applied_at IS NOT NULL AND original->>'hold'='unchanged'")
 const counts={}
 async function applyOne(row){
   const d=row.result
   let state=!validCopy(d)?'invalid':!originalMatches(row.fields,row)?'changed':queued?await patchPending(row):'verified'
   if(state==='verified'&&!d.ps&&d.subject===row.original.subject&&d.body===row.original.body){
     await sql.query("UPDATE sitesnap_copy_ps1 SET applied_at=now() WHERE id=$1",[row.id])
     counts.unchanged=(counts.unchanged||0)+1
     return
   }
   if(state==='verified'){
     const fields={Subject:d.subject,Body:d.body,'Sent Mail':d.body+d.subject,'Draft Prompt Version':version,'Draft Model Provider':'site-rules','SiteSnap Evidence':{type:d.type,importance:d.importance,score:d.score,url:d.url,proof:d.proof,metrics:d.metrics,note:d.note,ps:d.ps}}
     const changed=await sql.query("WITH changed AS (UPDATE sitesnap_records t SET fields=t.fields||$3::jsonb,updated_at=now(),source_hash=NULL WHERE t.table_id=$1 AND t.id=$2 AND t.fields=$4::jsonb AND ($5::boolean OR NOT EXISTS(SELECT 1 FROM sitesnap_records t2 WHERE t2.table_id=$1 AND t2.id<>t.id AND lower(t2.fields->>'To Email')=lower(t.fields->>'To Email') AND lower(t2.fields->>'Reply Status') IS DISTINCT FROM 'draft')) RETURNING t.id) UPDATE sitesnap_copy_ps1 SET applied_at=now() WHERE id IN (SELECT id FROM changed) RETURNING id",[table,row.id,JSON.stringify(fields),JSON.stringify(row.fields),queued])
     if(!changed.length)throw Object.assign(Error('Recheck local state'),{code:'COPY_STATE_CHANGED'})
     state='applied'
   }else{
     await sql.query("UPDATE sitesnap_copy_ps1 SET original=original||jsonb_build_object('hold',$2::text) WHERE id=$1",[row.id,state])
   }
   counts[state]=(counts[state]||0)+1
 }
 for(let i=0;i<rows.length;i+=3){
   const group=await Promise.allSettled(rows.slice(i,i+3).map(applyOne))
   const error=group.find(x=>x.status==='rejected')
   if(error)throw error.reason
   if(queued&&i+3<rows.length)await new Promise(resolve=>setTimeout(resolve,600))
 }
 return {selected:rows.length,counts}
}
export async function verifyCopies(){
 const sql=db()
 const rows=await sql.query("SELECT b.lead_id,b.result,b.applied_at,CASE WHEN b.applied_at IS NULL THEN b.original->>'hold' END AS hold,t.fields->>'Body'=b.result->>'body' AND t.fields->>'Subject'=b.result->>'subject' AS matches FROM sitesnap_copy_ps1 b LEFT JOIN sitesnap_records t ON t.id=b.id AND t.table_id=$1",[table])
 const byId=new Map(rows.filter(x=>x.lead_id).map(x=>[x.lead_id,x]))
 let pending=0,verified=0,unknown=0,cursor
 do{
   const page=await instant('leads/list',{...pendingQuery,starting_after:cursor})
   for(const l of page.items){
     pending++
     const b=byId.get(l.id)
     if(!b){unknown++;continue}
     if(b.applied_at&&b.matches&&b.result?.body===vars(l).emailBody&&b.result?.subject===vars(l).subject)verified++
   }
   cursor=page.next_starting_after
 }while(cursor)
 const history=await sql.query("SELECT coalesce(r.fields->>'Reply Status','none') AS status,count(DISTINCT d.id)::int AS total FROM sitesnap_records d LEFT JOIN sitesnap_records r ON d.table_id=r.table_id AND lower(d.fields->>'To Email')=lower(r.fields->>'To Email') AND d.id<>r.id AND r.fields->>'Reply Status'<>'draft' WHERE d.table_id=$1 AND d.fields->>'Reply Status'='draft' AND NOT EXISTS (SELECT 1 FROM sitesnap_copy_ps1 b WHERE b.id=d.id) GROUP BY 1",[table])
 const notes=await sql.query("SELECT lead_id IS NOT NULL AS queued,count(*)::int AS total,count(result)::int AS processed,count(result->'ps')::int AS added,count(applied_at)::int AS applied FROM sitesnap_copy_ps1 GROUP BY 1")
 const lines=await sql.query("SELECT result->'ps'->>'line' AS line,count(*)::int AS n FROM sitesnap_copy_ps1 WHERE result->'ps' IS NOT NULL GROUP BY 1 ORDER BY 2 DESC")
 return {notes,lines,history,total:rows.length,localMatches:rows.filter(x=>x.applied_at&&x.matches).length,pending,verified,unknown,holds:rows.filter(x=>x.hold).map(x=>x.hold)}
}
