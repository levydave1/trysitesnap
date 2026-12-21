// Only phrases from this allowlist may appear in copy. Never interpolate scraped text.
const rules=[
 [/^new (clients|patients|customers) start here$/i,/new (clients|patients|customers)|book now/i,'I especially liked the “$” option for first-time visitors.'],
 [/^(what to expect( at your first visit)?|your first visit|first visit guide|before your visit|preparing for your visit)$/i,/first visit|what to expect/i,'I liked that you included “$” for first-time visitors.'],
 [/^(before (and|&) after( gallery| photos)?|before & afters|before and afters)$/i,/before (and|&) after/i,'I especially liked finding “$” on your site. It gives people a way to compare the results.'],
 [/^(mortgage calculator|payment calculator|storage calculator|unit size guide|size guide|sizing guide|sizing chart|moving checklist|packing tips|home buyer’s guide|buyer’s guide|seller’s guide|home buying guide)$/i,/calculator|size guide|sizing|checklist|packing tips|buyer.s guide/i,'I especially liked the “$” resource for people weighing their options.'],
 [/^(allergen (information|menu|guide)|allergy information|gluten[- ]free (menu|options)|vegan menu|kids[’']? menu|children[’']?s menu)$/i,/menu|allergen|allergy/i,'I liked that “$” has its own spot on your site. That’s helpful when planning a meal.'],
 [/^(patient forms|new patient forms|new client forms|intake forms|patient resources|new patient information|new client information|aftercare instructions|post[- ]op instructions|post[- ]operative instructions)$/i,/forms|patient resources|aftercare|instructions/i,'I liked seeing “$” on the site. It’s a useful reference between visits.'],
 [/^(service areas|areas we serve|where we work|areas served|communities we serve|neighborhoods we serve)$/i,/locations|areas|neighborhoods|where we work/i,'I liked the “$” section. It helps people check whether you cover their area.'],
 [/^(our process|how it works|what happens next|how we work|our approach to care)$/i,/process|how it works|what happens next|how we work/i,'I liked that you set aside a section for “$” so people know what to expect.'],
 [/^(virtual tour|take a virtual tour|office tour|tour our office|3d tour|video tour)$/i,/tour/i,'I especially liked the “$” option for people who want a look around before visiting.'],
 [/^(parking (information|directions)|directions (and|&) parking|where to park|parking (and|&) directions)$/i,/parking|directions/i,'I liked that you included “$” for people planning their first visit.'],
 [/^(meet (our|the) (team|crew|staff|doctors|dentists|attorneys|stylists|therapists|providers|trainers|agents|owners)|our (attorneys|dentists|therapists|stylists|providers))$/i,/meet (our|the)|our (team|staff|attorneys|dentists|therapists|stylists|providers)/i,'I liked seeing “$” on your site. It helps people get to know who they’d be working with.'],
 [/^(project gallery|recent projects|featured projects|our portfolio|past projects|case studies|completed projects|our work|photo gallery)$/i,/gallery|projects|portfolio|case studies|our work/i,'I especially liked the “$” section for people who want to see examples.'],
 [/^(family owned (and|&) operated|our history|our story|how we started|our roots)$/i,/our story|history|family.owned|our roots/i,'I especially liked seeing “$” on the site. It adds a personal touch.'],
 [/^(frequently asked questions|faqs|common questions|questions (and|&) answers)$/i,/questions|faq/i,'I liked the “$” section for people who have a few questions before reaching out.'],
 [/^(financing options|payment options|insurance we accept|accepted insurance|insurance (and|&) payment options)$/i,/insurance|payment|financing/i,'I liked that you included “$” for people planning ahead.'],
 [/^(24[- ]hour emergency service|24\/7 emergency service|emergency services|emergency repairs|emergency dental care)$/i,/emergency|24.hour/i,'I liked that “$” has its own place on the site for people in a hurry.']
]
export function choosePS(candidates,body){
 if(!body||/\bp\.\s*s\.|\bp\.s\b/i.test(body))return
 for(const [pattern,overlap,line] of rules){
  if(overlap.test(body))continue
  for(const item of candidates||[]){
   const label=item?.label
   if(typeof label!=='string'||!pattern.test(label)||body.toLowerCase().includes(label.toLowerCase()))continue
   if(!['heading','action'].includes(item.kind)||!/^https:\/\/[a-z0-9.-]+\//i.test(item.url))continue
   if(item.kind!=='action'&&/start here|take a virtual tour|tour our office/i.test(label))continue
   return {line:'P.S. '+line.replace('$',label),label,url:item.url,kind:item.kind}
  }
 }
}
export function positiveEvidence(company,first,second,identity){
 const views=[first[0]?.desktop,first[0]?.mobile,second[0]?.desktop,second[0]?.mobile]
 if(!views.every(v=>v&&identity(company,v)&&v.url===views[0].url))return []
 const evidence=[]
 for(const p of first){
  const q=second.find(x=>x.desktop.url===p.desktop.url)
  if(!q)continue
  const all=[p.desktop,p.mobile,q.desktop,q.mobile]
  for(const {label,kind} of p.desktop.landmarks||[]){
   if(!rules.some(([rx])=>rx.test(label))||!all.every(v=>v.url===p.desktop.url&&v.landmarks.some(x=>x.label===label&&x.kind===kind)))continue
   if(!evidence.some(x=>x.label===label))evidence.push({label,kind,url:p.desktop.url})
  }
 }
 return evidence
}
export function addPS(d,candidates){
 const ps=choosePS(candidates,d.body)
 return ps?{...d,body:d.body+'\n\n'+ps.line,ps}:d
}
