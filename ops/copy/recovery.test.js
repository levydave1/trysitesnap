import test from 'node:test'
import assert from 'node:assert/strict'
import {inspectLead} from './scan.js'
import {draftFor} from './ranking.js'
import {gradeDraft} from './intent.js'
const lead={company:'River Group',website:'https://www.river.example/'}
const render=(url,width,landmarks=[])=>({url,width,title:'River Group',text:'River Group',next:[],landmarks,height:width===390?844:900,scroll:width,calls:[],plain:[],forms:[]})
const run=async(reader,l=lead)=>{
 const {first,second,checks}=await inspectLead(null,l.website,reader)
 const output=draftFor(l,first,second,checks)
 assert.equal(output.body.match(/\?/g)?.length,1)
 assert.doesNotMatch(output.body,/already|mockup|design|colors?|spam/i)
 return output
}
for(const status of [403,429])test('Stop on '+status+' with no unsupported claims',async()=>{
 let calls=0
 const d=await run(async()=>{calls++;throw Error('HTTP_'+status)})
 assert.equal(calls,1)
 assert.equal(d.type,'neutral')
 assert.ok(d.score<=5&&!d.impact)
})
test('Use sector before removing broker attribution, do not imply a completed preview',async()=>{
 const d=await run(async()=>{throw Error('HTTP_429')},{...lead,company:'River Group brokered by Sun Realty'})
 assert.match(d.body,/requesting a showing/)
 assert.ok(d.body.endsWith('for River Group?'))
})
test('Repeat on alternate HTTPS host and verify identity',async()=>{
 const d=await run(async(_,url,w)=>{
  if(url===lead.website)throw Error('ERR_SSL_VERSION_OR_CIPHER_MISMATCH')
  assert.equal(url,'https://river.example/')
  return render(url,w)
 })
 assert.equal(d.type,'alias')
 assert.match(d.body,/without www/)
})
test('Do not use alternate host content belonging to a different business',async()=>{
 const d=await run(async(_,url,w)=>{
  if(url===lead.website)throw Error('ERR_CERT_AUTHORITY_INVALID')
  return {...render(url,w),title:'Example',text:'Example'}
 })
 assert.equal(d.note,'identity')
 assert.equal(d.type,'neutral')
})
test('Certificate error must repeat on both widths before it appears in a draft',async()=>{
 const d=await run(async()=>{throw Error('ERR_CERT_AUTHORITY_INVALID')})
 assert.equal(d.type,'connection')
 assert.ok(d.score<9)
 const x=await run(async(_,url,w)=>{throw Error(w===390?'timeout':'ERR_CERT_AUTHORITY_INVALID')})
 assert.equal(x.type,'neutral')
})
test('Differentiate a location from a service and penalize irrelevant impact',async()=>{
 const d=await run(async(_,url,w)=>render(url,w,[{kind:'action',label:'Locations',y:w===390?8000:50}]))
 assert.match(d.impact,/office/)
 assert.doesNotMatch(d.impact,/service/)
 assert.equal(gradeDraft(d.ranked[0],{...d,impact:'Someone might miss your services.'},lead.company).impact,0)
})
test('No first-screen ordering complaint when an equivalent action is visible',async()=>{
 const d=await run(async(_,url,w)=>render(url,w,[{kind:'action',label:w===390?'Order':'Order Online',y:200}]))
 assert.equal(d.type,'neutral')
})
test('Light evidence and generic headings cannot get a perfect score',async()=>{
 for(const label of ['Our Services','What Our Clients Say']){
 const d=await run(async(_,url,w)=>render(url,w,[{kind:'heading',label,y:1750}]))
 assert.ok(d.score<9)
 }
})
test('Independent evidence for subheadings must repeat',async()=>{
 let n=0
 const d=await run(async(_,url,w)=>render(url,w,[{kind:'heading',label:'Our Services',y:3000},{kind:'heading',label:++n<=2?'Commercial':'Residential',y:3400}]))
 assert.doesNotMatch(d.body,/commercial|residential/i)
 assert.equal(d.type,'service')
})
test('An inconsistent secondary order link cannot erase a repeatable first-screen comparison',async()=>{
 let n=0
 const d=await run(async(_,url,w)=>render(url,w,w===1366?[{kind:'action',label:'Order Online',y:200}]:++n===1?[{kind:'action',label:'order',y:2100}]:[]))
 assert.equal(d.type,'bookingLink')
 assert.deepEqual(d.ranked[0].proof,['Order Online'])
 assert.doesNotMatch(d.body,/further down/)
})
