import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
test('audio segment reaches provider and returns a final SSE caption', {timeout:15000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'transcribe-test-'));
 const upstream=http.createServer(async(req,res)=>{
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   assert.equal(req.url,'/audio/transcriptions');
   assert.match(Buffer.concat(chunks).toString(),/test-audio/);
   res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({text:'A wooden chair.'}));
 });
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const reserve=http.createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
 const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const child=spawn(process.execPath,['src/transcribe-server.js'],{cwd:new URL('..',import.meta.url),
   env:{...process.env,LT_PORT:String(port),OPENAI_API_KEY:'test-placeholder',LT_OPENAI_BASE_URL:'http://127.0.0.1:'+upstream.address().port,LT_LOG_FILE:join(dir,'test.log')},stdio:'ignore'});
 const base='http://127.0.0.1:'+port,controller=new AbortController();
 try{
   let ready=false;
   for(let i=0;i<80;i++){try{ready=(await fetch(base+'/health')).ok;if(ready)break;}catch{}await delay(50);}
   assert.equal(ready,true);
   const events=await fetch(base+'/events',{signal:controller.signal});
   const reader=events.body.getReader();
   assert.equal((await fetch(base+'/segment',{method:'POST',body:'test-audio'})).status,409);
   assert.equal((await fetch(base+'/session/start',{method:'POST',body:JSON.stringify({language:'en-US'})})).status,200);
   assert.equal((await fetch(base+'/segment?seq=1&mime=audio/webm',{method:'POST',body:'test-audio'})).status,200);
   let text='';
   while(!text.includes('transcript.final')){
     const chunk=await reader.read();assert.equal(chunk.done,false);text+=new TextDecoder().decode(chunk.value);
   }
   assert.match(text,/A wooden chair/);
   const stopped=await (await fetch(base+'/session/stop',{method:'POST'})).json();
   assert.equal(stopped.session.active,false);
 }finally{
   controller.abort();child.kill();await once(child,'exit');
   upstream.closeAllConnections();await new Promise(r=>upstream.close(r));rmSync(dir,{recursive:true,force:true});
 }
});
