import {test} from 'node:test'
import assert from 'node:assert/strict'
import {addPS,positiveEvidence} from '../server/postscript.js'
import {neutralCopy,validCopy} from '../server/first-email-rules.js'
import {identity} from '../ops/copy/input.js'
const company='Bay Street Group',draft=neutralCopy({company})
const view=()=>({title:company,text:company,url:'https://bay.example/',landmarks:[{kind:'heading',label:'Mortgage Calculator'}]})
const pair=()=>({desktop:view(),mobile:view()})
const scan=(p,q)=>positiveEvidence(company,[p],[q],identity)
test('repeatable positive detail and single CTA survive validation',()=>{
 const out=addPS(draft,scan(pair(),pair()))
 assert.ok(validCopy(out))
 assert.match(out.body,/P\.S\. .*Mortgage Calculator/)
 assert.equal(out.ps.url,'https://bay.example/')
 assert.equal(addPS(out,scan(pair(),pair())),out)
 assert.ok(!validCopy({...out,body:out.body+' Great work!'}))
})
test('drop missing, unverified, irrelevant or repeated detail',()=>{
 const p=pair(),q=pair()
 q.mobile.landmarks=[]
 assert.equal(scan(p,q).length,0)
 const other=pair()
 other.desktop.title=other.desktop.text='Unrelated'
 assert.equal(scan(p,other).length,0)
 assert.equal(addPS(draft,[{kind:'heading',label:'Welcome to our site',url:p.desktop.url}]),draft)
 const repeated={...draft,body:'Your mortgage calculator is below the first screen.'}
 assert.equal(addPS(repeated,scan(p,p)),repeated)
})
