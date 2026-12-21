import {isDeepStrictEqual} from 'node:util'
import {instant,db,campaign,templateOK} from './copy-refresh.js'
export function stripFooter(sequences){
 const target=structuredClone(sequences)
 let count=0
 for(const s of target)for(const step of s.steps)for(const v of step.variants){
   if(!v.body)continue
   v.body=v.body.replace(/(<div[^>]*>)\s*p\.?\s*s\.?\s*<br\s*\/?>\s*(?=<a\s+href=["']https:\/\/UNSUBSCRIBE_INSTANTLY\.ai\/?["'])/gi,(_,open)=>{count++;return open})
 }
 return {target,count}
}
export async function migrateFooter(body){
 const path='campaigns/'+campaign,c=await instant(path)
 if(!templateOK(c)||c.sequences.length!==1||body.confirm!=='ONLY_OPT_OUT_HEADING')throw Error('Campaign mismatch')
 const {target,count}=stripFooter(c.sequences)
 if(!count)return {count}
 const sql=db()
 await sql.query("CREATE TABLE IF NOT EXISTS sitesnap_footer_backup (id text PRIMARY KEY, original jsonb NOT NULL,created_at timestamptz DEFAULT now())")
 await sql.query("INSERT INTO sitesnap_footer_backup(id,original) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING",[campaign,JSON.stringify(c.sequences)])
 const [saved]=await sql.query('SELECT original FROM sitesnap_footer_backup WHERE id=$1',[campaign])
 const before=await instant(path)
 if(!isDeepStrictEqual(saved.original,before.sequences)||!isDeepStrictEqual(c.sequences,before.sequences))throw Error('Concurrent changes')
 await instant(path,{sequences:target},'PATCH')
 for(const delay of [500,1500,3000]){
   await new Promise(r=>setTimeout(r,delay))
   const after=await instant(path)
   if(isDeepStrictEqual(after.sequences,target)&&after.status===before.status)return {count,verified:true}
 }
 return {count,verified:false}
}
