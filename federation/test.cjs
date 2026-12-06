const test=require('node:test');const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');const {tmpdir}=require('node:os');const {join}=require('node:path');
const {Journal,signature,account,hash}=require('./journal.cjs');const {sync}=require('./network.cjs');
test('later binding, signed replica replay, inherited blocks, local untrust and tampering',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'bsb-fed-')),a=new Journal(join(dir,'a'),'https://a.example'),b=new Journal(join(dir,'b'),'https://b.example'),k=new Journal(join(dir,'k'),'https://k.example');
 try{
  const user=hash('public test id');a.observe('name',account(k.pub),{name:'before linking'});
  const accept=signature(k.key,'link',{origin:a.url,user,key:k.pub});a.link(user,k.pub,accept);const seq=a.link(user,k.pub,accept);assert.equal(seq,2);
  assert.throws(()=>a.link(hash('another user'),k.pub,accept));
  b.discover(a.url);b.policy(a.url,'trusted');a.policy('https://blocked.example','blocked');a.discover(b.url);
  const read=async(_,p)=>p.endsWith('/node')?a.descriptor():a.feed(Number(p.split('=').pop()));
  await sync(b,a.url,read);await sync(b,a.url,read);
  assert.equal(b.last(a.url).seq,2);assert.ok(b.blocked().has('https://blocked.example'));assert.equal(b.profile(user,999).history.length,2);
  b.policy(a.url,'normal');assert.ok(!b.blocked().has('https://blocked.example'));assert.equal(b.profile(user,999).bindings.length,0);
  b.policy(a.url,'blocked');assert.equal(b.profile(user,999).history.length,0);b.policy(a.url,'trusted');
  a.policy('https://blocked.example','normal');await sync(b,a.url,read);assert.ok(!b.blocked().has('https://blocked.example'));
  a.observe('name',user,{name:'public name'});const batch=a.feed(2);batch[0].body.data.name='tampered';assert.throws(()=>b.receive(a.url,a.pub,batch));assert.equal(b.last(a.url).seq,2);
  await sync(b,a.url,read);assert.equal(b.profile(user,999).current.length,2);
 }finally{for(const j of [a,b,k])j.db.close();rmSync(dir,{recursive:true,force:true});}
});
test('HTTP authentication, deferred binding, replay and local authorization',async()=>{
 const express=require('express'),{install}=require('./http.cjs');const dir=mkdtempSync(join(tmpdir(),'bsb-auth-'));
 const j=new Journal(join(dir,'client'),'https://client.example'),url='https://bsb.wuyuan.dev',app=express();app.use(express.json());
 const secret='legacy-secret-used-only-in-tests-0001',stop=install(app,{url,dir:join(dir,'server'),legacy:async s=>hash(s),adminToken:'operator',scan:async()=>{},localBan:async()=>false});
 app.post('/api/skipSegments',(req,res)=>res.json({user:res.locals.federationUser}));
 const server=await new Promise(resolve=>{const srv=app.listen(0,'127.0.0.1',()=>resolve(srv));});
 const post=(path,body,extra={})=>fetch(`http://127.0.0.1:${server.address().port}`+path,{method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify(body)});
 const signed=(path,body)=>{const data={origin:url,method:'POST',path,body,key:j.pub,time:Date.now(),nonce:require('crypto').randomUUID()};return {'X-BSB-Auth':Buffer.from(JSON.stringify({...data,body:undefined,sig:signature(j.key,'request',data)})).toString('base64url')};};
 try {
 const path='/api/federation/auth',auth=signed(path,{});assert.equal((await (await post(path,{},auth)).json()).user,account(j.pub));assert.equal((await post(path,{},auth)).status,400);
 const {user,ticket}=await (await post(path,{s:secret})).json();assert.equal(user,hash(secret));const link='/api/federation/link';const payload={key:j.pub,ticket,acceptance:signature(j.key,'link',{origin:url,user,key:j.pub})};assert.equal((await post(link,payload)).status,200);assert.equal((await post(link,payload)).status,400);
 const submit='/api/skipSegments';assert.equal((await (await post(submit,{},signed(submit,{}))).json()).user,user);
 assert.equal((await post('/api/federation/admin/permissions',{user,allow:false,action:'submit'},{Authorization:'Bearer operator'})).status,200);assert.equal((await post(submit,{},signed(submit,{}))).status,403);
 }finally{stop();await new Promise(resolve=>server.close(resolve));j.db.close();rmSync(dir,{recursive:true,force:true});}
});
