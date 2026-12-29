import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {createStorage,storageSettings,folderPrefix,validSegment} from '../storage.mjs';
import {createStorageServer} from '../server.mjs';
import {storageHost,storageOrigin} from '../auth.mjs';
import {createHash} from 'node:crypto';
import {S3Client} from '@aws-sdk/client-s3';

const settings=storageSettings({BISQWITT_STORAGE_ENABLED:'1',BISQWITT_STORAGE_ENDPOINT:'https://t3.storageapi.dev',BISQWITT_STORAGE_BUCKET:'test-bucket-123',
  BISQWITT_STORAGE_ACCESS_KEY_ID:'test-access',BISQWITT_STORAGE_SECRET_ACCESS_KEY:'test-secret',BISQWITT_STORAGE_MANAGE_CORS:'1'});
const origin=settings.bucketOrigin;
const prefix=folderPrefix('');
const sampleId='_00000000-0000-4000-8000-000000000001_Foto.jpg';
function fakeStorage(){
  const objects=new Map(),calls=[],uploads=[],downloads=[];
  let rules=[{AllowedOrigins:['https://other.example'],AllowedMethods:['GET']}],next=0,time=1000;
  const missing=()=>Object.assign(Error('missing'),{$metadata:{httpStatusCode:404}});
  const client={async send(command){
    const type=command.constructor.name,o=command.input;calls.push({type,o});
    if(type==='ListObjectsV2Command'){
      const common=new Set(),contents=[];
      for(const [Key,Size] of objects){
        if(!Key.startsWith(o.Prefix))continue;
        const relative=Key.slice(o.Prefix.length),index=o.Delimiter?relative.indexOf(o.Delimiter):-1;
        if(index>=0){common.add(o.Prefix+relative.slice(0,index+1));continue}
        contents.push({Key,Size,LastModified:new Date('2026-12-24T11:30:00Z')});
      }
      const sorted=[...contents.map(x=>({content:x})),...[...common].map(Prefix=>({prefix:{Prefix}}))];
      const offset=Number(o.ContinuationToken||0),selected=sorted.slice(offset,offset+o.MaxKeys),remaining=offset+selected.length<sorted.length;
      return {Contents:selected.flatMap(x=>x.content?[x.content]:[]),CommonPrefixes:selected.flatMap(x=>x.prefix?[x.prefix]:[]),IsTruncated:remaining,NextContinuationToken:remaining?String(offset+selected.length):undefined};
    }
    if(type==='PutObjectCommand'){objects.set(o.Key,o.ContentLength);return {}}
    if(type==='HeadObjectCommand'){if(!objects.has(o.Key))throw missing();return {ContentLength:objects.get(o.Key)}}
    if(type==='DeleteObjectCommand'){objects.delete(o.Key);return {}}
    if(type==='GetBucketCorsCommand')return {CORSRules:rules};
    if(type==='PutBucketCorsCommand'){rules=o.CORSConfiguration.CORSRules;return {}}
    throw Error(type);
  }};
  const storage=createStorage({settings,client,clock:()=>time,idGenerator:()=>`00000000-0000-4000-8000-${String(++next).padStart(12,'0')}`,
    signUpload:async(_client,options)=>{uploads.push(options);return {url:origin+'/',fields:{key:options.Key,'Content-Type':'application/octet-stream',policy:'test-policy'}}},
    signGet:async(_client,command,options)=>{downloads.push({input:command.input,options});return origin+'/signed-download?token=test'}});
  return {storage,objects,calls,uploads,downloads,getRules:()=>rules,advance:ms=>time+=ms};
}

test('storage config is explicit, scalable and never accepts an insecure endpoint',()=>{
  assert.equal(storageSettings({}),null);
  assert.equal(settings.maxFileBytes,1024**3);
  assert.equal(settings.bucketOrigin,'https://test-bucket-123.t3.storageapi.dev');
  assert.throws(()=>storageSettings({BISQWITT_STORAGE_ENABLED:'1',BISQWITT_STORAGE_ENDPOINT:'http://evil.test'}));
  for(const segment of ['', '.', '..', ' a','a ', 'a/b','a\\b','a\n','\ud800'])assert.equal(validSegment(segment),false,segment);
  for(const folder of ['/','../private','folder/../x','a//b','a/','a\\b',null])assert.throws(()=>folderPrefix(folder));
  assert.equal(validSegment('Ferien 2026 🏔️'),true);
});

