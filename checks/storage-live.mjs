// Optional manual smoke test against the explicitly configured private storage bucket.
// Creates and removes only a randomly named test folder containing one test object.
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {createStorage,storageSettings} from '../storage.mjs';

const settings=storageSettings(process.env);
if(!settings)throw Error('Storage is not enabled.');
const storage=createStorage({settings});
const folder='storage-check-'+randomUUID();
const payload='Bisqwitt storage smoke check.';
let created=false,uploaded=null;
try{
  await storage.createFolder('',folder);created=true;
  const prepared=await storage.prepareUpload(folder,'check.txt',Buffer.byteLength(payload));
  const preflight=await fetch(prepared.url,{method:'OPTIONS',headers:{Origin:'https://storage.bisqwitt.dev','Access-Control-Request-Method':'POST'},signal:AbortSignal.timeout(20000)});
  assert.equal(preflight.headers.get('access-control-allow-origin'),'https://storage.bisqwitt.dev','CORS must permit only the dashboard origin');
  const form=new FormData();for(const [key,value] of Object.entries(prepared.fields))form.append(key,value);
  form.append('file',new Blob([payload]),'check.txt');
  const response=await fetch(prepared.url,{method:'POST',body:form,headers:{Origin:'https://storage.bisqwitt.dev'},redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error('Direct upload rejected: HTTP '+response.status);
  uploaded=prepared.id;
  const list=await storage.list(folder);assert.equal(list.entries.length,1);assert.equal(list.entries[0].name,'check.txt');
  const download=await fetch(await storage.signedDownload(folder,uploaded,false),{redirect:'error',signal:AbortSignal.timeout(20000)});
  assert.ok(download.ok);assert.equal(await download.text(),payload);assert.match(download.headers.get('content-disposition')||'',/^attachment/i);
  console.log('Live storage check passed: folder, CORS, direct upload, list and download.');
}catch(error){
  // Never log signed URLs, request headers, credentials or provider error payloads.
  console.error('Live storage check failed:',error.name,error.code,error.cause?.code,error?.$metadata?.httpStatusCode||'',error?.message?.startsWith('Direct upload rejected: HTTP ')?error.message:'');
  process.exitCode=1;
}finally{
  if(created){
    try{
      // If the upload completed but the client lost the response, clean up only
      // the objects inside our unique test folder, never another user's files.
      const list=await storage.list(folder);
      for(const item of list.entries)if(item.kind==='file')await storage.deleteFile(folder,item.id);
      await storage.deleteFolder('',folder);console.log('Test folder removed.');
    }catch{console.error('Test cleanup failed. Check the dedicated test folder:',folder);process.exitCode=1}
  }
  storage.close();
}
