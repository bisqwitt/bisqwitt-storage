const $=id=>document.getElementById(id);
const formatBytes=value=>{
  if(!Number.isFinite(value)||value<0)return '—';
  if(value===0)return '0 B';
  const i=Math.min(4,Math.floor(Math.log(value)/Math.log(1024))),units=['B','KB','MB','GB','TB'];
  return new Intl.NumberFormat('de-CH',{maximumFractionDigits:i?1:0}).format(value/1024**i)+' '+units[i];
};
const formatDate=value=>value?new Intl.DateTimeFormat('de-CH',{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(value)):'—';
const money=value=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:2}).format(value);
let folder='',entries=[],maxFileBytes=0,loaded=false,listVersion=0,usageVersion=0,activeUpload=null,pendingDelete=null,previewVersion=0;
let truncated=false;
const message=(text='',error=false)=>{$('storageMessage').hidden=!text;$('storageMessage').textContent=text;$('storageMessage').dataset.error=String(error)};
async function api(route,body){
  const response=await fetch(route,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:JSON.stringify(body),credentials:'same-origin',cache:'no-store'});
  if(response.status===401){location.replace('/');throw Error('Die Anmeldung ist abgelaufen.')}
  let data;try{data=await response.json()}catch{throw Error('Speicherantwort konnte nicht gelesen werden.')}
  if(!response.ok)throw Error(data.error||'Anfrage fehlgeschlagen.');
  return data;
}
const listRoute=path=>'/storage/api/list?folder='+encodeURIComponent(path);
const downloadRoute=(path,id)=>'/storage/download?folder='+encodeURIComponent(path)+'&id='+encodeURIComponent(id);
function make(tag,className,text){const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=text;return node}
function action(text,title,handler){const node=make('button','file-action',text);node.type='button';node.title=title;node.setAttribute('aria-label',title);node.addEventListener('click',handler);return node}
function breadcrumbs(){
  const nav=$('breadcrumbs'),parts=folder?folder.split('/'):[];nav.replaceChildren();
  const paths=['',...parts.map((_,index)=>parts.slice(0,index+1).join('/'))];
  const names=['Meine Dateien',...parts];
  paths.forEach((path,index)=>{
    if(index)nav.append(make('span','breadcrumb-divider','/'));
    if(index===paths.length-1){const current=make('span','',names[index]);current.setAttribute('aria-current','page');nav.append(current)}
    else{const button=make('button','',names[index]);button.type='button';button.addEventListener('click',()=>void openFolder(path));nav.append(button)}
  });
}
function controls(){
  $('newFolder').disabled=!loaded;$('uploadButton').disabled=!loaded||!!activeUpload;$('searchFiles').disabled=!loaded;
}
function render(){
  const list=$('fileList'),query=$('searchFiles').value.trim().toLocaleLowerCase(),items=entries.filter(item=>item.name.toLocaleLowerCase().includes(query));
  list.replaceChildren();
  for(const item of items){
    const row=make('div','file-row'),nameCell=make('div','file-name'),actions=make('div','file-actions'),isFolder=item.kind==='folder';
    const suffix=item.name.includes('.')?item.name.split('.').pop().slice(0,4).toUpperCase():'FILE';
    const icon=make('span','entry-icon'+(isFolder?' folder-icon':''),isFolder?'▱':item.previewable?'IMG':suffix);icon.setAttribute('aria-hidden','true');
    nameCell.append(icon);
    if(isFolder||item.previewable){
      const name=make('button','entry-name-button entry-label',item.name);name.type='button';
      name.addEventListener('click',()=>isFolder?void openFolder(folder?`${folder}/${item.name}`:item.name):void preview(item));nameCell.append(name);
    }else nameCell.append(make('span','entry-label',item.name));
    row.append(nameCell,make('span','file-size',isFolder?'—':formatBytes(item.size)),make('span','file-date',isFolder?'—':formatDate(item.modified)));
    if(isFolder)actions.append(action('→','Ordner öffnen: '+item.name,()=>void openFolder(folder?`${folder}/${item.name}`:item.name)));
    else{
      if(item.previewable)actions.append(action('◉','Vorschau: '+item.name,()=>void preview(item)));
      const link=make('a','file-action','↓');link.href=downloadRoute(folder,item.id);link.title='Herunterladen: '+item.name;link.setAttribute('aria-label',link.title);actions.append(link);
    }
    const del=action('×','Löschen: '+item.name,()=>askDelete(item));del.classList.add('delete');actions.append(del);row.append(actions);list.append(row);
  }
  $('emptyState').hidden=items.length>0;
  if(!items.length){$('emptyTitle').textContent=query?'Keine passenden Dateien':'Dieser Ordner ist leer';$('emptyDescription').textContent=query?'Passe den Suchbegriff an.':'Dateien hierher ziehen oder über Hochladen auswählen.'}
  $('itemCount').textContent=`${items.length}${query?` von ${entries.length}`:''} ${items.length===1?'Eintrag':'Einträge'}${truncated?' (Auszug)':''}`;
  $('fileLimit').textContent=maxFileBytes?`Pro Datei bis ${formatBytes(maxFileBytes)}`:'';
}
async function openFolder(path,{keepMessage=false}={}){
  if(!keepMessage)message();
  const version=++listVersion;folder=path;loaded=false;entries=[];truncated=false;controls();breadcrumbs();
  $('searchFiles').value='';$('fileList').replaceChildren();$('emptyState').hidden=false;$('emptyTitle').textContent='Dateien werden geladen …';$('emptyDescription').textContent='';$('itemCount').textContent='';
  try{
    const result=await api(listRoute(path));if(version!==listVersion)return;
    entries=result.entries;maxFileBytes=result.maxFileBytes;truncated=result.truncated;loaded=true;controls();render();
    if(truncated)message('Dieser Ordner enthält sehr viele Einträge. Die Übersicht zeigt einen begrenzten Auszug.',true);
  }catch(error){if(version!==listVersion)return;loaded=false;controls();$('emptyTitle').textContent='Speicher nicht verfügbar';$('emptyDescription').textContent=error.message;message(error.message,true)}
}
async function refreshUsage(){
  const version=++usageVersion;
  try{
    const usage=await api('/storage/api/usage');if(version!==usageVersion)return;
    $('usageSize').textContent=(usage.truncated?'≥ ':'')+formatBytes(usage.totalBytes);
    const cost=usage.totalBytes/1e9*0.015;
    $('usageDetails').textContent=`${usage.fileCount.toLocaleString('de-CH')}${usage.truncated?'+':''} Dateien · ca. ${money(cost)}/Monat`;
  }catch{if(version===usageVersion){$('usageSize').textContent='—';$('usageDetails').textContent='Belegung nicht verfügbar'}}
}
async function refresh({keepMessage=true}={}){await Promise.all([openFolder(folder,{keepMessage}),refreshUsage()])}

