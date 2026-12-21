import test from 'node:test'
import assert from 'node:assert/strict'
import {stripFooter} from '../server/footer-migration.js'
test('only the heading attached to the opt-out link changes',()=>{
 const link='<a href="https://UNSUBSCRIBE_INSTANTLY.ai">Leave</a>'
 const body='{{emailBody}}<div>Best,</div><div>p.s<br />'+link+'</div>'
 const original=[{steps:[{variants:[{subject:'{{subject}}',body},{body:'<div>P.S.<br />Something else</div>'}]}]}]
 const {target,count}=stripFooter(original)
 assert.equal(count,1)
 assert.equal(target[0].steps[0].variants[0].body,body.replace('p.s<br />',''))
 assert.equal(original[0].steps[0].variants[0].body,body)
 assert.deepEqual(target[0].steps[0].variants[1],original[0].steps[0].variants[1])
 assert.equal(stripFooter(target).count,0)
})
