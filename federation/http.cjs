const {randomBytes,timingSafeEqual}=require('node:crypto');
const {Journal,check,official,origin,hash,valid,hex,account}=require('./journal.cjs');
const {prefix,start}=require('./network.cjs');
const writeActions=new Map([['/api/skipsegments','submit'],['/api/voteonsponsortime','vote'],['/api/setusername','name']]);
const maxAge=120000;
function install(router,{url,dir,legacy,adminToken,scan,localBan,minLength=30}) {
    const j=new Journal(dir,url),db=j.db;
    db.exec(`CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY,user TEXT,expires INTEGER); CREATE TABLE IF NOT EXISTS denied(user TEXT,action TEXT,PRIMARY KEY(user,action));`);
    function deny(user,action) {return !!db.prepare('SELECT 1 FROM denied WHERE user=? AND action=?').get(user,action);}
    function signed(req) {
        const raw=req.get('X-BSB-Auth');check(typeof raw==='string' && raw.length<=2048,'signed request required');
        const {key,time,nonce,sig}=JSON.parse(Buffer.from(raw,'base64url').toString());
        check(Number.isSafeInteger(time) && Math.abs(Date.now()-time)<=maxAge && typeof nonce==='string' && /^[A-Za-z0-9_-]{22,64}$/.test(nonce),'expired or invalid signature');
        check(valid(key,'request',{origin:url,method:req.method,path:req.originalUrl,body:req.body||{},key,time,nonce},sig),'invalid request signature');
        db.prepare('DELETE FROM nonces WHERE expires<?').run(Date.now());
        check(db.prepare('INSERT OR IGNORE INTO nonces VALUES(?,?,?)').run(key,nonce,time+maxAge).changes,'request already used');
        return {key,user:j.binding(key)};
    }
    async function bySecret(s) {check(typeof s==='string' && s.length>=minLength && Buffer.byteLength(s)<=1024,'invalid credential');return legacy(s);}
    const admin=(req)=>{
        const bearer=req.get('Authorization')||'';
        if(adminToken && timingSafeEqual(Buffer.from(hash(bearer)),Buffer.from(hash('Bearer '+adminToken))))return true;
        return false;
    };
    const handler=fn=>async(req,res)=>{
        res.set('Cache-Control','no-store');
        try {await fn(req,res);} catch {if(!res.headersSent)res.status(400).json({error:'Invalid request, credentials, or conflicting registration'});}
    };
    router.get(prefix+'/node',handler((_req,res)=>res.json(j.descriptor())));
    router.get(prefix+'/feed',handler((req,res)=>{const n=Number(req.query.after||0);check(Number.isSafeInteger(n)&&n>=0,'cursor');res.json(j.feed(n));}));
    router.post(prefix+'/announce',handler((req,res)=>{
        const {body,sig}=req.body;check(body.v===1 && hex.test(body.key) && valid(body.key,'node',body,sig) && !j.blocked().has(body.url),'descriptor');j.discover(body.url);res.json({ok:true});
    }));
    router.post(prefix+'/auth',handler(async(req,res)=>{
        if(req.get('X-BSB-Auth'))return res.json(signed(req));
        const user=await bySecret(req.body.s),ticket=randomBytes(32).toString('hex'),expires=Date.now()+300000;
        db.prepare('DELETE FROM tickets WHERE expires<?').run(Date.now());
        db.prepare('INSERT INTO tickets VALUES(?,?,?)').run(hash(ticket),user,expires);
        res.json({user,ticket,expires});
    }));
    router.post(prefix+'/link',handler(async(req,res)=>{
        const {s,ticket,key,acceptance}=req.body;
        const row=typeof ticket==='string' && hex.test(ticket) && db.prepare('SELECT user FROM tickets WHERE id=? AND expires>=?').get(hash(ticket),Date.now());
        const user=s===undefined?(row||{}).user:await bySecret(s);check(hex.test(user),'legacy proof required');
        const seq=j.link(user,key,acceptance);
        if(row)db.prepare('DELETE FROM tickets WHERE id=?').run(hash(ticket));
        res.json({user,key,seq});
    }));
    router.get(prefix+'/users/:id',handler(async(req,res)=>{
        const id=req.params.id;check(hex.test(id)||id==='PORT','public ID');const before=Number(req.query.before||Number.MAX_SAFE_INTEGER);check(Number.isSafeInteger(before)&&before>0,'cursor');
        const view=j.profile(id,before);const bans=new Map();
        for(const e of view.history){
            if(!bans.has(e.body.user))bans.set(e.body.user,await localBan(e.body.user));
            e.allowed=!bans.get(e.body.user) && !deny(e.body.user,e.body.kind==='name'?'name':'submit');
        }
        const selected=[];
        for(const b of view.current){
            if(!bans.has(b.user))bans.set(b.user,await localBan(b.user));
            if(!bans.get(b.user) && !deny(b.user,b.kind==='name'?'name':'submit'))selected.push(b);
        }
        res.json({...view,current:selected});
    }));
    router.use(prefix+'/admin',(req,res,next)=>{res.set('Cache-Control','no-store');if(!admin(req))return res.status(403).json({error:'operator token required'});next();});
    const adminState=()=>({self:url,scanError:j.setting('scanError')||null,peers:j.peers().map(p=>({url:p.url,key:p.key,mode:p.mode,blocks:JSON.parse(p.blocks),height:j.last(p.url).seq,error:p.error})),blocked:[...j.blocked()],rules:db.prepare('SELECT user,action FROM denied ORDER BY user,action').all()});
    router.get(prefix+'/admin',handler((_req,res)=>res.json(adminState())));
    router.post(prefix+'/admin/peers',handler((req,res)=>{j.policy(req.body.url,req.body.mode);res.json(adminState());}));
    router.post(prefix+'/admin/permissions',handler((req,res)=>{
        const {user,action,allow}=req.body;check(hex.test(user)&&['submit','vote','name'].includes(action)&&typeof allow==='boolean','rule');
        if(allow)db.prepare('DELETE FROM denied WHERE user=? AND action=?').run(user,action);
        else db.prepare('INSERT OR IGNORE INTO denied VALUES(?,?)').run(user,action);
        res.json(adminState());
    }));
    router.use(async(req,res,next)=>{
        const kind=writeActions.get(req.path.replace(/\/$/,'').toLowerCase()),auth=req.get('X-BSB-Auth');
        if(!kind || !(req.method==='POST' || (kind==='vote'&&req.method==='GET')))return next();
        try {
            if(auth){
                check(req.method==='POST' && !req.query.adminUserID && req.query.userID===undefined && req.body?.userID===undefined,'ambiguous principal');
                const {user}=signed(req);res.locals.federationUser=user;
                if(deny(user,kind))return res.sendStatus(403);
            }else if(db.prepare('SELECT 1 FROM denied WHERE action=? LIMIT 1').get(kind)){
                const s=req.query.userID||req.body?.userID;if(typeof s==='string' && deny(await bySecret(s),kind))return res.sendStatus(403);
            }
            next();
        }catch{return res.status(401).json({error:'invalid or replayed authentication'});}
    });
    const stopNetwork=start(j);
    let busy=false;
    const step=async()=>{if(busy)return;busy=true;try{await scan(j);if(j.setting('scanError'))j.set('scanError',''); }catch{ j.set('scanError','public data scan failed'); }finally{busy=false;}};
    const timer=setInterval(step,5000);timer.unref();void step();
    return ()=>{clearInterval(timer);stopNetwork();};
}
module.exports={install};