$('searchFiles').addEventListener('input',render);
$('refreshFiles').addEventListener('click',()=>void refresh({keepMessage:false}));
$('newFolder').addEventListener('click',()=>{$('folderName').value='';$('folderError').hidden=true;$('folderDialog').showModal();$('folderName').focus()});
$('cancelFolder').addEventListener('click',()=>$('folderDialog').close());
$('folderForm').addEventListener('submit',async event=>{
  event.preventDefault();$('createFolder').disabled=true;$('folderError').hidden=true;
  const target=folder;
  try{await api('/storage/api/folder',{folder:target,name:$('folderName').value});$('folderDialog').close();message('Ordner erstellt.');await refresh()}
  catch(error){$('folderError').textContent=error.message;$('folderError').hidden=false}
  finally{$('createFolder').disabled=false}
});
function askDelete(item){
  pendingDelete={folder,item};$('deleteError').hidden=true;
  $('deleteTitle').textContent=item.kind==='folder'?'Ordner löschen?':'Datei löschen?';
  $('deleteDescription').textContent=`„${item.name}“ wird endgültig gelöscht.${item.kind==='folder'?' Der Ordner muss dazu leer sein.':''}`;
  $('deleteDialog').showModal();$('cancelDelete').focus();
}
$('cancelDelete').addEventListener('click',()=>$('deleteDialog').close());
$('deleteForm').addEventListener('submit',async event=>{
  event.preventDefault();if(!pendingDelete)return;
  const {folder:path,item}=pendingDelete;$('confirmDelete').disabled=true;$('deleteError').hidden=true;
  try{await api('/storage/api/delete',{folder:path,kind:item.kind,id:item.id,name:item.name});$('deleteDialog').close();message('Gelöscht.');await refresh()}
  catch(error){$('deleteError').textContent=error.message;$('deleteError').hidden=false}
  finally{$('confirmDelete').disabled=false}
});

async function preview(item){
  const path=folder,version=++previewVersion,img=$('previewImage'),notice=$('previewMessage');
  $('previewName').textContent=item.name;img.hidden=true;img.removeAttribute('src');notice.hidden=false;notice.textContent='Vorschau wird geladen …';
  $('previewDownload').href=downloadRoute(path,item.id);$('previewDialog').showModal();
  try{
    const {url}=await api('/storage/api/preview',{folder:path,id:item.id});if(version!==previewVersion||!$('previewDialog').open)return;
    img.onload=()=>{if(version===previewVersion){img.hidden=false;notice.hidden=true}};
    img.onerror=()=>{if(version===previewVersion)notice.textContent='Das Bild konnte nicht angezeigt werden.'};
    img.src=url;
  }catch(error){if(version===previewVersion)notice.textContent=error.message}
}
$('closePreview').addEventListener('click',()=>$('previewDialog').close());
$('previewDialog').addEventListener('close',()=>{previewVersion++;$('previewImage').removeAttribute('src')});

