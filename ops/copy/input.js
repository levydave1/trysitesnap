import {parse} from 'csv-parse/sync'
import {domain} from './scan.js'

export function rows(text){
  const raw=text.replace(/^\uFEFF/,'').trim()
  if(!raw)throw Error('Empty input')
  const list=raw.startsWith('[')?JSON.parse(raw):parse(raw,{columns:true,skip_empty_lines:true,trim:true})
  return list.map(row=>{
    const obj=Object.fromEntries(Object.entries(row.fields??row).map(([k,v])=>[k.toLowerCase().replace(/[^a-z0-9]/g,''),String(v??'').trim()]))
    const company=obj.company||obj.companyname||obj.businessname||''
    const website=obj.website||obj.websiteurl||''
    const emailDomain=(obj.email?.split('@')[1]||obj.emaildomain||'').toLowerCase()
    const flags=Object.entries(obj).filter(([k])=>/^(unsubscribed|bounced|donotcontact|optout|suppressed|contacted|emailssent|lastcontacted|lastcontactedat|blocked)$/.test(k))
    const suppressed=flags.some(([,v])=>!/^(?:false|no|0)?$/i.test(v))
    return {company,website,emailDomain,status:obj.status||obj.leadstatus,suppressed}
  })
}
export function eligible(r,seen){
  if(r.suppressed||!/^not (yet )?contacted$/i.test(r.status))return 'status'
  if(!r.company||r.company.length>80||/[\r\n<>?@]|angel food|amy.s cupcake/i.test(r.company))return 'name'
  try{
    const u=new URL(r.website.includes('://')?r.website:'https://'+r.website)
    const host=domain(u)
    if(!host||!r.emailDomain||host!==r.emailDomain||/^(gmail|yahoo|outlook|aol|hotmail|icloud|live|msn|protonmail|sitesnap|trysitesnap|sitesnappreview)\./.test(host))return 'domain'
    if(u.pathname!=='/')return 'non-homepage'
    if(seen.has(host))return 'duplicate'
    seen.add(host)
    r.website='https://'+u.hostname+'/'
    return ''
  }catch{return 'url'}
}
export function identity(company,d){
 const norm=s=>s.toLowerCase().replace(/[^a-z0-9]/g,'')
 const tokens=company.split(/\s+[-:]\s+|:/)[0].toLowerCase().replace(/[’']/g,'').split(/[^a-z0-9]+/).filter(t=>t.length>1&&!/^(llc|inc|pllc|co|the|of|and|at|for|corp)$/.test(t))
 const name=norm(tokens.join('')),title=norm(d.title),body=norm(d.text)
 if(!tokens.length||name.length<4)return false
 if(title.includes(name)||body.includes(name))return true
 return tokens.length>=2&&tokens.slice(0,2).every(t=>title.includes(t))&&tokens.filter(t=>body.includes(t)||title.includes(t)).length>=Math.ceil(.75*tokens.length)
}
