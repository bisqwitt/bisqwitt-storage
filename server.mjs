import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {createStorage,storageSettings} from './storage.mjs';
import {createStorageAuth,storageHost,storageOrigin} from './auth.mjs';

const fail=(message,status=400)=>{throw Object.assign(Error(message),{status})};
const check=(ok,message,status)=>{if(!ok)fail(message,status)};
const redirect=(res,to)=>{res.writeHead(303,{Location:to});res.end()};
const assets={'/':['storage.html','text/html'],'/storage.css':['storage.css','text/css'],'/storage.js':['storage.js','text/javascript'],'/lobby.css':['lobby.css','text/css']};
async function read(req){
  check(req.headers['content-type']?.split(';')[0]==='application/json','JSON erwartet.',415);
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;check(size<=4096,'Anfrage zu gross.',413);chunks.push(chunk)}
  try{const body=JSON.parse(Buffer.concat(chunks));if(body&&typeof body==='object'&&!Array.isArray(body))return body}catch{}
  fail('Ungültige Anfrage.');
}
export function createStorageServer({secret,storage,fetchAuth=fetch,clock=Date.now}){
  check(storage,'Storage not configured',503);
  const auth=createStorageAuth({secret,fetchAuth,clock});
  let limit={count:0,until:0};
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' "+storage.bucketOrigin+"; img-src 'self' "+storage.bucketOrigin+"; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const reply=(body,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body))};
    try{
      if(req.method==='GET'&&req.url==='/healthz')return reply({ok:true});
      check(req.headers.host===storageHost&&req.headers['x-forwarded-proto']==='https','Ungültiger Host.',403);
      res.setHeader('Strict-Transport-Security','max-age=31536000');
      const post=req.method==='POST';
      check(post||req.method==='GET','Methode nicht erlaubt.',405);
      const url=new URL(req.url,storageOrigin);
      check(url.origin===storageOrigin,'Ungültiger Pfad.',400);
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
  const server=createStorageServer({secret:process.env.BISQWITT_STORAGE_SSO_SECRET,storage});
  server.listen(Number(process.env.PORT||8080),'::',()=>console.log('Bisqwitt Storage ready'));
}
