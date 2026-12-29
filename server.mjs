import http from 'node:http';
import fs from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import path from 'node:path';
import {createStorage,storageSettings} from './storage.mjs';
import {createStorageAuth,storageHost,storageOrigin} from './auth.mjs';

const fail=(message,status=400)=>{throw Object.assign(Error(message),{status})};
const check=(ok,message,status)=>{if(!ok)fail(message,status)};
const redirect=(res,to)=>{res.writeHead(303,{Location:to});res.end()};
const assets={'/':['storage.html','text/html'],'/storage.css':['storage.css','text/css'],'/storage.js':['storage.js','text/javascript'],'/lobby.css':['lobby.css','text/css']};
async function read(req,maxBytes=4096){
  check(req.headers['content-type']?.split(';')[0]==='application/json','JSON erwartet.',415);
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;check(size<=maxBytes,'Anfrage zu gross.',413);chunks.push(chunk)}
  try{const body=JSON.parse(Buffer.concat(chunks));if(body&&typeof body==='object'&&!Array.isArray(body))return body}catch{}
  fail('Ungültige Anfrage.');
}
export function createStorageServer({secret,storage,fetchAuth=fetch,clock=Date.now,recipeSyncToken,macDeployToken}){
  check(storage,'Storage not configured',503);
  const auth=createStorageAuth({secret,fetchAuth,clock});
  let limit={count:0,until:0},syncLimit={count:0,until:0};
  const tokenPattern=/^[a-f0-9]{64}$/;
  const revisionValid=value=>typeof value==='string'&&/^"[^"\r\n]{1,128}"$/.test(value);
  const validLibrary=value=>{
    if(!value||!Array.isArray(value.recipes)||!Array.isArray(value.customCategories)||value.recipes.length>10000)return false;
    const ids=new Set();
    for(const r of value.recipes){
      if(!r||typeof r.id!=='string'||!(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(r.id))||
        ids.has(r.id.toLowerCase())||typeof r.title!=='string'||typeof r.category!=='string'||
        !Number.isSafeInteger(r.minutes)||!Number.isSafeInteger(r.servings)||
        !Array.isArray(r.ingredients)||!r.ingredients.every(x=>typeof x==='string')||
        !Array.isArray(r.steps)||!r.steps.every(x=>typeof x==='string')||typeof r.isFavorite!=='boolean')return false;
      ids.add(r.id.toLowerCase());
    }
    return value.customCategories.every(x=>typeof x==='string');
  };
  if(recipeSyncToken&&!tokenPattern.test(recipeSyncToken))throw Error('MISE_SYNC_TOKEN must be 64 hex characters');
  if(macDeployToken&&!tokenPattern.test(macDeployToken))throw Error('MAC_DEPLOY_STORAGE_TOKEN must be 64 hex characters');
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' "+storage.bucketOrigin+"; img-src 'self' "+storage.bucketOrigin+"; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const reply=(body,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body))};
    let syncEvent=null;
    const finishSync=status=>{if(syncEvent){storage.recordRecipeActivity?.({...syncEvent,status});syncEvent=null}};
    res.once('finish',()=>finishSync(res.statusCode));
    try{
      if(req.method==='GET'&&req.url==='/healthz')return reply({ok:true});
      check(req.headers.host===storageHost&&req.headers['x-forwarded-proto']==='https','Ungültiger Host.',403);
      res.setHeader('Strict-Transport-Security','max-age=31536000');
      const post=req.method==='POST';
      check(post||req.method==='GET','Methode nicht erlaubt.',405);
      const url=new URL(req.url,storageOrigin);
      check(url.origin===storageOrigin,'Ungültiger Pfad.',400);
      if(url.pathname.startsWith('/internal/mac-build/')){
        check(macDeployToken,'Mac deployment disabled.',404);
        const supplied=req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
        check(supplied&&timingSafeEqual(Buffer.from(supplied),Buffer.from(macDeployToken)),'Unauthorized.',401);
        check(!req.headers.origin&&post,'Server requests only.',403);
        const body=await read(req);
        if(url.pathname==='/internal/mac-build/prepare')return reply(await storage.prepareMacBuild(body.id,body.size));
        if(url.pathname==='/internal/mac-build/verify')return reply(await storage.verifyMacBuild(body.id,body.size));
        if(url.pathname==='/internal/mac-build/download')return reply(await storage.signedMacBuild(body.id,body.size));
        return reply({error:'Unknown path.'},404);
      }
      if(url.pathname==='/internal/mise/overview'&&!post){
        const supplied=req.headers.authorization?.slice(7);
        check(req.headers.authorization?.startsWith('Bearer ')&&tokenPattern.test(supplied||'')&&timingSafeEqual(Buffer.from(supplied),Buffer.from(secret)),'Unauthorized.',401);
        check(!req.headers.origin,'Browser requests are not allowed.',403);
        return reply({enabled:!!recipeSyncToken,...await storage.recipeOverview()});
      }
      if(url.pathname==='/api/mise/sync'){
        check(recipeSyncToken,'Recipe sync disabled.',404);
        const supplied=req.headers.authorization?.slice(7);
        check(req.headers.authorization?.startsWith('Bearer ')&&tokenPattern.test(supplied||'')&&
          timingSafeEqual(Buffer.from(supplied),Buffer.from(recipeSyncToken)),'Unauthorized.',401);
        check(!req.headers.origin,'Browser requests are not allowed.',403);
        const id=req.headers['x-mise-device-id'];
        const platform=req.headers['x-mise-platform'];
        syncEvent={at:new Date(clock()).toISOString(),method:post?'upload':'download',deviceId:typeof id==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)?id.toLowerCase():null,platform:['iOS','macOS'].includes(platform)?platform:'Unbekannt'};
        if(syncLimit.until<=clock())syncLimit={count:0,until:clock()+60000};
        check(++syncLimit.count<=60,'Too many sync requests.',429);
        if(!post){
          const revision=req.headers['if-none-match'];
          check(revision===undefined||revisionValid(revision),'Invalid revision.');
          const snapshot=await storage.readRecipeLibrary(revision);
          if(snapshot===null){res.writeHead(304);return res.end()}
          return reply(snapshot);
        }
        const body=await read(req,32*1024*1024);
        check(body.revision===null||revisionValid(body.revision),'Invalid revision.');
        check(validLibrary(body.library),'Invalid recipe library.');
        return reply(await storage.writeRecipeLibrary(body.library,body.revision));
      }
      if(post)check(req.headers.origin===storageOrigin,'Ungültige Herkunft.',403);
      if(!post&&url.pathname==='/sso/callback')return await auth.callback(req,res,url);
      if(!post&&url.pathname==='/storage')return redirect(res,'/');
      if(!post&&Object.hasOwn(assets,url.pathname)){
        if(url.pathname==='/'&&!(await auth.authenticated(req,'/')))return auth.start(res);
        const [file,type]=assets[url.pathname];res.setHeader('Content-Type',type+'; charset=utf-8');
        return res.end(fs.readFileSync(new URL(file,import.meta.url)));
      }
      if(post&&url.pathname==='/logout'){await read(req);await auth.revoke(req,res);return reply({ok:true})}
      if(url.pathname.startsWith('/storage/api/')||url.pathname==='/storage/download'){
        check(await auth.authenticated(req),'Nicht angemeldet.',401);
        if(limit.until<=clock())limit={count:0,until:clock()+60000};
        check(++limit.count<=360,'Zu viele Anfragen. Bitte kurz warten.',429);
        const route=url.pathname;
        if(!post&&route==='/storage/api/list')return reply(await storage.list(url.searchParams.get('folder')||''));
        if(!post&&route==='/storage/api/usage')return reply(await storage.usage());
        if(!post&&route==='/storage/download')return redirect(res,await storage.signedDownload(url.searchParams.get('folder')||'',url.searchParams.get('id'),false));
        if(post&&['/storage/api/folder','/storage/api/upload','/storage/api/preview','/storage/api/delete'].includes(route)){
          const body=await read(req);
          check(await auth.authenticated(req),'Nicht angemeldet.',401);
          if(route==='/storage/api/folder')return reply(await storage.createFolder(body.folder,body.name),201);
          if(route==='/storage/api/upload')return reply(await storage.prepareUpload(body.folder,body.name,body.size));
          if(route==='/storage/api/preview')return reply({url:await storage.signedDownload(body.folder,body.id,true)});
          if(body.kind==='file')return reply(await storage.deleteFile(body.folder,body.id));
          if(body.kind==='folder')return reply(await storage.deleteFolder(body.folder,body.name));
          fail('Ungültiger Dateityp.');
        }
      }
      return reply({error:'Unbekannter Pfad.'},404);
    }catch(error){
      if(!error.status)console.error('Storage request failed:',error.name,error.code||'',error.$metadata?.httpStatusCode||'');
      return reply({error:error.status?error.message:'Cloud-Speicher momentan nicht erreichbar.'},error.status||502);
    }
  });
  server.on('close',()=>storage.close());
  return server;
}
if(process.argv[1]&&path.resolve(process.argv[1])===import.meta.filename){
  const settings=storageSettings(process.env);
  if(!settings)throw Error('Storage must be enabled and configured.');
  const storage=createStorage({settings});
  const server=createStorageServer({secret:process.env.BISQWITT_STORAGE_SSO_SECRET,storage,recipeSyncToken:process.env.MISE_SYNC_TOKEN,macDeployToken:process.env.MAC_DEPLOY_STORAGE_TOKEN});
  server.listen(Number(process.env.PORT||8080),'::',()=>console.log('Bisqwitt Storage ready'));
}
