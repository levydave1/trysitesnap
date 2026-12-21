const intents=[
 ['locations',/\b(locations?|branches|offices)\b/i,'office locations','Someone planning a visit may need to hunt for the nearest office.'],
 ['order',/^order\b/i,'online ordering','Someone ready to order might have to scroll to get started.'],
 ['estimate',/\b(estimate|quote)\b/i,'estimates','A customer comparing quotes might miss how to ask for an estimate.'],
 ['consult',/\bconsultation\b/i,'consultations','A prospective client may need to scroll before seeing how to ask for a consultation.'],
 ['book',/\b(book|appointment|schedule|reserve)\b/i,'booking','A first-time visitor might miss the link to make an appointment.'],
 ['menu',/\bmenu\b/i,'the menu','Someone deciding what to order might miss the menu.'],
 ['price',/\bpric(ing|es)\b/i,'pricing','A visitor comparing costs might miss your prices.'],
 ['homes',/\b(properties|rentals|home|apartment)\b/i,'property listings','Someone searching for a home might miss where to browse listings.'],
 ['reviews',/\b(reviews|testimonials|say)\b/i,'customer feedback','A visitor weighing their options might miss what other people say about you.'],
 ['gallery',/\b(gallery|our work|case studies|before and after)\b/i,'examples of your work','Someone comparing providers might miss examples of your work.'],
 ['treatment',/\b(treat|treatments|specialties)\b/i,'treatment options','Someone looking for care might miss which conditions you treat.'],
 ['services',/\b(services|practice areas|what we do)\b/i,'your services','Visitors may have to scroll to check which services you offer.']
]
export const intent=s=>intents.find(i=>i[1].test(s))
export function positionCopy(r){
 const [label,detail]=r.proof
 const [id,,topic,impact]=intent(label)||[]
 const cross=r.type.endsWith('Link')
 const n=cross?0:Math.floor(Math.min(r.metrics.top,r.repeat.top)/r.metrics.screen)
 const where=n===1?'below the first screen':n===2?'at least two screens down':'at least '+n+' screens down'
 const subject='Your mobile homepage and '+(topic||'“'+label+'”')
 const fact=cross?'“'+label+'” was on the first screen of your desktop homepage. I didn’t see it on the first screen in the mobile view.':
 'On mobile, I found “'+label+'” '+where+' on your homepage.'
 if(id==='services'&&detail){
   const service=detail.toLowerCase()+(/^(commercial|residential)$/i.test(detail)?' services':'')
   return ['Finding '+service+' on your homepage',
   n>1?'On mobile, I found “'+label+'” at least '+n+' screens down your homepage.':
    'Your mobile homepage puts “'+label+'” below the first screen.',
   'Someone looking for '+service+' might miss that option.']
 }
 if(id==='book'&&detail)return ['Booking from your mobile homepage',
 'On mobile, both “'+label+'” and “'+detail+'” were below the first screen of your homepage.',
 'A new client might have to scroll to find out where to start.']
 if(id==='locations'&&!cross)return ['Office locations on your mobile homepage','On mobile, “'+label+'” was '+where+' on your homepage.',impact]
 if(id==='order'&&cross&&detail)return ['Online ordering on your mobile homepage',
 'I saw “'+label+'” on the first screen on desktop. On mobile, I found “'+detail+'” further down the homepage.',impact]
 return [subject,fact,impact||'A visitor in a hurry might miss that option.']
}
export function fallback(name,url){
 const host=new URL(url).hostname.replace(/^www\./,'')
 const tasks=[
 [/\b(realty|realtors?|real estate|brokerage)\b/i,'property searches','I’d like to show how someone visiting '+host+' could go from browsing homes to requesting a showing.'],
 [/\b(salon|spa|dental|clinic)\b/i,'appointments','I’d like to show how a first-time visitor to '+host+' could choose a service and request an appointment.'],
 [/\b(pizza|restaurant|cafe|kitchen|grill|bakery)\b/i,'ordering','I’d like to show how someone visiting '+host+' could go from checking the menu to placing an order.'],
 [/\b(plumbing|cleaning|construction|roofing)\b/i,'estimates','I’d like to show how visitors to '+host+' could describe a job and ask for an estimate.']]
 const task=tasks.find(([rx])=>rx.test(name))
 return [task?'A homepage idea for '+task[1]:'A homepage idea for '+host,task?.[2]||'I’d like to show how a first-time visitor to '+host+' could find the right contact in one tap.','']
}
const evidenceWords={locations:/office|branch|visit/i,order:/order/i,estimate:/estimate|quote/i,consult:/consult/i,book:/appointment|book|client/i,services:/services|looking for/i,reviews:/say|reviews/i,homes:/home|listing/i,price:/price|cost/i}
export function gradeDraft(r,{subject,body,fact,impact},name){
 const words=s=>s.trim().split(/\s+/).length
 const quote=r.proof.filter(Boolean).some(p=>fact.toLowerCase().includes(String(p).toLowerCase()))
 const task=intent(String(r.proof[0]))?.[0]
 const related=r.type!=='connection'&&r.type!=='alias'&&task&&evidenceWords[task]
 const match=!related||related.test(impact)
 const useful=r.importance>=6&&match&&!['service','proof','conversion'].includes(r.type)
 const parts={
 accuracy:r.confirmed&&quote?2:1,
 specificity:!r.confirmed?0:quote&&(r.importance>=7||r.proof.length>1&&r.importance>=4)?2:1,
 impact:!r.importance||!match||!/\b(may|might)\b/.test(impact)?0:useful&&words(impact)<=18?2:1,
 tone:!match||words(body)>75||subject.length>65?0:words(body)<=59&&subject.length<=55&&words(fact)<=29?2:1,
 action:body.split('?').length===2&&body.endsWith('Would you like me to create a free homepage preview for '+name+'?')?2:0
 }
 if(r.importance<5)parts.specificity=Math.min(parts.specificity,1)
 return parts
}
