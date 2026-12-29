import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {createStorage} from '../storage.mjs';
import {createStorageServer} from '../server.mjs';
import {storageHost} from '../auth.mjs';

const token='a'.repeat(64);
const library={recipes:[{id:'00000000-0000-4000-8000-000000000001',title:'Pasta',category:'Hauptgericht',
  minutes:20,servings:2,ingredients:['Pasta'],steps:['Cook'],isFavorite:false,photoData:'YWJj'}],customCategories:[]};
const statusError=status=>Object.assign(Error('S3'),{$metadata:{httpStatusCode:status}});
function setup(){
  let object,journal;let counter=0;
  const calls=[];
  const storage=createStorage({settings:{bucket:'private',bucketOrigin:'https://bucket.example',maxFileBytes:1024},
    client:{async send(command){
      const o=command.input;calls.push(o);
      if(o.Key==='mise-sync/v1/activity.json'){
        if(command.constructor.name==='GetObjectCommand'){
          if(!journal)throw statusError(404);
          return {Body:(async function*(){yield journal})()};
        }
        if(command.constructor.name==='PutObjectCommand'){journal=o.Body;return {}}
      }
      assert.equal(o.Key,'mise-sync/v1/library.json');
      if(command.constructor.name==='HeadObjectCommand'){
        if(!object)throw statusError(404);
        return {ContentLength:object.Body.length,LastModified:new Date('2026-12-29T00:00:00Z')};
      }
      if(command.constructor.name==='GetObjectCommand'){
        if(!object)throw statusError(404);
        if(o.IfNoneMatch===object.ETag)throw statusError(304);
        return {...object,Body:(async function*(){yield object.Body})()};
      }
      if(command.constructor.name==='PutObjectCommand'){
        if(object?o.IfMatch!==object.ETag:o.IfNoneMatch!=='*')throw statusError(412);
        object={ETag:'"'+(++counter)+'"',Body:o.Body};
        return {ETag:object.ETag};
      }
      throw Error('Unexpected request');
    }}});
  return {storage,calls};
}

test('private sync stores images, rejects stale writes and skips unchanged downloads',async()=>{
  const {storage,calls}=setup();
  assert.deepEqual(await storage.readRecipeLibrary(),{revision:null,library:{recipes:[],customCategories:[]}});
  const first=await storage.writeRecipeLibrary(library,null);
  assert.deepEqual(await storage.readRecipeLibrary(),{...first,library});
  assert.equal(await storage.readRecipeLibrary(first.revision),null);
  await assert.rejects(storage.writeRecipeLibrary(library,null),{status:409});
  const updated={...library,recipes:[{...library.recipes[0],isFavorite:true}]};
  const next=await storage.writeRecipeLibrary(updated,first.revision);
  await assert.rejects(storage.writeRecipeLibrary(library,first.revision),{status:409});
  assert.deepEqual(await storage.readRecipeLibrary(),{...next,library:updated});
  assert.ok(calls.every(x=>x.Key.startsWith('mise-sync/')&&!x.Key.startsWith('bisqwitt-drive/')));
});

test('native API authentication, TLS host, validation and optimistic revision',async t=>{
  const {storage,calls}=setup();
  const server=createStorageServer({storage,secret:'b'.repeat(64),recipeSyncToken:token});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const call=(method,body,headers={})=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:server.address().port,path:headers.path||'/api/mise/sync',method,headers:{
      host:storageHost,'x-forwarded-proto':'https','content-type':'application/json',authorization:'Bearer '+token,...headers}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,body:chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null}));
    });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  assert.equal((await call('GET',null,{authorization:'Bearer '+'c'.repeat(64)})).status,401);
  assert.equal((await call('GET',null,{'x-forwarded-proto':'http'})).status,403);
  assert.equal((await call('POST',{revision:null,library},{origin:'https://evil.example'})).status,403);
  assert.equal(calls.length,0);
  assert.equal((await call('POST',{revision:null,library:{recipes:[{}],customCategories:[]}})).status,400);
  assert.equal((await call('POST',{revision:null,library:{...library,recipes:[...library.recipes,...library.recipes]}})).status,400);
  const device='aaaaaaaa-1111-4222-8333-444444444444';
  const initial=await call('GET',null,{'x-mise-device-id':device,'x-mise-platform':'iOS'});assert.equal(initial.status,200);assert.equal(initial.body.revision,null);
  const saved=await call('POST',{revision:null,library});assert.equal(saved.status,200);
  assert.equal((await call('GET',null,{'if-none-match':saved.body.revision})).status,304);
  assert.deepEqual((await call('GET')).body,{...saved.body,library});
  assert.equal((await call('POST',{revision:null,library})).status,409);
  assert.equal((await call('POST',{revision:saved.body.revision,library})).status,200);
  const overviewHeaders={path:'/internal/mise/overview',authorization:'Bearer '+'b'.repeat(64)};
  assert.equal((await call('GET',null,{...overviewHeaders,authorization:'Bearer '+token})).status,401);
  const overview=(await call('GET',null,overviewHeaders)).body;
  assert.equal(overview.enabled,true);assert.equal(overview.devices[0].id,device);assert.equal(overview.devices[0].platform,'iOS');
  assert.ok(overview.events.some(e=>e.status===304));assert.ok(overview.events.some(e=>e.status===409));
  assert.ok(overview.snapshot.bytes>0);assert.equal(Object.hasOwn(overview,'library'),false);
});
