import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import path from 'node:path';

const source=readFileSync(new URL('../src/codex-backend.js',import.meta.url),'utf8')
  .replace(/^import .*;$/gm,'').replace(/export /g,'');
function harness(platform='linux'){
  const calls=[],messages=[];
  const child=new EventEmitter();
  child.stdout=new EventEmitter();child.stderr=new EventEmitter();
  child.stdin={write(line){
    const m=JSON.parse(line);messages.push(m);
    if(!m.id)return;
    const result=m.method==='initialize'?{userAgent:'test'}:
      m.method==='thread/start'?{thread:{id:'thread-1'}}:{turn:{id:'turn-1'}};
    queueMicrotask(()=>{
      child.stdout.emit('data',JSON.stringify({id:m.id,result})+'\n');
      if(m.method==='turn/start'){
        child.stdout.emit('data',JSON.stringify({method:'item/completed',params:{threadId:'thread-1',item:{type:'agentMessage',text:'Hello'}}})+'\n');
        child.stdout.emit('data',JSON.stringify({method:'turn/completed',params:{threadId:'thread-1',turn:{status:'completed'}}})+'\n');
      }
    });
  }};
  const c=vm.createContext({console,process:{platform,execPath:'C:/Node/node.exe',env:{}},
    spawn:(...a)=>{calls.push(a);return child},
    execFileSync:()=> 'C:/Program Files/npm/codex.cmd\r\n',
    homedir:()=>'/home/test',fileURLToPath:()=>'/bridge/src/codex-backend.js',
    dirname:path.dirname,join:path.join,resolve:path.resolve,
    existsSync:()=>true,mkdirSync(){},writeFileSync(){},copyFileSync(){},
    setTimeout,clearTimeout});
  vm.runInContext(source.replace('import.meta.url','"file:///bridge/src/codex-backend.js"'),c);
  return {c,calls,messages};
}
test('initializes app-server once and reuses a thread for requests',async()=>{
  const h=harness();
  const first=await vm.runInContext('askCodex({prompt:"hello",systemPrompt:"Be brief"})',h.c);
  const next=await vm.runInContext('askCodex({prompt:"again",threadId:"thread-1"})',h.c);
  assert.equal(first.content,'Hello');assert.equal(next.threadId,'thread-1');
  assert.equal(h.calls.length,1);assert.equal(h.calls[0][1][0],'app-server');
  assert.deepEqual(h.messages.slice(0,3).map(m=>m.method),['initialize','initialized','thread/start']);
  assert.equal(h.messages.filter(m=>m.method==='thread/start').length,1);
});
test('Windows npm shim runs through Node with spaced paths intact',async()=>{
  const h=harness('win32');
  await vm.runInContext('initCodex()',h.c);
  assert.equal(h.calls[0][0],'C:/Node/node.exe');
  assert.equal(h.calls[0][1][0],'C:/Program Files/npm/node_modules/@openai/codex/bin/codex.js');
  assert.equal(h.calls[0][1][1],'app-server');
  assert.equal(h.calls[0][2].shell,undefined);
});
test('map image is forwarded on the same turn as its text',async()=>{
  const h=harness();
  await vm.runInContext('askCodex({prompt:"Describe the marked chair",image:"data:image/png;base64,AAAA"})',h.c);
  const turn=h.messages.find(m=>m.method==='turn/start');
  assert.equal(turn.params.input[0].text,'Describe the marked chair');
  assert.deepEqual(turn.params.input[1],{type:'image',url:'data:image/png;base64,AAAA'});
});
test('ignored project config is a warning but real Codex errors stay errors',()=>{
  const h=harness();
  const benign='2026-12-03T12:30:52Z ERROR codex_app_server: Ignored unsupported project-local config keys in config.toml: notify.';
  h.c.diagnostic=benign;
  assert.equal(vm.runInContext('formatCodexDiagnostic(diagnostic)',h.c),benign.replace('ERROR','WARN'));
  h.c.diagnostic='ERROR codex_app_server: Failed to initialize';
  assert.equal(vm.runInContext('formatCodexDiagnostic(diagnostic)',h.c),h.c.diagnostic);
});
