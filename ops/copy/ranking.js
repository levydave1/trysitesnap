import {intent,positionCopy,fallback,gradeDraft} from './intent.js'
import {identity} from './input.js'
import {candidates,compose} from './rules.js'

// Priorities describe the potential effect on a visitor, not forecast revenue.
const weights={mismatch:10,lines:9,hours:9,viewport:7,consult:5,conversion:7,bookingLink:8,choiceLink:6,trustLink:5,
  address:7,list:7,fields:6,service:4,proof:3,offices:4,contact:4,mixed:3,plain:2,email:2,detail:0,neutral:0}
const groups=[
  ['consult',/^(?:get|schedule|book|request) (?:a |your )?(?:free )?consultation$/i],
  ['conversion',/^(?:book (?:a |an |your )?|schedule |request |get (?:a |an |your |my |started)|reserve |order online|apply now|rent now|find (?:a |your )?(?:home|apartment)|make an appointment)/i],
  ['service',/\b(?:services|practice areas|unit sizes|sizing chart|treatments|membership|pricing|our menu|properties|available rentals|specialties|what we do|what we treat|locations)\b/i],
  ['proof',/\b(?:customer reviews|client reviews|testimonials|our work|project gallery|case studies|before (?:and|&) after|what (?:our )?(?:clients|customers|patients) say)\b/i],
  ['contact',/^(?:contact us|get in touch|call us|contact|office hours|directions|visit us|opening hours)$/i]
]
function safe(s){
 return s.length>=3&&s.length<=58&&!/[?;$@<>“”]|(?:https?|www)\b|(?:^|\b)(?:privacy|login|sign in|cookies?|close menu|terms|skip to|copyright|spam|mockup|design|color|palette|layout|font|click here|subscribe|social media|do not sell)\b/i.test(s)
}
function landmarks({desktop:d,mobile:m}){
 const found=[]
 const add=(type,proof,metrics={})=>found.push({type,url:d.url,page:'homepage',proof,metrics})
 const md=m.landmarks||[],dd=d.landmarks||[]
 if(m.scroll>=1.7*m.width&&m.width===390&&d.scroll<=d.width+10)add('viewport',[m.width],{content:m.scroll})
 // A menu may contain a link. Compare the initial screen without inferring that an action is missing.
 const top=(items,height)=>items.filter(x=>x.kind==='action'&&x.y>=0&&x.y<height&&safe(x.label))
 const desktopTop=top(dd,d.height),mobileTop=top(md,m.height)
 for(const [type,match] of [
   ['bookingLink',/^(?:book (?:now|online|an appointment)|request (?:a |an )?(?:appointment|quote|estimate)|schedule (?:now|an appointment)|order online|reserve now|find (?:your|a) home)$/i],
   ['choiceLink',/^(?:locations|sizing chart|pricing|membership (?:and|&) pricing|view menu|practice areas|available rentals|view properties)$/i],
   ['trustLink',/^(?:our work|project gallery|reviews|testimonials|case studies|before (?:and|&) after)$/i]
 ]){
   for(const x of desktopTop.filter(x=>match.test(x.label))){
     const sameGoal=y=>y.kind==='action'&&(y.label.toLowerCase()===x.label.toLowerCase()||intent(x.label)&&intent(y.label)?.[0]===intent(x.label)[0])
     if(mobileTop.some(sameGoal))continue
     const lower=md.find(y=>sameGoal(y)&&safe(y.label)&&y.y>=m.height)
     const comparison={desktopTop:x.y,mobileHeight:m.height,mobileTop:lower?.y}
     if(lower&&intent(x.label)?.[0]==='order')add(type,[x.label,lower.label],comparison)
     add(type,[x.label],comparison)
   }
 }
 for(const [type,pattern] of groups){
   const match=x=>safe(x.label)&&pattern.test(x.label)&&(type!=='conversion'||x.kind==='action')
   const xs=md.filter(match).sort((a,b)=>a.y-b.y)
   const first=xs[0]
   if(!first||first.y<(type==='consult'?1:1.5)*m.height||!dd.some(x=>match(x)&&x.label===first.label))continue
   if(type==='contact'&&md.some(x=>x.kind==='call'&&x.y<m.height))continue
   const details=md.filter(x=>x.y>first.y&&x.y<first.y+3*m.height&&safe(x.label)&&dd.some(y=>y.label===x.label))
   const more=[]
   if(intent(first.label)?.[0]==='services'){
     const sub=details.find(x=>x.kind==='heading'&&/^(residential|commercial|construction|windows|gutters|[\w -]{2,25} (washing|cleaning|repair|installation|maintenance|removal|care|law))$/i.test(x.label))
     if(sub)more.push(sub.label)
   }
   if(intent(first.label)?.[0]==='book'){
     const sub=details.find(x=>x.kind==='action'&&/^new (clients|patients|customers)/i.test(x.label))
     if(sub)more.push(sub.label)
   }
   if(more.length)add(type,[first.label,...more],{top:first.y,screen:m.height})
   add(type,[first.label],{top:first.y,screen:m.height})
 }
 const shared=md.filter(x=>x.kind==='heading'&&safe(x.label)&&x.label.split(/\s+/).length>=2&&
   !/^(home|welcome|about|contact|learn more|read more|our services|thank you|follow us|sign up|find us|recent posts)\b/i.test(x.label)&&dd.some(y=>y.kind==='heading'&&y.label===x.label))
 if(shared.length)add('detail',[shared[0].label])
 return found
}
function sameSite(company,pages){
 return pages.length&&[pages[0].desktop,pages[0].mobile].every(x=>identity(company,x))
}
function all(pages){
 if(!pages.length)return []
 const list=pages.flatMap(p=>candidates(p,pages[0])).concat(landmarks(pages[0]))
 return list.map(({type,url,proof,page,metrics})=>{
   let importance=weights[type]
   if(type==='service'&&intent(proof[0])?.[0]==='locations')importance=6
   if(type==='service'&&metrics.top>=3*metrics.screen)importance++
   if(type==='fields'||type==='address')importance=Math.min(8,importance+Number(proof[0]>=8))
   if(type==='plain'&&proof[1])importance++
   if(type!=='service'&&metrics?.top>=metrics?.screen*4)importance=Math.min(9,importance+1)
   return {type,url,proof,page,metrics,importance}
 }).filter(x=>Number.isFinite(x.importance))
}
const key=x=>JSON.stringify([x.type,x.proof,x.url])
export function rank(company,first,second){
 if(!sameSite(company,first)||!sameSite(company,second))return []
 const verified=new Map(all(second).map(x=>[key(x),x]))
 const unique=new Map()
 for(const x of all(first)){
   const again=verified.get(key(x))
   if(!again)continue
   const id=JSON.stringify([x.type,['bookingLink','conversion','service'].includes(x.type)?x.proof[0]:x.proof])
   if(unique.has(id))continue
   unique.set(id,{...x,importance:Math.min(x.importance,again.importance),repeat:again.metrics,confirmed:true})
 }
 return [...unique.values()].sort((a,b)=>b.importance-a.importance)
}