test('direct upload is confined to a random object and exact byte size, with a private origin rule',async()=>{
  const {storage,objects,calls,uploads,downloads,getRules}=fakeStorage();
  await storage.createFolder('','Bilder');
  await storage.createFolder('Bilder','Ferien');
  const first=await storage.prepareUpload('Bilder/Ferien','Foto.jpg',120);
  assert.equal(first.name,'Foto.jpg');assert.match(first.id,/^_.*_Foto\.jpg$/);
  const key=uploads[0].Key;
  assert.ok(key.startsWith(prefix+'Bilder/Ferien/'));
  assert.deepEqual(uploads[0].Conditions.find(x=>x[0]==='content-length-range'),['content-length-range',120,120]);
  assert.equal(uploads[0].Expires,300);
  assert.equal(uploads[0].Fields['Content-Type'],'application/octet-stream');
  assert.ok(getRules().some(rule=>rule.AllowedOrigins.includes('https://storage.bisqwitt.dev')&&rule.AllowedMethods.includes('POST')));
  assert.ok(getRules().some(rule=>rule.AllowedOrigins.includes('https://other.example')));
  assert.equal(calls.filter(call=>call.type==='PutBucketCorsCommand').length,1);
  objects.set(key,120); // Simulates the browser completing the signed POST.
  const second=await storage.prepareUpload('Bilder/Ferien','Foto.jpg',5);
  assert.equal(second.name,'Foto (2).jpg');assert.notEqual(first.id,second.id);
  assert.equal(calls.filter(call=>call.type==='PutBucketCorsCommand').length,1);
  await assert.rejects(storage.prepareUpload('Bilder/Ferien','big.zip',1024**3+1),{status:413});
  await assert.rejects(storage.prepareUpload('missing','file.txt',1),{status:404});
  await assert.rejects(storage.prepareUpload('Bilder/../privat','file.txt',1),{status:400});
  const rootList=await storage.list('');assert.deepEqual(rootList.entries,[{kind:'folder',name:'Bilder'}]);
  const files=(await storage.list('Bilder/Ferien')).entries;
  assert.equal(files.length,1);assert.equal(files[0].name,'Foto.jpg');assert.equal(files[0].previewable,true);
  assert.equal(files[0].size,120);assert.equal(files[0].id,first.id);
  assert.equal((await storage.usage()).totalBytes,120);
  await storage.signedDownload('Bilder/Ferien',first.id,false);
  assert.match(downloads[0].input.ResponseContentDisposition,/^attachment/);assert.equal(downloads[0].input.ResponseContentType,'application/octet-stream');
  assert.equal(downloads[0].options.expiresIn,60);
  await storage.signedDownload('Bilder/Ferien',first.id,true);
  assert.equal(downloads[1].input.ResponseContentType,'image/jpeg');assert.match(downloads[1].input.ResponseContentDisposition,/^inline/);
  await assert.rejects(storage.deleteFolder('Bilder','Ferien'),{status:409});
  await assert.rejects(storage.deleteFile('Bilder/Ferien','../../other'),{status:400});
  await storage.deleteFile('Bilder/Ferien',first.id);
  await storage.deleteFolder('Bilder','Ferien');await storage.deleteFolder('','Bilder');
  assert.equal((await storage.list('')).entries.length,0);
  assert.equal((await storage.usage()).totalBytes,0);
});

