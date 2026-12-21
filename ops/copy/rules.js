import {identity} from './input.js'
const digits=s=>s.replace(/\D/g,'').replace(/^1(?=\d{10}$)/,'')
const phone=s=>/^\+?[\d ().-]+$/.test(s)&&digits(s).length===10
const tel=d=>d.calls.filter(x=>/^tel:/i.test(x[1])&&phone(x[1].slice(4)))
const hasTel=(d,n)=>tel(d).some(x=>digits(x[1])===digits(n))
const both=(pair,fn)=>fn(pair.desktop)&&fn(pair.mobile)
const together=(pair,fn)=>fn(pair.desktop).filter(x=>fn(pair.mobile).includes(x))
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
function pageName(url){
 const path=new URL(url).pathname
 if(path==='/')return 'homepage'
 if(/^\/(contact(-us)?|get-in-touch)\/?$/i.test(path))return 'contact page'
 if(/^\/emergencies[./]/i.test(path))return 'emergencies page'
 return 'website'
}
function times(p,meal){
 const pattern=/\b(breakfast|lunch|dinner|brunch)\s*:?\s*(\d{1,2})(?::(\d\d))?\s*(am|pm)\s*[-–—]\s*(\d{1,2})(?::(\d\d))?\s*(am|pm)\b/gi
 const result=[]
 for(const m of p.text.matchAll(pattern)){
   if(m[1].toLowerCase()!==meal||/^(?:\s*\()/.test(p.text.slice(m.index+m[0].length)))continue
   result.push([m[2]+':'+(m[3]||'00')+' '+m[4].toUpperCase(),m[5]+':'+(m[6]||'00')+' '+m[7].toUpperCase()])
 }
 return result
}
function differentHours(pair,home){
 for(const meal of ['breakfast','lunch','dinner','brunch']){
   const [a,b,c,d]=[home.desktop,home.mobile,pair.desktop,pair.mobile].map(x=>times(x,meal))
   if(!a.length||!c.length||!same(a,b)||!same(c,d)||!a.every(x=>same(x,a[0])))continue
   const end=a[0][1],other=c.find(x=>x[0]===a[0][0]&&x[1]!==end&&x[1].split(' ')[0]===end.split(' ')[0])
   if(other)return [meal,end,other[1]]
 }
}
export function candidates(pair,home){
 const {desktop:d,mobile:m}=pair, found=[]
 if(!d||!m||d.url!==m.url||d.width!==1366||m.width!==390)return found
 const page=pageName(d.url)
 const add=(priority,type,proof)=>found.push({priority,type,url:d.url,page,proof})
 if(page==='contact page'&&home){
   const diff=differentHours(pair,home)
   if(diff)add(110,'hours',diff)
 }
 for(const [k,h] of tel(d)){
   if(!tel(m).some(x=>same(x,[k,h])))continue
   if(phone(k)&&digits(k)!==digits(h))add(100,'mismatch',[k,h.slice(4)])
   else if(/^(contact|call)( us| now)?!?$/i.test(k)){
     const pairs=[...d.text.matchAll(/(\d{3}-\d{3}-\d{4})\s*\(([A-Za-z ]{3,20})\)/g)].filter(x=>m.text.includes(x[0])&&both(pair,p=>hasTel(p,x[1])))
     const linked=pairs.find(x=>digits(x[1])===digits(h)),other=pairs.find(x=>digits(x[1])!==digits(h))
     if(linked&&other)add(99,'lines',[k,...linked.slice(1),...other.slice(1)])
   }
 }
 for(const f of d.forms){
   if(!m.forms.some(x=>same(x,f)))continue
   for(const [label,n] of f.large){
     if(/facility|location/i.test(label))add(90,'list',[n,/facility/i.test(label)?'facility':'location'])
   }
   const fields=f.required
   if(fields.length>=6&&both(pair,p=>/contact|inquiry|quote|estimate|message/i.test(p.text))){
     const labels=fields.map(x=>x.toLowerCase().replace(/(\(required\)|\*)/g,'').trim())
     const context=both(pair,p=>/quote/i.test(p.text))?'quote':both(pair,p=>/inquiry/i.test(p.text))?'inquiry':''
     if(labels.includes('address')&&labels.includes('city'))add(89,'address',[fields.length,'Address','City'])
     else if(context&&d.forms.length===1)add(78,'fields',[fields.length,context])
   }
 }
 const shared=together(pair,p=>p.plain)
 for(const x of shared){
  if(phone(x)&&both(pair,p=>!hasTel(p,x)&&p.text.includes(x))){
   const at=d.text.indexOf(x),context=d.text.slice(Math.max(0,at-65),at)
   if(/fax|text(ing)? only|tty|sms/i.test(context))continue
   const alt=tel(d).find(([k,h])=>phone(k)&&digits(k)===digits(h)&&tel(m).some(y=>same(y,[k,h])))
   if(alt)add(85,'mixed',[x,alt[0]])
   else if(!tel(d).length&&!tel(m).length)add(75,'plain',[x, both(pair,p=>/24 hour commercial service/i.test(p.text))?'24-hour commercial service':both(pair,p=>/call us to rent/i.test(p.text))?'rentals':''])
  }
  if(x.includes('@')&&x.toLowerCase().endsWith('@'+new URL(d.url).hostname.replace(/^www\./,''))&&both(pair,p=>p.text.includes(x)&&!p.calls.some(y=>y[1].toLowerCase()==='mailto:'+x.toLowerCase())))add(73,'email',[x])
 }
 if(page==='contact page'&&home&&both(home,p=>p.text.length<6500&&!tel(p).length&&!/\d{3}[-. ]\d{4}/.test(p.text))){
   const numbers=[...new Set(tel(d).filter(([k,h])=>phone(k)&&digits(k)===digits(h)&&tel(m).some(y=>same(y,[k,h]))).map(x=>x[0]))]
   if(numbers.length>=2)add(68,'offices',numbers.slice(0,2))
 }
 return found
}
export function decide(lead,pages){
 if(!pages.length)return {reason:'unavailable'}
 if(!both(pages[0],p=>identity(lead.company,p)))return {reason:'identity'}
 const choices=pages.flatMap(p=>candidates(p,pages[0])).sort((a,b)=>b.priority-a.priority)
 return choices[0]||{reason:'no-supported-finding'}
}
export function compose(company,{page,type,proof}){
 const [a,b,c,d,e]=proof
 const options={
   mismatch:['A phone number mismatch','I noticed '+a+' links to '+b+'.','Someone calling you might wonder which number to trust.'],
   lines:['The “'+a+'” button','I noticed “'+a+'” links to '+b+' ('+c+'), while '+d+' is labeled “'+e+'.”','Someone trying to reach you might be unsure which line to call.'],
   hours:['Conflicting '+a+' hours','Your homepage lists '+b+' as the end of '+a+', but your contact page also lists '+c+'.','Someone planning a visit might be unsure how late you serve '+a+'.'],
   address:['The address fields','I noticed the form lists '+a+' fields as required, including “Address” and “City.”','Someone with a quick question may hesitate to give out their home address.'],
   fields:['The '+b+' form','I noticed the '+b+' form has '+a+' required fields.','Someone wondering if you serve their area may hesitate to fill it all out just to ask.'],
   list:['The '+b+' list','I noticed the form asks people to choose a '+b+' from a list of '+a+'.','Someone still comparing options may be unsure which one to pick.'],
   mixed:['Two phone numbers','I noticed '+b+' is a call link, while '+a+' is plain text.','If a phone doesn’t recognize the second number, the caller may need to copy it to dial.'],
   plain:['The phone number','I noticed '+a+' is shown as plain text without a call link.','If their phone doesn’t recognize it, someone'+(b?' calling about '+b:'')+' may need to copy the number first.'],
   email:['The email address','I noticed '+a+' appears as plain text without an email link.','Someone whose phone doesn’t recognize the address may have to copy it into their email app.'],
   offices:['Phone numbers','I found '+a+' and '+b+' on your contact page, but I couldn’t find a call link on your homepage.','Someone looking to call may need to open another page to find the right number.']
 }
 const [topic,observation,impact]=options[type]
 const subject=topic+' on your '+(type==='hours'?'website':page)
 const fact=['hours','offices'].includes(type)?observation:observation.replace('I noticed ','On your '+page+', I noticed ')
 const body=['Hi, I’m David from SiteSnap.',fact+' '+impact,'Would you like me to create a free homepage preview for '+company+'?'].join('\n\n')
 return {subject,body,impact,fact}
}

export function grade(company,r,draft){
 const {body,subject,fact,impact}=draft
 const words=body.trim().split(/\s+/).length
 const anchored=subject.endsWith(' on your '+(r.type==='hours'?'website':r.page))&&subject.length<=64&&!/^(re:|fw:|booking|asking|calling|renting)|[?\n]/i.test(subject)
 const forbidden=/\b(mockup|spam|colors?|palette|layout|already|prepared|designed|fonts?|SEO|guarantee|pricing)\b|P\.S\.|[$;]|lost customers|wrong number/i.test(body.replace(company,''))
 const scores={
   accuracy:r.confirmed&&r.proof.filter(v=>typeof v==='string'&&v.length>0||typeof v==='number').every(v=>(fact+' '+impact).toLowerCase().includes(String(v).toLowerCase()))&&body.includes(fact)&&!forbidden?2:0,
   specificity:anchored&&body.includes(company)&&fact.includes(r.page)?2:0,
   impact:body.includes(impact)&&/\b(might|may)\b/.test(impact)&&impact.split(/\s+/).length<=23?2:0,
   tone:words>78||!body.startsWith('Hi, I’m David from SiteSnap.')?0:words<=54&&fact.split(/\s+/).length<=18&&impact.split(/\s+/).length<=15?2:1,
   action:body.split('?').length===2&&body.endsWith('Would you like me to create a free homepage preview for '+company+'?')?2:0
 }
 return {scores,score:Object.values(scores).reduce((a,b)=>a+b,0)}
}
export function finish(lead,result,proof,home){
 if(!proof||!candidates(proof,home).some(x=>same(x,result)))return {reason:'not-reproduced'}
 const r={...result,confirmed:true,...(home?{home:home.desktop.url}:{})}
 const draft=compose(lead.company,r)
 const quality=grade(lead.company,r,draft)
 if(quality.score<9||Object.values(quality.scores).includes(0))return {reason:'quality',...quality}
 return {...r,...quality,...draft}
}