function cleanName(s){
 return s.split(/:\s+|\s+[-–]\s+/)[0].replace(/,?\s+(inc\.?|pllc|llc)$/i,'').trim()||s
}
const start='Hi, I’m David from SiteSnap.'
function wording(company,r,fullName){
 const [a,b,c]=r.proof
 const phoneCopy='If their phone doesn’t recognize it, someone may have to copy the number to call.'
 const choices={
   contact:['Contact details on your mobile homepage','I found “'+a+'” at least '+Math.floor(Math.min(r.metrics?.top||0,r.repeat?.top||0)/(r.metrics?.screen||1))+' screens down your mobile homepage.','A visitor with a quick question may need to scroll to find it.'],
   viewport:['Your homepage on a phone','When I checked your homepage on a narrow screen, the page was wider than the screen.','Some visitors may need to scroll sideways to see everything.'],
   detail:['A homepage idea for '+company,'I noticed “'+a+'” on your homepage.',''],
   neutral:fallback(fullName,r.url),
   alias:['Two addresses for your homepage','In my browser, '+a+' wouldn’t open over HTTPS. The same homepage address '+(String(a).startsWith('www.')?'without':'with')+' www loaded twice.','People using the first address might not reach your site.'],
   connection:['Opening your homepage at '+a,'I tried opening https://'+a+' on two screen sizes. My browser rejected the site’s certificate both times.','Visitors who run into that problem may stop before reaching your homepage.'],
   offices:['Finding your office numbers on your website','I found '+a+' and '+b+' on your contact page. I couldn’t find a call link on your homepage.','Someone ready to call may have to open another page first.'],
   fields:['The '+b+' form on your '+r.page,'I noticed your '+b+' form has '+a+' required fields.','Someone checking whether you serve their area might hesitate to fill all that out just to ask.'],
   address:['The address fields on your '+r.page,'I counted '+a+' required fields on your '+r.page+' form, including address and city.','Someone with a quick question might hesitate to share their address that early.'],
   mixed:['The two numbers on your '+r.page,'On your '+r.page+', '+b+' has a call link, but '+a+' appears as plain text.',phoneCopy],
   hours:['Conflicting '+a+' hours on your website','Your homepage says '+a+' ends at '+b+', but your contact page also lists '+c+'.','Someone planning a visit might wonder how late you serve '+a+'.']
 }
 if(r.type==='mismatch'){
   const formatted=String(b).replace(/\D/g,'').replace(/^1?(\d{3})(\d{3})(\d{4})$/,'($1) $2-$3')
   choices.mismatch=['Two phone numbers on your '+r.page,'Your '+r.page+' shows '+a+', but the call link points to '+formatted+'.','A caller who notices the difference might hesitate to continue.']
 }
 let parts=['consult','conversion','service','proof','bookingLink','choiceLink','trustLink'].includes(r.type)?positionCopy(r):choices[r.type]
 if(!parts){
   const old=compose(company,r)
   parts=[old.subject,old.fact,old.impact]
 }
 let [subject,fact,impact]=parts
 if(r.type==='plain'&&b){
   subject='The '+b+' number on your homepage'
   fact='I noticed the number for '+b+', '+a+', is plain text on your homepage.'
   impact='If a phone doesn’t recognize it, the caller may have to copy it first.'
 }
 if(r.type==='viewport'){
   fact='I checked your homepage in a '+a+'-pixel mobile window. The page was at least '+Math.min(r.metrics.content,r.repeat.content)+' pixels.'
 }
 if(subject.length>65)subject='A note about your homepage'
 const offer='Would you like me to create a free homepage preview for '+company+'?'
 const body=[start,[fact,impact].filter(Boolean).join(' '),offer].join('\n\n')
 return {subject,fact,impact,body}
}
export function draftFor(lead,first,second,checks=[]){
 const name=cleanName(lead.company).replace(/\s+brokered by .+$/i,'').replace(/\b[a-z]+\b/g,(w,i,s)=>/^[A-Z]{2,} [a-z]/.test(s)&&!['of','and','the','in'].includes(w)?w[0].toUpperCase()+w.slice(1):w)
 const ranked=rank(lead.company,first,second)
 const alias=checks.filter(x=>x.url===lead.website&&/^ERR_(SSL|CERT|CONNECTION|NAME)/.test(x.desktop)&&x.desktop===x.mobile)
 if(alias.length>=2&&alias[0].desktop===alias[1].desktop&&sameSite(lead.company,first)&&sameSite(lead.company,second)&&first[0].desktop.url===second[0].desktop.url&&new URL(first[0].desktop.url).hostname!==new URL(lead.website).hostname){
   ranked.push({type:'alias',url:lead.website,proof:[new URL(lead.website).hostname],importance:7,confirmed:true})
   ranked.sort((a,b)=>b.importance-a.importance)
 }
 const cert=checks.filter(x=>x.url===lead.website&&/^ERR_CERT_/.test(x.desktop)&&x.desktop===x.mobile)
 if(!first.length&&!second.length&&cert.length>=2&&cert[0].desktop===cert[1].desktop)
   ranked.push({type:'connection',proof:[new URL(lead.website).hostname],url:lead.website,importance:5,confirmed:true})
 const top=ranked[0]||{type:'neutral',proof:[],importance:0,url:lead.website,page:'homepage'}
 const draft=wording(name,top,lead.company)
 const {body,fact,impact,subject}=draft
 const scoreParts=gradeDraft(top,draft,name)
 const score=Object.values(scoreParts).reduce((n,x)=>n+x,0)
 const note=top.type==='connection'?'browser-only':!first.length||!second.length?'unavailable':!sameSite(lead.company,first)||!sameSite(lead.company,second)?'identity':!ranked.length?'no-repeatable-evidence':top.importance===0?'personal-detail':undefined
 return {type:top.type,url:top.url,importance:top.importance,ranked,scoreParts,score,note,...draft}
}
