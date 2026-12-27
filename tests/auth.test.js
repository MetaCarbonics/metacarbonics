const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const gate = fs.readFileSync('cad-auth-gate.js', 'utf8');
const auth = fs.readFileSync('auth.js', 'utf8');
function gateHarness({session=true,profile={role:'developer',status:'active'},profileError=null,cold=false}={}) {
 const scripts=[],events=[],panels=[],redirects=[],classes=new Set();
 const client={auth:{getSession:async()=>({data:{session:session?{user:{id:'u1'}}:null}}),getUser:async()=>({data:{user:{id:'u1',email:'example@example.com'}}})},from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:profile,error:profileError})})})})};
 const window={location:{pathname:'/Biochar/playbook.html',search:'?project=1',replace:v=>redirects.push(v)},dispatchEvent:e=>events.push(e),_supabase:cold?undefined:client};
 const document={readyState:'complete',documentElement:{classList:{add:x=>classes.add(x),remove:x=>classes.delete(x)},dataset:{}},querySelector:()=>null,createElement:tag=>({tag,style:{},setAttribute(){},append(...items){this.items=items;}}),body:{appendChild:x=>panels.push(x)},head:{appendChild:el=>{if(el.tag==='script'){scripts.push(el.src);if(el.src.includes('supabase-js'))window.supabase={createClient:()=>client};else{assert.ok(window.supabase,'SDK must precede client');window._supabase=client;}queueMicrotask(()=>el.onload());}}}};
 const context={window,document,URLSearchParams,setTimeout,clearTimeout,CustomEvent:class {constructor(type,options){this.type=type;this.detail=options.detail;}}};vm.runInNewContext(gate,context);return {window,scripts,events,panels,redirects,classes};
}
test('cold protected page loads SDK before client and publishes verified identity',async()=>{const h=gateHarness({cold:true});const user=await h.window.MC_CAD_AUTH_READY;assert.equal(user.user.id,'u1');assert.equal(h.scripts.length,2);assert.match(h.scripts[0],/supabase-js/);assert.equal(h.events[0].type,'mc-auth-ready');assert.equal(h.redirects.length,0);assert.equal(h.classes.has('cad-auth-pending'),false);});
test('anonymous protected page redirects with original destination',async()=>{const h=gateHarness({session:false});await h.window.MC_CAD_AUTH_READY;assert.equal(h.events.length,0);assert.match(h.redirects[0],/^\/login.html\?reauth=1&next=%2FBiochar%2Fplaybook.html/);});
test('missing, disabled or unavailable profile stays blocked with visible recovery, without redirect loop',async()=>{for(const input of [{profile:null},{profile:{role:'user',status:'disabled'}},{profileError:{message:'network'}}]){const h=gateHarness(input);assert.equal(await h.window.MC_CAD_AUTH_READY,null);assert.equal(h.redirects.length,0);assert.equal(h.events.length,0);assert.equal(h.panels.length,1);assert.equal(h.classes.has('cad-auth-pending'),true);}});
function authHarness(){const listeners={},calls=[];let profile={role:'developer'};const client={auth:{getUser:async()=>({data:{user:{id:'u1'}}}),getSession:async()=>({data:{session:null}}),signOut:async()=>{calls.push('signout');return {};}},from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:profile})})}),upsert:()=>{throw Error('Login must not write roles');}})};const location={origin:'https://www.metacarbonics.com',pathname:'/Biochar/index.html',search:''};const window={_supabase:client,location,addEventListener:(type,fn)=>listeners[type]=fn,setInterval:()=>1};const storage=new Map();vm.runInNewContext(auth,{window,location,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},clearInterval(){},Date,Math,console,URLSearchParams,URL});return {window,listeners,calls,setProfile:p=>profile=p};}
test('opening another tab does not revoke the shared session; explicit logout still propagates',async()=>{const h=authHarness();h.window.metaAuth.startSessionGuards();h.listeners.storage({key:'mc:active-tab-id',newValue:'another-tab'});assert.equal(h.calls.length,0);h.listeners.storage({key:'mc:force-logout',newValue:JSON.stringify({sourceTab:'another',reason:'manual'})});await new Promise(resolve=>setImmediate(resolve));assert.equal(h.calls.length,1);assert.equal(h.window.location.href,'/login.html?reason=manual');});
test('login reads provisioned role without upserting it',async()=>{const h=authHarness();assert.equal((await h.window.metaAuth.ensureProfileForCurrentUser()).role,'developer');h.setProfile(null);await assert.rejects(h.window.metaAuth.ensureProfileForCurrentUser(),/no assigned profile/);});
test('concurrent session checks redirect once and preserve the destination', async () => {
    const { window } = authHarness();
    const redirects = [];
    window.location.replace = url => redirects.push(url);
    window.location.search = '?project=1';
    window.location.hash = '#details';
    const pending = window.metaAuth.protectPage();
    window.metaAuth.redirectToLogin();
    assert.equal(await pending, null);
    assert.deepEqual(redirects, ['/login.html?reauth=1&next=%2FBiochar%2Findex.html%3Fproject%3D1%23details']);
});
test('login preserves password whitespace and global UI awaits gate bootstrap',()=>{assert.ok(!fs.readFileSync('login.html','utf8').includes('getElementById("password").value.trim()'));assert.match(fs.readFileSync('global-auth-ui.js','utf8'),/await window.MC_CAD_AUTH_READY/);});
test('network errors are distinguished from rejected credentials',()=>{const h=authHarness();for(const error of [{message:'Failed to fetch'},{name:'AuthRetryableFetchError',message:'temporary failure'},{message:'Load failed'}])assert.match(h.window.metaAuth.getAuthErrorMessage(error),/Cannot connect.*have not been verified/);assert.equal(h.window.metaAuth.getAuthErrorMessage({message:'Invalid login credentials'}),'Invalid login credentials');});
test('login destinations reject self loops and external origins, preserving internal deep links',()=>{const h=authHarness(),destination=h.window.metaAuth.getLoginDestination;for(const input of ['/login.html?next=/login.html','login.html','/signup.html','/reset-password.html','https://example.org/page.html','//example.org/page.html'])assert.equal(destination(input,'admin'),'/metacarbonics-arr/climalink.html');assert.equal(destination('/Biochar/playbook.html?project=1#cad','developer'),'/Biochar/playbook.html?project=1#cad');assert.equal(destination(null,'developer'),'/metacarbonics-arr/index.html#projects');});

test('Biochar login waits for submit even with a saved session and navigates once', async () => {
    const { window } = authHarness();
    const redirects = [];
    window.location.pathname = '/login.html';
    window.location.search = '?next=%2FBiochar%2F';
    window.location.replace = url => redirects.push(url);
    window._supabase.auth.getSession = async () => ({ data: { session: { user: { id: 'u1' } } } });
    window._supabase.auth.signInWithPassword = async () => ({ error: null });
    const elements = {};
    const document = { getElementById(id) {
        return elements[id] ??= {
            value: 'test', classList: { add() {}, remove() {} },
            addEventListener(event, handler) { this[event] = handler; }
        };
    }};
    const html = fs.readFileSync('login.html', 'utf8');
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes('authForm'));
    vm.runInNewContext(script[1], { window, document, URLSearchParams });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(redirects, []);
    const submit = () => elements.authForm.submit({ preventDefault() {} });
    await Promise.all([submit(), submit()]);
    assert.deepEqual(redirects, ['/Biochar/']);
});