function transfer(file,prepared,batch){
  return new Promise((resolve,reject)=>{
    if(batch.cancelled)return reject(Error('Upload abgebrochen.'));
    const data=new FormData();for(const [key,value] of Object.entries(prepared.fields))data.append(key,value);data.append('file',file);
    const xhr=new XMLHttpRequest();batch.xhr=xhr;
    xhr.open('POST',prepared.url);xhr.withCredentials=false;
    xhr.upload.onprogress=event=>{if(event.lengthComputable){$('uploadProgress').value=Math.min(99,event.loaded/event.total*100);$('uploadDetail').textContent=`${formatBytes(Math.min(file.size,event.loaded))} / ${formatBytes(file.size)}`}};
    xhr.onload=()=>{batch.xhr=null;if(xhr.status>=200&&xhr.status<300){$('uploadProgress').value=100;resolve()}else reject(Error(`Bucket hat den Upload abgelehnt (HTTP ${xhr.status}).`))};
    xhr.onerror=()=>{batch.xhr=null;reject(Error('Upload-Verbindung fehlgeschlagen. Netzwerk oder Bucket-CORS prüfen.'))};
    xhr.onabort=()=>{batch.xhr=null;reject(Error('Upload abgebrochen.'))};
    xhr.send(data);
  });
}
async function uploadFiles(files){
  if(!loaded||activeUpload||!files.length)return;
  const batch={cancelled:false,xhr:null,folder};activeUpload=batch;controls();$('uploadQueue').hidden=false;$('cancelUpload').disabled=false;
  const errors=[];let successes=0;
  for(let i=0;i<files.length&&!batch.cancelled;i++){
    const file=files[i];$('uploadTitle').textContent=`${i+1} / ${files.length} · ${file.name}`;$('uploadDetail').textContent='Upload wird vorbereitet …';$('uploadProgress').value=0;
    if(file.size>maxFileBytes){errors.push(`${file.name}: grösser als ${formatBytes(maxFileBytes)}`);continue}
    try{
      const prepared=await api('/storage/api/upload',{folder:batch.folder,name:file.name,size:file.size});
      if(batch.cancelled)break;
      $('uploadTitle').textContent=`${i+1} / ${files.length} · ${prepared.name}`;
      await transfer(file,prepared,batch);successes++;
    }catch(error){if(!batch.cancelled)errors.push(`${file.name}: ${error.message}`)}
  }
  activeUpload=null;$('uploadQueue').hidden=true;controls();$('fileInput').value='';
  const summary=`${successes} ${successes===1?'Datei':'Dateien'} hochgeladen.${batch.cancelled?' Upload abgebrochen.':''}`;
  message(summary+(errors.length?' '+errors.slice(0,4).join(' · ')+(errors.length>4?` · ${errors.length-4} weitere Fehler`: ''):''),errors.length>0);await refresh();
}
$('uploadButton').addEventListener('click',()=>$('fileInput').click());
$('fileInput').addEventListener('change',()=>void uploadFiles([...$('fileInput').files]));
$('cancelUpload').addEventListener('click',()=>{if(activeUpload){activeUpload.cancelled=true;activeUpload.xhr?.abort();$('cancelUpload').disabled=true}});
for(const event of ['dragenter','dragover'])$('dropArea').addEventListener(event,e=>{if(!e.dataTransfer.types.includes('Files'))return;e.preventDefault();if(loaded&&!activeUpload)$('dropArea').classList.add('dragover')});
$('dropArea').addEventListener('dragleave',e=>{if(!$('dropArea').contains(e.relatedTarget))$('dropArea').classList.remove('dragover')});
$('dropArea').addEventListener('drop',e=>{e.preventDefault();$('dropArea').classList.remove('dragover');void uploadFiles([...e.dataTransfer.files])});
window.addEventListener('dragover',event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault()});
window.addEventListener('drop',event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault()});
window.addEventListener('beforeunload',event=>{if(activeUpload){event.preventDefault();event.returnValue=''}});
$('storageLogout').addEventListener('click',async()=>{if(activeUpload){activeUpload.cancelled=true;activeUpload.xhr?.abort()}try{await api('/logout',{});location.replace('https://bisqwitt.dev/')}catch(error){message(error.message,true)}});
void Promise.all([openFolder(''),refreshUsage()]);
