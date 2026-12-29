import {randomUUID} from 'node:crypto';
import {S3Client,ListObjectsV2Command,PutObjectCommand,HeadObjectCommand,GetObjectCommand,DeleteObjectCommand,GetBucketCorsCommand,PutBucketCorsCommand} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import {createPresignedPost} from '@aws-sdk/s3-presigned-post';

// A dedicated namespace keeps the file manager away from unrelated bucket objects.
const root='bisqwitt-drive/v1/';
const filePattern=/^_([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})_(.+)$/u;
const imageTypes={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',avif:'image/avif'};
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})};
const missing=error=>error?.$metadata?.httpStatusCode===404||['NotFound','NoSuchKey'].includes(error?.name);
const bytes=value=>Buffer.byteLength(value,'utf8');
const date=value=>value instanceof Date?value.toISOString():null;

export function storageSettings(env){
  if(env.BISQWITT_STORAGE_ENABLED!=='1')return null;
  const endpoint=new URL(env.BISQWITT_STORAGE_ENDPOINT||'');
  const bucket=env.BISQWITT_STORAGE_BUCKET||'',region=env.BISQWITT_STORAGE_REGION||'auto';
  const accessKeyId=env.BISQWITT_STORAGE_ACCESS_KEY_ID,secretAccessKey=env.BISQWITT_STORAGE_SECRET_ACCESS_KEY;
  const forcePathStyle=env.BISQWITT_STORAGE_PATH_STYLE==='1';
  const maxMiB=Number(env.BISQWITT_STORAGE_MAX_MIB||1024);
  if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/'||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)||!accessKeyId||!secretAccessKey||!Number.isSafeInteger(maxMiB)||maxMiB<1||maxMiB>4096)
    throw Error('Invalid storage configuration');
  const bucketOrigin=forcePathStyle?endpoint.origin:`https://${bucket}.${endpoint.host}`;
  return {endpoint:endpoint.origin,bucket,region,forcePathStyle,bucketOrigin,maxFileBytes:maxMiB*1024*1024,manageCors:env.BISQWITT_STORAGE_MANAGE_CORS==='1',credentials:{accessKeyId,secretAccessKey}};
}

