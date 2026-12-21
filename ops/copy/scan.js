import {chromium} from 'playwright'
import {lookup} from 'node:dns/promises'
import {isIP} from 'node:net'

export function domain(url) {
  const u=new URL(url)
  if(!/^https?:$/.test(u.protocol)||u.username||u.password||u.port||isIP(u.hostname)||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)||/\.(local|internal|localhost|test)$/.test(u.hostname))throw Error('unsafe URL')
  return u.hostname.replace(/^www\./,'')
}
const resolved=new Map()
async function publicHost(host){
  if(!resolved.has(host))resolved.set(host,lookup(host,{all:true,family:4}).then(list=>list.length>0&&
    list.every(({address})=>!/^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|22[4-9]|23\d)\./.test(address))).catch(()=>false))
  return resolved.get(host)
}
export const launch=()=>chromium.launch({channel:'chrome',env:Object.fromEntries(['HOME','PATH','LANG','TMPDIR','USERPROFILE','SystemRoot','TEMP','TMP'].filter(k=>process.env[k]).map(k=>[k,process.env[k]])),headless:true,args:['--disable-background-networking']})

// Return rendered evidence only. Never submit a form or activate a link.
function inspect(){
  const clean=x=>(x||'').replace(/\s+/g,' ').trim()
  const visible=e=>e.getClientRects().length&&e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})
  const links=[...document.links].filter(visible)
  const calls=links.filter(a=>/^(tel:|mailto:)/i.test(a.href)).map(a=>[clean(a.innerText||a.ariaLabel),a.href.split('?')[0]])
  const next=links.filter(a=>/^(contact( us)?|get in touch|request (a )?(quote|estimate)|book now|appointments?|emergencies|hours (&|and) location)$/i.test(clean(a.innerText)))
    .map(a=>a.href).filter(h=>/^https?:/.test(h)&&!/[?#]/.test(h)&&h!==location.href)
  const plain=[]
  const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT)
  while(walker.nextNode()){
    const node=walker.currentNode,e=node.parentElement,raw=clean(node.nodeValue)
    if(!/(@|\d{3}[-. ]?\d{4})/.test(raw)||e.closest('a,button,script,style,[role=button],[onclick]')||!visible(e))continue
    const context=clean(e.innerText).slice(0,160)
    for(const m of raw.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}\b|(?<!\d)(?:\+?1[-. ]?)?\(?[2-9]\d{2}\)?[-. ]\d{3}[-. ]\d{4}(?!\d)/ig)){
      const x=m[0],pos=document.body.innerText.indexOf(x)
      if(pos<0||/fax|tty|toll.free fax/i.test(context+' '+document.body.innerText.slice(Math.max(0,pos-23),pos)))continue
      plain.push(x)
    }
  }
  const forms=[...document.forms].filter(visible).map(form=>{
    const fields=[...form.querySelectorAll('input,textarea,select')].filter(e=>visible(e)&&!e.disabled&&!/hidden|submit|radio|checkbox|button/.test(e.type))
    const required=fields.filter(e=>e.required||e.getAttribute('aria-required')==='true')
    const label=e=>clean(e.labels?.[0]?.innerText||e.placeholder||e.getAttribute('aria-label')||e.name).slice(0,65)
    return {required:required.map(label),fields:fields.map(label),large:required.filter(e=>e.options?.length>30).map(e=>[label(e),[...e.options].filter(o=>o.value&&!o.disabled).length])}
  }).filter(x=>x.fields.length)
  const landmarks=[...document.querySelectorAll('h1,h2,h3,h4,button,a,[role=button],input[type=submit]')].filter(visible).flatMap(e=>{
    const box=e.getBoundingClientRect(),label=clean(e.innerText||e.value||e.ariaLabel||e.querySelector('img')?.alt)
    if(!label||label.length>95||box.right<=0||box.left>=innerWidth||box.height<5||box.bottom<0)return []
    const kind=/^H[1-4]$/.test(e.tagName)?'heading':e.href?.startsWith('tel:')?'call':'action'
    return [{label,y:Math.round(box.top+scrollY),kind}]
  }).slice(0,200)
  const viewport=document.querySelector('meta[name=viewport]')?.content||''
  const finePrint=[...document.querySelectorAll('p,li')].filter(e=>visible(e)&&e.innerText?.length>50&&parseFloat(getComputedStyle(e).fontSize)<13).length
  return {landmarks,viewport,finePrint,height:innerHeight,url:location.href.split(/[?#]/)[0],width:innerWidth,scroll:document.documentElement.scrollWidth,title:document.title,
    text:clean(document.body.innerText).slice(0,6500),calls:calls.slice(0,45),plain:[...new Set(plain)].slice(0,20),forms,next:[...new Set(next)].slice(0,6)}
}
async function read(browser,url,width,root){
 const context=await browser.newContext({viewport:{width,height:width===390?844:900},hasTouch:width===390,serviceWorkers:'block',acceptDownloads:false})
 try{
  const page=await context.newPage()
  await context.routeWebSocket('**/*',ws=>ws.close())
  await context.route('**/*',async route=>{
    const r=route.request()
    try{
      const u=new URL(r.url()),host=domain(u)
      if(r.method()!=='GET'||!['script','stylesheet','document','xhr','fetch','font','image'].includes(r.resourceType())||
        (r.isNavigationRequest()&&(host!==root||r.frame()!==page.mainFrame()))||
        /unsubscribe|signout|logout|delete-account|instantly\.ai|sitesnappreview\.com/i.test(u.href)||
        !await publicHost(u.hostname))return await route.abort()
      await route.continue()
    }catch{await route.abort().catch(()=>{})}
  })
  const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:20000})
  if(domain(page.url())!==root)throw Error('redirect')
  if(!response?.ok())throw Error('HTTP_'+(response?.status()||0))
  await page.waitForLoadState('load',{timeout:3200}).catch(()=>{})
  await page.waitForTimeout(1600)
  await page.waitForFunction(()=>document.body?.innerText.trim().length>=65,null,{timeout:4500}).catch(()=>{})
  const data=await page.evaluate(inspect)
  if(data.width!==width||data.text.length<65||/just a moment|access denied|verify you are human|domain for sale/i.test(data.title))throw Error('unverified')
  return data
 }finally{await context.close().catch(()=>{})}
}
export function errorCode(e){
 return e.message?.match(/ERR_[A-Z_0-9]+|HTTP_\d+|unverified|redirect/)?.[0]||(e.name==='TimeoutError'?'timeout':'read-error')
}
export async function pair(browser,url,root,log=[],reader=read){
 // Serialize visits to the same business. Stop immediately on access restrictions.
 const step={url,desktop:'pending',mobile:'pending'}
 log.push(step)
 const pair={}
 for(const [key,width] of [['desktop',1366],['mobile',390]]){
   try{pair[key]=await reader(browser,url,width,root);step[key]='ok'}
   catch(e){step[key]=errorCode(e);if(restricted(step))break}
 }
 if(!pair.desktop||!pair.mobile||pair.desktop.url!==pair.mobile.url)return null
 return pair
}
const restricted=s=>[s.desktop,s.mobile].some(x=>/^(HTTP_(401|403|429|451)|unverified)$/.test(x))
export async function scan(browser,website,log=[],reader=read,homeOnly=false){
 const root=domain(website)
 let home=await pair(browser,website,root,log,reader)
 if(!home&&!restricted(log.at(-1))){
   const other='https://'+(new URL(website).hostname===root?'www.':'')+root+'/'
   home=await pair(browser,other,root,log,reader)
 }
 if(!home)return []
 if(homeOnly)return [home]
 const targets=home.desktop.next.filter(h=>{try{return domain(h)===root}catch{return false}}).slice(0,2)
 const pages=[home]
 for(const h of targets){
   const p=await pair(browser,h,root,log,reader)
   if(restricted(log.at(-1)))break
   if(p&&p.desktop.url!==home.desktop.url)pages.push(p)
 }
 return pages
}
export async function inspectLead(browser,website,reader=read){
 const checks=[]
 const first=await scan(browser,website,checks,reader)
 const stop=checks.some(restricted)
 const retry=!first.length&&!stop
 const compareAlias=first.length&&!stop&&/^ERR_(SSL|CERT|CONNECTION|NAME)/.test(checks[0].desktop)
 if(compareAlias)await pair(browser,website,domain(website),checks,reader)
 if(compareAlias&&restricted(checks.at(-1)))return {first,second:[],checks}
 const second=stop&&!first.length?[]:await scan(browser,first[0]?.desktop.url||website,checks,reader,stop)
 if(retry&&second.length){
   const repeat=await scan(browser,second[0].desktop.url,checks,reader,checks.some(restricted))
   return {first:second,second:repeat,checks}
 }
 return {first,second,checks}
}
export async function workers(list,task,n=3){
 let cursor=0
 await Promise.all(Array.from({length:n},async()=>{while(cursor<list.length){let i=cursor++;await task(list[i],i)}}))
}