test('listing filters unrelated objects and never previews active HTML/SVG',async()=>{
  const {storage,objects}=fakeStorage();
  objects.set('another-service/data.txt',9000);objects.set(prefix+'ordinary-object',25);
  objects.set(prefix+sampleId,100);
  const html='_00000000-0000-4000-8000-000000000002_script.html';objects.set(prefix+html,5);
  const svg='_00000000-0000-4000-8000-000000000003_vector.svg';objects.set(prefix+svg,1);
  assert.deepEqual((await storage.list('')).entries.map(x=>x.name),['Foto.jpg','script.html','vector.svg']);
  await assert.rejects(storage.signedDownload('',html,true),{status:415});
  await assert.rejects(storage.signedDownload('',svg,true),{status:415});
  await assert.rejects(storage.signedDownload('',sampleId.replace('Foto','Other')),{status:404});
});

test('actual AWS SDK produces an origin-bound POST policy and short-lived GET URL offline',async()=>{
  const client=new S3Client({endpoint:settings.endpoint,region:settings.region,credentials:settings.credentials,requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'});
  client.send=async command=>{
    if(command.constructor.name==='ListObjectsV2Command')return {Contents:[],CommonPrefixes:[]};
    if(command.constructor.name==='HeadObjectCommand')return {ContentLength:32};
    throw Error('Unexpected command');
  };
  const storage=createStorage({settings:{...settings,manageCors:false},client,idGenerator:()=> '00000000-0000-4000-8000-000000000001'});
  try{
    const prepared=await storage.prepareUpload('','Foto.jpg',32);
    assert.equal(new URL(prepared.url).origin,origin);
    const field=Object.entries(prepared.fields).find(([key])=>key.toLowerCase()==='policy')?.[1];
    const policy=JSON.parse(Buffer.from(field,'base64').toString('utf8'));
    assert.deepEqual(policy.conditions.find(condition=>Array.isArray(condition)&&condition[0]==='content-length-range'),['content-length-range',32,32]);
    assert.ok(policy.conditions.some(condition=>Array.isArray(condition)&&condition[1]==='$key'&&condition[2]===prefix+sampleId));
    assert.ok(!JSON.stringify(prepared).includes(settings.credentials.secretAccessKey));
    const url=new URL(await storage.signedDownload('',sampleId,false));
    assert.equal(url.origin,origin);assert.equal(url.searchParams.get('X-Amz-Expires'),'60');
    assert.match(url.searchParams.get('response-content-disposition'),/^attachment/);
    assert.ok(!url.href.includes(settings.credentials.secretAccessKey));
  }finally{storage.close()}
});

test('storage service requires an SSO grant, validates origin and revokes the central session',async t=>{
  const {storage,objects}=fakeStorage();objects.set(prefix+sampleId,10);
  const secret='a'.repeat(64),grant='b'.repeat(64),code='c'.repeat(64);
  let active=false,challenge=null,cookieJar={};
  const fetchAuth=async(url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer '+secret);
    const body=JSON.parse(options.body);
    const route=new URL(url).pathname;
    if(route==='/sso/exchange'){
      assert.equal(body.code,code);
      assert.equal(createHash('sha256').update(body.verifier).digest('hex'),challenge);
      active=true;
      return Response.json({grant,expiresAt:Date.now()+3600000});
    }
    if(route==='/sso/session')return Response.json({authenticated:active&&body.grant===grant});
    if(route==='/sso/revoke'){assert.equal(body.grant,grant);active=false;return Response.json({ok:true})}
    throw Error('Unexpected SSO route');
  };
  const server=createStorageServer({secret,storage,fetchAuth});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  function call(path,body,headers={}){return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:server.address().port,path,method:body===undefined?'GET':'POST',headers:{host:storageHost,origin:storageOrigin,'x-forwarded-proto':'https',cookie:Object.values(cookieJar).join('; '),'content-type':'application/json',...headers}},async res=>{
      let text='';for await(const chunk of res)text+=chunk;
      for(const line of res.headers['set-cookie']||[]){const value=line.split(';')[0];cookieJar[value.split('=')[0]]=value}
      let data;try{data=JSON.parse(text)}catch{}
      resolve({status:res.statusCode,text,data,headers:res.headers});
    });req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
  })}
  assert.equal((await call('/storage/api/list')).status,401);
  assert.equal((await call('/storage/api/upload',{folder:'',name:'x',size:1})).status,401);
  assert.equal((await call('/storage/download?id='+encodeURIComponent(sampleId))).status,401);
  const start=await call('/');
  const authorize=new URL(start.headers.location);
  assert.equal(authorize.origin,'https://bisqwitt.dev');
  assert.equal(authorize.searchParams.get('client'),'storage');
  challenge=authorize.searchParams.get('state');
  assert.equal((await call('/sso/callback?code='+code+'&state='+'0'.repeat(64))).status,403);
  assert.equal((await call('/sso/callback?code='+code+'&state='+challenge)).status,303);
  const page=await call('/');assert.equal(page.status,200);assert.match(page.text,/Deine <em>Dateien/);assert.ok(page.headers['content-security-policy'].includes(origin));
  assert.equal((await call('/storage.js')).status,200);assert.equal((await call('/storage.css')).status,200);
  assert.equal((await call('/storage/api/list')).data.entries[0].id,sampleId);
  assert.equal((await call('/storage/api/usage')).data.totalBytes,10);
  assert.equal((await call('/storage/api/folder',{folder:'',name:'Documents'},{origin:'https://evil.test'})).status,403);
  assert.equal((await call('/storage/api/folder',{folder:'',name:'Documents'})).status,201);
  const result=await call('/storage/download?id='+encodeURIComponent(sampleId));
  assert.equal(result.status,303);assert.equal(result.headers.location,origin+'/signed-download?token=test');
  assert.equal((await call('/storage/api/preview',{folder:'',id:sampleId})).data.url,result.headers.location);
  assert.equal((await call('/logout',{})).status,200);assert.equal(active,false);
  assert.equal((await call('/storage/api/list')).status,401);
});

