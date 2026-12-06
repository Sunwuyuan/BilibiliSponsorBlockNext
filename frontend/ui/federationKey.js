const enc=new TextEncoder()
const hex=data=>Array.from(new Uint8Array(data),n=>n.toString(16).padStart(2,'0')).join('')
function canonical(x){
    if(Array.isArray(x))return '['+x.map(canonical).join(',')+']'
    if(x!==null&&typeof x==='object')return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}'
    return JSON.stringify(x)
}
function request(r){return new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})}
export async function keys(){
    const open=indexedDB.open('bsb-native-account',1)
    open.onupgradeneeded=()=>open.result.createObjectStore('keys')
    const db=await request(open)
    try{
        const read=()=>request(db.transaction('keys').objectStore('keys').get('root'))
        let pair=await read()
        if(!pair){
            const candidate=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
            const tx=db.transaction('keys','readwrite')
            try{await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);tx.objectStore('keys').add(candidate,'root')});pair=candidate}
            catch(e){if(e.name!=='ConstraintError')throw e;pair=await read()}
        }
        return {key:hex(await crypto.subtle.exportKey('raw',pair.publicKey)),privateKey:pair.privateKey}
    }finally{db.close()}
}
export async function sign(pair,domain,data){
    return hex(await crypto.subtle.sign('Ed25519',pair.privateKey,enc.encode('bsb-federation/1/'+domain+'\0'+canonical(data))))
}
export async function header(pair,path,body){
    const data={origin:location.origin,method:'POST',path,body,key:pair.key,time:Date.now(),nonce:crypto.randomUUID()}
    const sig=await sign(pair,'request',data)
    return btoa(JSON.stringify({key:pair.key,time:data.time,nonce:data.nonce,sig})).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')
}