export function validSegment(name){
  return typeof name==='string'&&name.isWellFormed()&&name.length>0&&name===name.trim()&&name!=='.'&&name!=='..'&&
    !/[\\/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name)&&bytes(name)<=255;
}
export function folderPrefix(folder){
  if(typeof folder!=='string'||bytes(folder)>700||folder.split('/').length>25||(folder!==''&&!folder.split('/').every(validSegment)))fail('Ungültiger Ordnerpfad.');
  return root+(folder?folder+'/':'');
}
function fileId(id){
  if(typeof id!=='string')fail('Ungültige Datei.');
  const match=filePattern.exec(id);
  if(!match||!validSegment(match[2])||bytes(id)>300)fail('Ungültige Datei.');
  return {id,name:match[2]};
}
const fileNameFromKey=id=>{try{return fileId(id).name}catch{return null}};
const imageType=name=>Object.hasOwn(imageTypes,name.split('.').pop()?.toLowerCase())?imageTypes[name.split('.').pop().toLowerCase()]:null;
function disposition(name,mode='attachment'){
  const ascii=name.replace(/[^\x20-\x7e]|["\\;]/g,'_');
  const encoded=encodeURIComponent(name).replace(/['()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16).toUpperCase());
  return `${mode}; filename="${ascii||'datei'}"; filename*=UTF-8''${encoded}`;
}

export function createStorage({settings,client=null,signUpload=createPresignedPost,signGet=getSignedUrl,clock=Date.now,idGenerator=randomUUID,appOrigin='https://storage.bisqwitt.dev'}){
  const {bucket,region,endpoint,forcePathStyle,credentials,bucketOrigin,maxFileBytes}=settings;
  const s3=client||new S3Client({region,endpoint,forcePathStyle,credentials,maxAttempts:3,
    requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'});
  const request=command=>s3.send(command,{abortSignal:AbortSignal.timeout(20000)});
  const base={Bucket:bucket};
  const reservations=new Map();
  let corsReady=null;
  async function ensureCors(){
    if(!settings.manageCors)return;
    if(!corsReady)corsReady=(async()=>{
      let rules=[];
      try{rules=(await request(new GetBucketCorsCommand(base))).CORSRules||[]}
      catch(error){if(!missing(error)&&error?.name!=='NoSuchCORSConfiguration')throw error}
      // Preserve other rules, add only the exact application origin when necessary.
      if(rules.some(rule=>rule.AllowedOrigins?.includes(appOrigin)&&rule.AllowedMethods?.includes('POST')&&rule.AllowedHeaders?.includes('*')))return;
      await request(new PutBucketCorsCommand({...base,CORSConfiguration:{CORSRules:[...rules,{AllowedOrigins:[appOrigin],AllowedMethods:['POST','GET','HEAD'],AllowedHeaders:['*'],ExposeHeaders:['ETag'],MaxAgeSeconds:300}]}}));
    })().catch(error=>{corsReady=null;throw error});
    await corsReady;
  }
  function prune(){for(const [key,until] of reservations)if(until<=clock())reservations.delete(key)}
  async function list(folder){
    const prefix=folderPrefix(folder),folders=new Map(),files=[];
    let token,continued=false,pages=0;
    do{
      const page=await request(new ListObjectsV2Command({...base,Prefix:prefix,Delimiter:'/',MaxKeys:1000,ContinuationToken:token}));
      for(const value of page.CommonPrefixes||[]){
        if(!value.Prefix?.startsWith(prefix)||!value.Prefix.endsWith('/'))continue;
        const name=value.Prefix.slice(prefix.length,-1);
        if(validSegment(name))folders.set(name,{kind:'folder',name});
      }
      for(const value of page.Contents||[]){
        if(!value.Key?.startsWith(prefix)||value.Key===prefix)continue;
        const id=value.Key.slice(prefix.length),name=fileNameFromKey(id);
        if(name)files.push({kind:'file',id,name,size:Number(value.Size)||0,modified:date(value.LastModified),previewable:!!imageType(name)});
      }
      const next=page.NextContinuationToken;
      continued=!!page.IsTruncated;
      if(continued&&(!next||token===next))throw Error('Invalid storage pagination');
      token=continued?next:undefined;
      // Avoid unbounded work in a single authenticated request.
      if((++pages>=12||folders.size+files.length>=10000)&&continued)break;
    }while(token);
    const byName=(a,b)=>a.name.localeCompare(b.name,'de',{numeric:true,sensitivity:'base'});
    return {folder,entries:[...folders.values()].sort(byName).concat(files.sort(byName)),truncated:continued,maxFileBytes};
  }
  async function usage(){
    let token,totalBytes=0,fileCount=0,pages=0;
    do{
      const page=await request(new ListObjectsV2Command({...base,Prefix:root,MaxKeys:1000,ContinuationToken:token}));
      for(const item of page.Contents||[]){
        if(!item.Key?.startsWith(root)||item.Key.endsWith('/'))continue;
        totalBytes+=Number(item.Size)||0;fileCount++;
      }
      const next=page.NextContinuationToken;
      if(page.IsTruncated&&(!next||token===next))throw Error('Invalid storage pagination');
      token=page.IsTruncated?next:undefined;
      if(++pages>=100&&token)break;
    }while(token);
    return {totalBytes,fileCount,truncated:!!token};
  }
  async function requireFolder(folder){
    const prefix=folderPrefix(folder);
    if(folder){
      const found=await request(new ListObjectsV2Command({...base,Prefix:prefix,MaxKeys:1}));
      if(!(found.Contents||[]).length)fail('Der Ordner existiert nicht mehr.',404);
    }
    return prefix;
  }
  async function createFolder(folder,name){
    if(!validSegment(name))fail('Ungültiger Ordnername.');
    const prefix=await requireFolder(folder),nested=folder?`${folder}/${name}`:name;
    folderPrefix(nested);
    const contents=await list(folder);
    if(contents.truncated)fail('Zu viele Einträge in diesem Ordner.',409);
    if(contents.entries.some(item=>item.name===name))fail('Dieser Name existiert bereits.',409);
    try{await request(new PutObjectCommand({...base,Key:prefix+name+'/',Body:new Uint8Array(),ContentLength:0,ContentType:'application/octet-stream',IfNoneMatch:'*'}))}
    catch(error){if(error?.$metadata?.httpStatusCode===412)fail('Dieser Ordner existiert bereits.',409);throw error}
    return {folder:nested};
  }
  async function prepareUpload(folder,name,size){
    if(!validSegment(name))fail('Ungültiger Dateiname.');
    if(!Number.isSafeInteger(size)||size<0||size>maxFileBytes)fail('Die Datei ist zu gross oder ungültig.',413);
    const prefix=await requireFolder(folder),contents=await list(folder);
    if(contents.truncated)fail('Zu viele Einträge in diesem Ordner.',409);
    prune();
    const used=new Set(contents.entries.map(item=>item.name));
    const original=name,lastDot=name.lastIndexOf('.'),stem=lastDot>0?name.slice(0,lastDot):name,extension=lastDot>0?name.slice(lastDot):'';
    for(let i=2;used.has(name)||reservations.has(prefix+name);i++){
      name=`${stem} (${i})${extension}`;
      if(!validSegment(name))fail(`Der Dateiname ${original} ist zu lang für ein Duplikat.`,409);
    }
    const id=`_${idGenerator()}_${name}`,Key=prefix+id;
    if(bytes(Key)>1024)fail('Der Dateipfad ist zu lang.');
    reservations.set(prefix+name,clock()+300000);
    try{
      await ensureCors();
      // An exact-object, exact-size POST policy: browser transfers directly to S3.
      // The random file ID prevents overwriting another object even with concurrent requests.
      const contentType='application/octet-stream';
      const post=await signUpload(s3,{...base,Key,Expires:300,Fields:{'Content-Type':contentType,'Cache-Control':'private, no-store'},
        Conditions:[['eq','$key',Key],['eq','$Content-Type',contentType],['eq','$Cache-Control','private, no-store'],['content-length-range',size,size]]});
      if(new URL(post.url).origin!==bucketOrigin)throw Error('Unexpected storage URL');
      return {id,name,url:post.url,fields:post.fields};
    }catch(error){reservations.delete(prefix+name);throw error}
  }
  async function checkFile(folder,id){
    const item=fileId(id),Key=folderPrefix(folder)+id;
    try{await request(new HeadObjectCommand({...base,Key}))}catch(error){if(missing(error))fail('Datei nicht gefunden.',404);throw error}
    return {...item,Key};
  }
  async function signedDownload(folder,id,preview=false){
    const {Key,name}=await checkFile(folder,id);
    const type=preview?imageType(name):'application/octet-stream';
    if(!type)fail('Für diesen Dateityp ist keine Vorschau verfügbar.',415);
    const url=await signGet(s3,new GetObjectCommand({...base,Key,ResponseContentDisposition:disposition(name,preview?'inline':'attachment'),
      ResponseContentType:type,ResponseCacheControl:'private, no-store'}),{expiresIn:60});
    if(new URL(url).origin!==bucketOrigin)throw Error('Unexpected storage URL');
    return url;
  }
  async function deleteFile(folder,id){
    const {Key}=await checkFile(folder,id);
    await request(new DeleteObjectCommand({...base,Key}));
    return {ok:true};
  }
  async function deleteFolder(folder,name){
    if(!validSegment(name))fail('Ungültiger Ordnername.');
    const prefix=folderPrefix(folder?`${folder}/${name}`:name);
    // Never recursively delete: users must empty a folder deliberately first.
    const found=await request(new ListObjectsV2Command({...base,Prefix:prefix,MaxKeys:2}));
    if(found.IsTruncated||(found.Contents||[]).some(item=>item.Key!==prefix))fail('Der Ordner ist nicht leer.',409);
    if(!(found.Contents||[]).some(item=>item.Key===prefix))fail('Ordner nicht gefunden.',404);
    await request(new DeleteObjectCommand({...base,Key:prefix}));
    return {ok:true};
  }
  // Private, isolated namespace for iOS build artifacts.
  function macKey(id){
    if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))fail('Invalid build ID.');
    return 'mac-builds/v1/'+id+'.ipa';
  }
  function macSize(size){
    if(!Number.isSafeInteger(size)||size<1||size>maxFileBytes)fail('Invalid IPA size.',413);
  }
  async function prepareMacBuild(id,size){
    macSize(size);
    const Key=macKey(id),type='application/octet-stream';
    const post=await signUpload(s3,{...base,Key,Expires:300,
      Fields:{'Content-Type':type,'Cache-Control':'private, no-store'},
      Conditions:[['eq','$key',Key],['eq','$Content-Type',type],['eq','$Cache-Control','private, no-store'],['content-length-range',size,size]]});
    if(new URL(post.url).origin!==bucketOrigin)throw Error('Unexpected storage URL');
    return {url:post.url,fields:post.fields};
  }
  async function verifyMacBuild(id,size){
    macSize(size);
    const Key=macKey(id);
    let file;
    try{file=await request(new HeadObjectCommand({...base,Key}))}
    catch(error){if(missing(error))fail('IPA not uploaded.',404);throw error}
    if(file.ContentLength!==size)fail('IPA size mismatch.',409);
    return {ok:true};
  }
  async function signedMacBuild(id,size){
    await verifyMacBuild(id,size);
    const url=await signGet(s3,new GetObjectCommand({...base,Key:macKey(id),
      ResponseContentType:'application/octet-stream',ResponseCacheControl:'private, no-store'}),{expiresIn:900});
    if(new URL(url).origin!==bucketOrigin)throw Error('Unexpected storage URL');
    return {url};
  }
  // Separate from the file manager namespace; never expose this key via Drive.
  const syncKey='mise-sync/v1/library.json';
  async function readRecipeLibrary(revision){
    try{
      const object=await request(new GetObjectCommand({...base,Key:syncKey,...(revision?{IfNoneMatch:revision}:{})}));
      if(!object.ETag||!object.Body)throw Error('Invalid recipe snapshot');
      const chunks=[];let size=0;
      for await(const chunk of object.Body){
        size+=chunk.length;
        if(size>32*1024*1024)fail('Recipe library too large.',413);
        chunks.push(chunk);
      }
      return {revision:object.ETag,library:JSON.parse(Buffer.concat(chunks).toString('utf8'))};
    }catch(error){
      if(error?.$metadata?.httpStatusCode===304||error?.name==='NotModified')return null;
      if(missing(error))return {revision:null,library:{recipes:[],customCategories:[]}};
      throw error;
    }
  }
  async function writeRecipeLibrary(library,revision){
    const Body=Buffer.from(JSON.stringify(library));
    if(Body.length>32*1024*1024)fail('Recipe library too large.',413);
    try{
      const result=await request(new PutObjectCommand({...base,Key:syncKey,Body,ContentLength:Body.length,
        ContentType:'application/json',CacheControl:'private, no-store',
        ...(revision?{IfMatch:revision}:{IfNoneMatch:'*'})}));
      if(!result.ETag)throw Error('Missing recipe revision');
      return {revision:result.ETag};
    }catch(error){
      if([409,412].includes(error?.$metadata?.httpStatusCode))fail('Recipe library changed. Retry sync.',409);
      throw error;
    }
  }
  // Small private activity journal, separate from recipe contents and Drive.
  const journalKey='mise-sync/v1/activity.json';
  let journalQueue=Promise.resolve(),queued=0;
  const emptyJournal=()=>({events:[],devices:[]});
  async function readJournal(){
    try{
      const object=await request(new GetObjectCommand({...base,Key:journalKey}));
      const chunks=[];let size=0;
      for await(const chunk of object.Body){size+=chunk.length;if(size>512*1024)throw Error('Invalid sync journal');chunks.push(chunk)}
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }catch(error){if(missing(error))return emptyJournal();throw error}
  }
  function recordRecipeActivity(event){
    if(queued>=100)return;
    queued++;
    journalQueue=journalQueue.then(async()=>{
      const journal=await readJournal();
      journal.events.unshift(event);journal.events=journal.events.slice(0,200);
      if(event.deviceId){
        const previous=journal.devices.find(d=>d.id===event.deviceId);
        journal.devices=journal.devices.filter(d=>d.id!==event.deviceId);
        journal.devices.unshift({id:event.deviceId,platform:event.platform,firstSeen:previous?.firstSeen||event.at,lastSeen:event.at,lastStatus:event.status,requests:(previous?.requests||0)+1});
        journal.devices=journal.devices.slice(0,100);
      }
      const Body=Buffer.from(JSON.stringify(journal));
      await request(new PutObjectCommand({...base,Key:journalKey,Body,ContentLength:Body.length,ContentType:'application/json',CacheControl:'private, no-store'}));
    }).catch(()=>console.error('Sync activity could not be stored.')).finally(()=>queued--);
  }
  async function recipeOverview(){
    await journalQueue;
    const [journal,snapshot]=await Promise.all([readJournal(),request(new HeadObjectCommand({...base,Key:syncKey})).catch(error=>{if(missing(error))return null;throw error})]);
    return {...journal,snapshot:snapshot?{bytes:snapshot.ContentLength??null,modified:date(snapshot.LastModified)}:null};
  }
  return {bucketOrigin,maxFileBytes,list,usage,createFolder,prepareUpload,signedDownload,deleteFile,deleteFolder,
    prepareMacBuild,verifyMacBuild,signedMacBuild,readRecipeLibrary,writeRecipeLibrary,recordRecipeActivity,recipeOverview,close:()=>s3.destroy?.()};
}
