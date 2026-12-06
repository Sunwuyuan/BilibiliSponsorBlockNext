<script setup>
import {ref,onMounted} from 'vue'
import {keys,sign,header} from './federationKey'
const props=defineProps({admin:Boolean})
const base='/api/federation',id=ref(new URLSearchParams(location.search).get('user')||''),view=ref(null),stats=ref({}),s=ref(''),session=ref(null),ticket=ref(''),error=ref(''),busy=ref(false),token=ref(''),state=ref(null),peer=ref(''),mode=ref('normal'),actor=ref(''),action=ref('submit'),allow=ref(false)
const policies=[{title:'普通节点',value:'normal'},{title:'完全信任',value:'trusted'},{title:'拉黑',value:'blocked'}]
const actions=[{title:'提交片段',value:'submit'},{title:'投票',value:'vote'},{title:'修改用户名',value:'name'}]
async function api(path,body,headers={}){
    const r=await fetch(path,{method:body===undefined?'GET':'POST',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)})
    if(!r.ok)throw Error(r.status===403?'此操作未获本站授权':`请求失败（HTTP ${r.status}）`)
    return r.json()
}
async function run(fn){busy.value=true;error.value='';try{await fn()}catch(e){error.value=e.message}finally{busy.value=false}}
async function lookup(more=false){
    const user=more?view.value.id:id.value.trim();if(!/^(?:[0-9a-f]{64}|PORT)$/.test(user))throw Error('请输入 64 位公开 ID 或公钥')
    const result=await api(base+'/users/'+user+(more?'?before='+view.value.next:''));if(more)result.history=[...view.value.history,...result.history]
    view.value=result
    if(!more){stats.value={};if(user!=='PORT'){const q=new URLSearchParams({publicUserID:result.bindings[0]?.user||user,values:JSON.stringify(['userName','segmentCount'])});stats.value=await api('/api/userInfo?'+q)}}
}
async function loginLegacy(){const secret=s.value;s.value='';const r=await api(base+'/auth',{s:secret});session.value=r.user;ticket.value=r.ticket;id.value=r.user;await lookup()}
async function loginKey(){const k=await keys(),path=base+'/auth';const r=await api(path,{}, {'X-BSB-Auth':await header(k,path,{})});session.value=r.user;ticket.value='';id.value=r.user;await lookup()}
async function link(){const k=await keys(),user=session.value;await api(base+'/link',{ticket:ticket.value,key:k.key,acceptance:await sign(k,'link',{origin:location.origin,user,key:k.key})});ticket.value='';id.value=user;await lookup()}
async function admin(path='',body){state.value=await api(base+'/admin'+path,body,{Authorization:'Bearer '+token.value})}
onMounted(()=>{if(id.value&&!props.admin)run(()=>lookup())})
</script>
<template><div>
<h1 class="text-h4 mb-5">{{ props.admin ? '联邦管理' : '联邦账户' }}</h1>
<v-alert v-if="error" type="error" class="mb-4" role="alert">{{error}}</v-alert>
<template v-if="props.admin">
<v-form @submit.prevent="run(()=>admin())"><v-text-field v-model="token" type="password" label="本站管理令牌" autocomplete="off"/><v-btn class="my-3" type="submit" color="primary" :loading="busy">进入后台</v-btn></v-form>
<template v-if="state"><p class="mb-3">{{state.self}}</p><v-alert v-if="state.scanError" type="warning">公开数据扫描待重试</v-alert>
<h2 class="text-h6 mt-5">节点策略</h2><p class="mb-3">完全信任的节点会提供其直接拉黑的域名。解除信任后，本站重新计算生效名单。</p>
<v-form @submit.prevent="run(()=>admin('/peers',{url:peer.trim(),mode}))"><v-text-field v-model="peer" label="节点 HTTPS 地址"/><v-select v-model="mode" :items="policies" label="策略"/><v-btn type="submit" :disabled="busy">保存策略</v-btn></v-form>
<v-table><thead><tr><th>节点</th><th>策略</th><th>已同步序号</th><th>状态</th></tr></thead><tbody><tr v-for="p in state.peers" :key="p.url"><td>{{p.url}}</td><td>{{policies.find(x=>x.value===p.mode)?.title}}</td><td>{{p.height}}</td><td>{{state.blocked.includes(p.url)?'已屏蔽':p.error?'等待重试':p.key?'已验签':'等待握手'}}</td></tr></tbody></v-table>
<p>生效的服务器黑名单：{{state.blocked.join('、')||'空'}}</p><h2 class="text-h6 mt-5">本站用户权限</h2>
<v-form @submit.prevent="run(()=>admin('/permissions',{user:actor.trim(),action,allow}))"><v-text-field v-model="actor" label="公开用户 ID"/><v-select v-model="action" :items="actions" label="操作"/><v-switch v-model="allow" label="解除本站限制"/><v-btn type="submit" :disabled="busy">保存权限</v-btn></v-form>
<v-list><v-list-item v-for="r in state.rules" :key="r.user+r.action" :title="r.user" :subtitle="'限制：'+actions.find(x=>x.value===r.action)?.title"/></v-list></template></template>
<template v-else><v-form @submit.prevent="run(lookup)"><v-text-field v-model="id" label="公开用户 ID 或 Ed25519 公钥"/><v-btn type="submit" class="my-3" color="primary" :loading="busy">查询账户</v-btn></v-form>
<v-expansion-panels class="mb-4"><v-expansion-panel title="验证身份与关联密钥"><v-expansion-panel-text>
<v-form @submit.prevent="run(loginLegacy)"><v-text-field v-model="s" type="password" label="旧私有 ID（仅发送给当前节点）" autocomplete="off"/><v-btn type="submit" :disabled="busy||!s">验证旧账户</v-btn></v-form>
<v-btn class="my-2" :disabled="busy" @click="run(loginKey)">使用本机签名密钥</v-btn><p v-if="session" class="text-break">已验证 {{session}}</p><v-btn v-if="ticket" :disabled="busy" @click="run(link)">关联本机公钥</v-btn>
</v-expansion-panel-text></v-expansion-panel></v-expansion-panels>
<template v-if="view"><h2 class="text-h6">{{stats.userName || '账户资料'}}</h2><p class="text-break">{{view.id}}</p><p v-if="stats.segmentCount!=null">本站片段 {{stats.segmentCount}}</p>
<h3 class="text-h6 mt-4">已验证的关联</h3><v-list v-if="view.bindings.length"><v-list-item v-for="b in view.bindings" :key="b.origin+b.key" :title="b.key" :subtitle="b.origin+' · '+b.user"/></v-list><p v-else>尚无本站采信的关联记录。</p>
<h3 class="text-h6 mt-4">当前公开数据</h3><v-table><thead><tr><th>记录</th><th>来源</th></tr></thead><tbody><tr v-for="b in view.current" :key="b.origin+b.seq"><td>{{b.kind==='name'?b.data.name:b.data.video+' · '+b.data.category+' · '+b.data.start+'–'+b.data.end+' 秒'}}</td><td>{{b.origin}}</td></tr></tbody></v-table>
<h3 class="text-h6 mt-4">操作历史</h3><v-table><thead><tr><th>节点记录时间</th><th>操作</th><th>来源 / 序号</th><th>本站判断</th></tr></thead><tbody><tr v-for="e in view.history" :key="e.cursor"><td>{{new Date(e.body.at).toLocaleString()}}</td><td>{{({link:'身份关联',segment:'片段变更',withdraw:'撤回',name:'用户名'})[e.body.kind]}}</td><td>{{e.body.origin}} · {{e.body.seq}}</td><td>{{e.allowed?'允许':'受限'}}</td></tr></tbody></v-table><v-btn v-if="view.next" :disabled="busy" @click="run(()=>lookup(true))">更早记录</v-btn></template>
<v-btn class="mt-5" variant="text" href="/federation/admin/">节点管理</v-btn></template></div></template>
