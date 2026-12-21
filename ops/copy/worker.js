import {launch,inspectLead,domain,workers} from './scan.js'
import {draftFor} from './ranking.js'
async function call(body){
 for(let i=0;i<4;i++){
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
const clean=s=>String(s||'').replace(/[\r\n<>{}?@;]/g,' ').replace(/\s+/g,' ').trim().slice(0,85)
async function prepare(browser,job){
 const company=clean(job.company)||'your business'
 let website
 try{
  const url=new URL(/^https?:\/\//i.test(job.website)?job.website:'https://'+job.website)
  const host=domain(url)
  if(!/(^|\.)(facebook|instagram|linkedin|youtube|yelp|google|linktr|tiktok|sitesnap|trysitesnap|instantly)\./i.test(host)&&url.pathname==='/')website='https://'+url.hostname+'/'
 }catch{}
 let d
 if(website){
   try{
    const {first,second,checks}=await inspectLead(browser,website)
    d=draftFor({website,company},first,second,checks)
    if(d.note==='identity')d=null
   }catch{}
 }
 if(!d||/[<>{}]|\b(mockup|spam)\b/i.test(d.subject+d.body)||d.body.split('?').length!==2){
   const city=clean(job.city)
   const task=/realty|real estate|brokerage/i.test(company+' '+job.category)?'request a showing':/salon|dentist|clinic|spa\b/i.test(company+' '+job.category)?'request an appointment':/restaurant|pizza|bakery|cafe/i.test(company+' '+job.category)?'find the menu and get in touch':'find the right way to get in touch'
   const name=/\b(mockup|spam)\b/i.test(company)?'your business':company
   const subject=name.length<48?'A homepage idea for '+name:'A note about your homepage'
   const body='Hi, I’m David from SiteSnap.\n\nI’d like to show how first-time visitors'+(city&&/^[a-z .'-]{2,32}$/i.test(city)?' in '+city:'')+' could use your homepage to '+task+'.\n\nWould you like me to create a free homepage preview for '+name+'?'
   d={subject,body,type:'neutral',score:5,importance:0,note:'no-verified-homepage'}
 }
 const {subject,body,type,score,importance,url,note,ranked}=d
 return {id:job.id,result:{subject,body,type,score,importance,url,note,proof:ranked?.[0]?.proof,metrics:ranked?.[0]?.metrics}}
}
const shard=Number(process.argv[2])
const {jobs}=await call({action:'copy_candidates',shard})
console.log('Selected',jobs.length)
if(jobs.length){
 const browser=await launch()
 try{
  let done=0
  await workers(jobs,async job=>{
   const row=await prepare(browser,job)
   await call({action:'copy_results',results:[row]})
   if(++done%10===0)console.log('Processed',done)
  },3)
 }finally{await browser.close()}
}
