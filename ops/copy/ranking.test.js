import {test} from 'node:test'
import assert from 'node:assert/strict'
import {draftFor,rank} from './ranking.js'
const lead={company:'Blue River LLC',website:'https://blueriver.example/'}
function page(o={}){
 const shared={url:lead.website,text:'Blue River: Call 234-555-0101',title:'Blue River',plain:['234-555-0101'],calls:[],forms:[],landmarks:[],...o}
 return {desktop:{...shared,width:1366,height:900,scroll:1366},mobile:{...shared,width:390,height:844,scroll:390}}
}
test('A minor issue gets a draft with the actual number',()=>{
 const d=draftFor(lead,[page()],[page()])
 assert.equal(d.importance,2)
 assert.ok(d.body.includes('234-555-0101'))
})
test('Primary booking action beats a non-clickable number',()=>{
 const a=page({landmarks:[{label:'Book Now',kind:'action',y:2100}]})
 const r=draftFor(lead,[a],[a])
 assert.deepEqual(r.ranked.map(x=>x.type),['conversion','plain'])
 assert.ok(!r.body.includes('234-555'))
 assert.ok(!/already|design|color|P\.S\.|mockup/i.test(r.body))
 assert.equal(r.body.match(/\?/g).length,1)
})
test('A mobile action that moves above the fold on reload cannot be the finding',()=>{
 const a=page({landmarks:[{label:'Book Now',kind:'action',y:1800}]})
 const b=page({landmarks:[{label:'Book Now',kind:'action',y:100}]})
 assert.equal(rank(lead.company,[a],[b])[0].type,'plain')
})
test('Repeated detail is used without alleging a problem',()=>{
 const a=page({plain:[],landmarks:[{label:'Weekend workshops',kind:'heading',y:225}]})
 const d=draftFor(lead,[a],[a])
 assert.ok(d.body.includes('Weekend workshops'))
 assert.equal(d.importance,0)
 assert.ok(d.score<9&&d.body.endsWith('?'))
 assert.equal(d.impact,'')
})
test('Unverified and unavailable sites retain a neutral draft without using site data',()=>{
 for(const pages of [[],[page({title:'Different name',text:'Not the same company'})]]){
 const d=draftFor(lead,pages,pages)
 assert.equal(d.type,'neutral')
 assert.ok(d.body.includes('Blue River')&&!d.body.includes('noticed'))
 }
})
test('Conflicting hours outrank form length and plain text',()=>{
 const home=page({text:'Breakfast 7am-11:30am. Call 234-555-0101. Request a quote',forms:[{required:Array(7).fill('Name'),large:[]}]})
 const other=page({url:lead.website+'contact/',text:'Breakfast 7am-11:30pm'})
 const data=[home,other]
 const d=draftFor(lead,data,data)
 assert.deepEqual(d.ranked.map(x=>x.type),['hours','fields','plain'])
 assert.equal(d.importance,9)
})
test('Long desktop links alone are not mobile friction',()=>{
 const a=page({plain:[]})
 a.desktop.landmarks=[{kind:'action',label:'Book Now',y:8000}]
 assert.equal(rank(lead.company,[a],[a]).length,0)
})
test('First screen comparison prioritizes booking and does not infer a broken link',()=>{
 const p=page()
 p.desktop.landmarks=[{label:'Request An Appointment',kind:'action',y:130}]
 const d=draftFor(lead,[p],[p])
 assert.equal(d.type,'bookingLink')
 assert.ok(d.body.includes('first screen')&&!d.body.includes('broken'))
})
test('Wide mobile page beats a missing call link',()=>{
 const p=page()
 p.mobile.scroll=980
 assert.equal(draftFor(lead,[p],[p]).type,'viewport')
})
