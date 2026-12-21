import {choosePS} from './postscript.js'
export const clean=s=>String(s||'').replace(/[\r\n<>{}?@;]/g,' ').replace(/\s+/g,' ').trim().slice(0,85)
export const version='v4-site-rules'
export function neutralCopy(job){
 const company=clean(job.company)||'your business'
   const city=clean(job.city)
   const task=/realty|real estate|brokerage/i.test(company+' '+job.category)?'request a showing':/salon|dentist|clinic|spa\b/i.test(company+' '+job.category)?'request an appointment':/restaurant|pizza|bakery|cafe/i.test(company+' '+job.category)?'find the menu and get in touch':'find the right way to get in touch'
   const name=/\b(mockup|spam)\b/i.test(company)?'your business':company
   const subject=name.length<48?'A homepage idea for '+name:'A note about your homepage'
   const body='Hi, I’m David from SiteSnap.\n\nI’d like to show how first-time visitors'+(city&&/^[a-z .'-]{2,32}$/i.test(city)?' in '+city:'')+' could use your homepage to '+task+'.\n\nWould you like me to create a free homepage preview for '+name+'?'
   return {subject,body,type:'neutral',score:5,importance:0,note:'no-verified-homepage'}
}
export function validCopy(d){
 const base=d?.body?.split('\n\nP.S. ')[0]
 if(d?.body!==base){
   const ps=choosePS([d.ps],base)
   if(!ps||d.body!==base+'\n\n'+ps.line||ps.line!==d.ps.line)return false
 }
 return typeof d?.subject==='string'&&d.subject.length<=90&&!!d.subject&&typeof d.body==='string'&&d.body.length<=900&&d.body.startsWith('Hi, I’m David from SiteSnap.')&&base.endsWith('?')&&d.body.includes('create a free homepage preview')&&d.body.split('?').length===2&&!/[\r\n]/.test(d.subject)&&!/[<>{}\u0000]|\b(mockup|spam)\b/i.test(d.subject+d.body)
}
export function jobFor(record){
 const f=record.fields||{}
 return {id:record.id,company:f['Business Name'],website:f.Website,city:f.City,category:f.Category}
}
export function ruleEmail(record,scanned){
 const job=jobFor(record)
 const copy=scanned?.get(record.id)
 const selected=copy&&copy.website===job.website&&copy.company===job.company&&validCopy(copy.result)?copy.result:neutralCopy(job)
 if(!validCopy(selected))throw Error('Invalid copy')
 const {subject,body,...evidence}=selected
 return {subject,body,provider:'site-rules',evidence}
}
