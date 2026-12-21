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
export async function auditCopy(data){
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
 const counts={}
 for(const l of pending){
   const key=JSON.stringify([l.status,Object.keys(l.status_summary||{}),Object.keys(vars(l)).sort(),!!l.timestamp_last_contact,!!l.website])
   counts[key]=(counts[key]||0)+1
 }
 const threads=rows.filter(r=>['draft','queued'].includes(r.fields['Reply Status']))
 const ids=new Set(pending.map(l=>l.id))
 return {name:c.name,status:c.status,first:first.map(v=>({subject:v.subject,body:v.body,disabled:v.v_disabled})),total:pending.length,counts,keys:Object.keys(pending[0]||{}),payload:Object.keys(pending[0]?.payload||{}),drafts:threads.filter(r=>r.fields['Reply Status']==='draft').length,linked:threads.filter(r=>ids.has(r.fields['Gmail Thread ID']||r.fields['Instantly Lead ID'])).length}
}
