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
 const rows=await data.listRecords(config.airtable.emailThreadsTableId,{fields:['Reply Status','Gmail Thread ID','Instantly Lead ID','Business ID','Subject','Body','Sent At','Direction','To Email','Business Name','Draft Prompt Version']})
 const first=c.sequences?.[0]?.steps?.[0]?.variants||[]
 if(backup)return saveSnapshot(c,rows,pending)
 const counts={}
 for(const l of pending){
   const key=JSON.stringify([l.status,Object.keys(l.status_summary||{}),Object.keys(vars(l)).sort(),!!l.timestamp_last_contact,!!l.website])
   counts[key]=(counts[key]||0)+1
 }
 const threads=rows.filter(r=>['draft','queued'].includes(r.fields['Reply Status']))
 const ids=new Set(pending.map(l=>l.id))
 return {name:c.name,status:c.status,first:first.map(v=>({subject:v.subject,body:v.body,disabled:v.v_disabled})),total:pending.length,counts,keys:Object.keys(pending[0]||{}),payload:Object.keys(pending[0]?.payload||{}),drafts:threads.filter(r=>r.fields['Reply Status']==='draft').length,linked:threads.filter(r=>ids.has(r.fields['Gmail Thread ID']||r.fields['Instantly Lead ID'])).length}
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
 await sql.query("CREATE TABLE IF NOT EXISTS sitesnap_copy_v4 (id text PRIMARY KEY, lead_id text, raw_id text, original jsonb NOT NULL, result jsonb, applied_at timestamptz, created_at timestamptz DEFAULT now())")
 const byLead=new Map(pending.map(l=>[l.id,l]))
 const blocked=new Set(rows.filter(r=>key(r.fields['Reply Status'])!=='draft').map(r=>key(r.fields['To Email'])))
 const batch=[],skips={}
 for(const r of rows){
   const f=r.fields, remote=f['Gmail Thread ID']||f['Instantly Lead ID'],l=byLead.get(remote),status=key(f['Reply Status'])
   if(status!=='draft'&&!(status==='queued'&&l))continue
   const raw=String(f['Business ID']||'').match(/rec[a-zA-Z0-9]+/)?.[0]
   const reason=f['Sent At']?'sent':key(f.Direction)!=='outgoing'?'direction':!raw?'raw':!key(f['To Email'])?'missing':status==='draft'?(remote||blocked.has(key(f['To Email']))?'history':''):!untouched(l)?'status':key(l.email)!==key(f['To Email'])?'email':vars(l).businessId!==raw?'business':''
   if(reason){skips[reason]=(skips[reason]||0)+1;continue}
   batch.push({id:r.id,raw_id:raw,lead_id:l?.id||null,original:{status,subject:f.Subject,body:f.Body,recipient:f['To Email'],company:f['Business Name'],website:l?.website,variables:l?vars(l):null,version:f['Draft Prompt Version']}})
 }
 const inserted=await sql.query("INSERT INTO sitesnap_copy_v4(id,lead_id,raw_id,original) SELECT id,lead_id,raw_id,original FROM jsonb_to_recordset($1::jsonb) AS x(id text,lead_id text,raw_id text,original jsonb) ON CONFLICT DO NOTHING RETURNING id",[JSON.stringify(batch)])
 return {pending:pending.length,queued:batch.filter(r=>r.lead_id).length,drafts:batch.filter(r=>!r.lead_id).length,inserted:inserted.length,skips}
}
export async function scanJobs(body){
 const sql=db()
 if(body.action==='copy_candidates'){
   const shard=Number(body.shard)
   if(!Number.isInteger(shard)||shard<0||shard>=16)throw Error('Invalid partition')
   return {jobs:await sql.query("SELECT b.id,coalesce(nullif(b.original->>'company',''),r.fields->>'Business Name') AS company,coalesce(nullif(b.original->>'website',''),r.fields->>'Website','') AS website,r.fields->>'Category' AS category,r.fields->>'City' AS city FROM sitesnap_copy_v4 b LEFT JOIN sitesnap_records r ON b.raw_id=r.id AND r.table_id=$1 WHERE b.result IS NULL AND get_byte(decode(md5(b.id),'hex'),0)%16=$2 ORDER BY b.lead_id NULLS LAST,b.id",[config.airtable.rawOutscraperTableId,shard])}
 }
 const results=body.results
 if(!Array.isArray(results)||results.length>20||results.some(x=>!validCopy(x.result)))throw Error('Invalid result')
 const updated=await sql.query("UPDATE sitesnap_copy_v4 b SET result=x.result FROM jsonb_to_recordset($1::jsonb) AS x(id text,result jsonb) WHERE b.id=x.id AND b.result IS NULL RETURNING b.id",[JSON.stringify(results)])
 return {saved:updated.length}
}
export function validCopy(d){
 return typeof d?.subject==='string'&&d.subject.length<=90&&!!d.subject&&typeof d.body==='string'&&d.body.length<=900&&d.body.startsWith('Hi, I’m David from SiteSnap.')&&d.body.endsWith('?')&&d.body.includes('create a free homepage preview')&&d.body.split('?').length===2&&!/[\r\n]/.test(d.subject)&&!/[<>{}\u0000]|\b(mockup|spam)\b/i.test(d.subject+d.body)
}
export async function progress(){
 return db().query("SELECT (lead_id IS NOT NULL) AS queued,coalesce(result->>'type','pending') AS kind,count(*)::int AS total,count(applied_at)::int AS applied FROM sitesnap_copy_v4 GROUP BY 1,2 ORDER BY 1,2")
}