test('Mac IPA uploads use a separate private namespace and verify exact object size before signing downloads',async()=>{
  const {storage,objects,uploads,downloads}=fakeStorage();
  const id='a'.repeat(64),key='mac-builds/v1/'+id+'.ipa';
  await assert.rejects(storage.prepareMacBuild('../unsafe',100),{status:400});
  await assert.rejects(storage.prepareMacBuild(id,0),{status:413});
  const ticket=await storage.prepareMacBuild(id,100);
  assert.equal(ticket.fields.key,key);
  assert.deepEqual(uploads[0].Conditions.find(c=>c[0]==='content-length-range'),['content-length-range',100,100]);
  await assert.rejects(storage.signedMacBuild(id,100),{status:404});
  objects.set(key,99);
  await assert.rejects(storage.verifyMacBuild(id,100),{status:409});
  objects.set(key,100);
  assert.deepEqual(await storage.verifyMacBuild(id,100),{ok:true});
  assert.equal((await storage.signedMacBuild(id,100)).url,origin+'/signed-download?token=test');
  assert.equal(downloads[0].input.Key,key);
  assert.equal(downloads[0].options.expiresIn,900);
  assert.deepEqual((await storage.list('')).entries,[]);
});

test('Mac artifact server API rejects browser calls and other credentials',async t=>{
  const {storage,objects}=fakeStorage();
  const key='b'.repeat(64),secret='c'.repeat(64),id='d'.repeat(64);
  const server=createStorageServer({secret,storage,macDeployToken:key});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  function call(route,token,extra={}){return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:server.address().port,path:'/internal/mac-build/'+route,method:'POST',
      headers:{host:storageHost,'x-forwarded-proto':'https','content-type':'application/json',authorization:'Bearer '+token,...extra}},
      async res=>{let text='';for await(const chunk of res)text+=chunk;resolve({status:res.statusCode,data:JSON.parse(text)})});
    req.on('error',reject);req.end(JSON.stringify({id,size:100}));
  })}
  assert.equal((await call('prepare',secret)).status,401);
  assert.equal((await call('prepare',key,{origin:storageOrigin})).status,403);
  assert.equal((await call('prepare',key)).status,200);
  assert.equal((await call('download',key)).status,404);
  objects.set('mac-builds/v1/'+id+'.ipa',100);
  assert.equal((await call('verify',key)).status,200);
  assert.equal((await call('download',key)).status,200);
});
