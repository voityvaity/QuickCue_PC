'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const {randomBytes,randomUUID,createHash}=require('node:crypto');
const {atomicWrite}=require('./interview-archive');
const SCOPE='https://www.googleapis.com/auth/drive.file';
const FOLDER='application/vnd.google-apps.folder';
const NAMES={interviews:'Интервью',bugs:'Баги',logs:'Логи'};
const ID=/^[a-zA-Z0-9_-]{1,250}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest=value=>createHash('sha256').update(value).digest('hex');
const drive='https://www.googleapis.com/drive/v3/';
const upload='https://www.googleapis.com/upload/drive/v3/';
const tokenEndpoint='https://oauth2.googleapis.com/token';
const safeError=message=>Object.assign(new Error(message),{safe:true});
function parseClient(raw){
  let j;try{j=JSON.parse(raw);}catch{throw safeError('Выберите JSON OAuth-клиента Desktop из Google Cloud.');}
  const c=j?.installed;
  if(!c||typeof c.client_id!=='string'||!/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(c.client_id))
    throw safeError('Нужен OAuth-клиент типа Desktop app.');
  return {clientId:c.client_id,clientSecret:typeof c.client_secret==='string'?c.client_secret:''};
}
function authorizationURL(client,redirect,state,verifier){
  const u=new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search=new URLSearchParams({client_id:client.clientId,redirect_uri:redirect,response_type:'code',
    scope:SCOPE,access_type:'offline',prompt:'consent',state,
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',
    trigger_onepick:'true',allow_multiple:'true',allow_folder_selection:'true',mimetypes:FOLDER}).toString();
  return u.toString();
}
async function browserAuthorization(client,openExternal){
  const state=randomBytes(32).toString('base64url'),verifier=randomBytes(32).toString('base64url');
  let resolveResult,rejectResult,timer,redirect;
  const result=new Promise((resolve,reject)=>{resolveResult=resolve;rejectResult=reject;});
  // Attach before opening the browser to avoid an unhandled early rejection.
  result.catch(()=>{});
  const server=http.createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','text/plain; charset=utf-8');
    res.setHeader('Content-Security-Policy',"default-src 'none'");
    let u;try{u=new URL(req.url,'http://127.0.0.1');}catch{res.writeHead(400);res.end();return;}
    if(req.method!=='GET'||u.pathname!=='/oauth2callback'||u.searchParams.get('state')!==state){
      res.writeHead(400);res.end('Invalid request');return;
    }
    const code=u.searchParams.get('code'),picked=(u.searchParams.get('picked_file_ids')||'').split(',').filter(Boolean);
    res.end('Вернитесь в QuickCue.');
    if(u.searchParams.has('error')||!code){rejectResult(safeError('Авторизация отменена.'));return;}
    if(picked.length!==3||new Set(picked).size!==3||picked.some(id=>!ID.test(id))){
      rejectResult(safeError('Выберите ровно три папки Desktop: Интервью, Баги и Логи.'));return;
    }
    resolveResult({code,picked,redirect,verifier});
  });
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    redirect='http://127.0.0.1:'+server.address().port+'/oauth2callback';
    timer=setTimeout(()=>rejectResult(safeError('Время входа истекло. Повторите подключение.')),180000);
    await openExternal(authorizationURL(client,redirect,state,verifier));
    return await result;
  }finally{clearTimeout(timer);server.closeAllConnections?.();server.close();}
}
async function request(url,options={},signal,fetcher=fetch){
  const deadline=AbortSignal.timeout(20000);
  const response=await fetcher(url,{...options,redirect:'error',signal:signal?AbortSignal.any([signal,deadline]):deadline});
  if(!response.ok){
    const e=safeError('Google Drive: HTTP '+response.status);e.status=response.status;throw e;
  }
  return response.status===204?{}:response.json();
}
async function token(client,fields,signal,fetcher){
  const data=await request(tokenEndpoint,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:client.clientId,...(client.clientSecret?{client_secret:client.clientSecret}:{}),...fields})},signal,fetcher);
  if(typeof data.access_token!=='string'||!Number.isFinite(Number(data.expires_in))||
    (data.scope&&!data.scope.split(/\s+/).includes(SCOPE)))throw safeError('Google не предоставил доступ к папкам.');
  return data;
}
function validateFolders(metadata){
  const result={};let parent=null;
  for(const item of metadata){
    const key=Object.keys(NAMES).find(k=>NAMES[k]===item.name);
    if(!key||result[key]||!ID.test(item.id)||item.mimeType!==FOLDER||item.trashed||
      !item.capabilities?.canAddChildren||item.parents?.length!==1)
      throw safeError('Выберите доступные для записи папки Интервью, Баги и Логи.');
    if(parent&&parent!==item.parents[0])throw safeError('Все три папки должны находиться внутри одного раздела Desktop.');
    parent=item.parents[0];result[key]=item.id;
  }
  if(Object.keys(result).length!==3)throw safeError('Не выбраны все три папки.');
  return result;
}
function multipart(meta,payload){
  const boundary='quickcue_'+randomBytes(18).toString('hex');
  return {headers:{'Content-Type':'multipart/related; boundary='+boundary},body:
    '--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta)+
    '\r\n--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+payload+'\r\n--'+boundary+'--\r\n'};
}
function createDriveSync({userData,secureStorage,archive,openExternal,version,fetcher=fetch}){
  const filename=path.join(userData,'quickcue-drive-state.bin');
  let state={connection:null,items:{}},cache=null,ready=null,writeChain=Promise.resolve(),running=false,connecting=false,controller=null;
  let error='',retryAt=0,failures=0,timer=null;
  function load(){
    if(!ready)ready=(async()=>{
      if(!secureStorage.isEncryptionAvailable())throw safeError('Защищённое хранилище Windows недоступно.');
      try{
        const data=JSON.parse(secureStorage.decryptString(await fs.readFile(filename)));
        if(!data||typeof data.items!=='object'||!Object.hasOwn(data,'connection'))throw Error('state');
        state=data;
      }catch(e){if(e.code!=='ENOENT')throw safeError('Не удалось прочитать защищённые настройки Google Drive.');}
    })();
    return ready;
  }
  function persist(){
    const snapshot=JSON.stringify(state);
    const work=writeChain.then(()=>atomicWrite(filename,secureStorage.encryptString(snapshot)));
    writeChain=work.catch(()=>{});return work;
  }
  function setError(e){error=e?.safe?e.message:'Синхронизация не завершена. Локальные данные сохранены.';}
  function itemsFor(c){return Object.values(state.items).filter(i=>i.binding===c.binding);}
  async function status(){
    try{await load();}catch(e){setError(e);}
    const c=state.connection;
    return {connected:!!c,account:c?.email||'',pending:c?itemsFor(c).filter(i=>i.pending).length:0,busy:connecting||running,error};
  }
  async function connect(raw){
    await load();
    if(connecting||state.connection)throw safeError('Сначала отключите прежнее подключение.');
    connecting=true;error='';
    try{
      const client=parseClient(raw);
      const auth=await browserAuthorization(client,openExternal);
      const tokens=await token(client,{grant_type:'authorization_code',code:auth.code,redirect_uri:auth.redirect,code_verifier:auth.verifier},null,fetcher);
      if(typeof tokens.refresh_token!=='string')throw safeError('Google не выдал разрешение для автоматической отправки.');
      const headers={Authorization:'Bearer '+tokens.access_token};
      const meta=await Promise.all(auth.picked.map(id=>request(drive+'files/'+encodeURIComponent(id)+'?fields=id,name,mimeType,parents,trashed,capabilities(canAddChildren)',{headers},null,fetcher)));
      const folders=validateFolders(meta);
      const info=await request(drive+'about?fields=user(emailAddress,permissionId)',{headers},null,fetcher);
      if(!info.user?.permissionId||!info.user?.emailAddress)throw safeError('Не удалось определить подключённый Google-аккаунт.');
      const c={client,refresh:tokens.refresh_token,folders,email:info.user.emailAddress,
        binding:digest(JSON.stringify([client.clientId,info.user.permissionId,folders.interviews,folders.bugs,folders.logs])),
        since:new Date().toISOString()};
      state.connection=c;
      try{await persist();}catch(e){state.connection=null;throw e;}
      cache={value:tokens.access_token,expires:Date.now()+Number(tokens.expires_in)*1000};
      failures=0;retryAt=0;
    }catch(e){setError(e);throw safeError(error);}
    finally{connecting=false;}
    void flush();
    return status();
  }
  async function disconnect(){
    await load();
    if(connecting)throw safeError('Сначала завершите вход в Google.');
    const c=state.connection;
    state.connection=null;cache=null;controller?.abort();
    // In-flight requests may have reached Google; the persisted remote ID is retained.
    try{await persist();}catch(e){state.connection=c;setError(e);throw safeError(error);}
    error='';retryAt=0;failures=0;
    if(c){
      // Revocation is best effort; local access has already been removed.
      try{await request('https://oauth2.googleapis.com/revoke',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:c.refresh})},null,fetcher);}
      catch{/* Google may return an empty success body; never leak token or response. */}
    }
    return status();
  }
  function mark(c,id,category,payload=null){
    const key=c.binding+':'+id;
    const old=state.items[key];
    state.items[key]={...old,key,id,binding:c.binding,category,payload,version:(old?.version||0)+1,pending:true};
    return state.items[key];
  }
  async function note(id){
    await load();const c=state.connection;
    if(!c||!UUID.test(id))return;
    mark(c,id,'interviews');await persist();void flush();
  }
  async function diagnostic(category,kind,httpStatus){
    await load();const c=state.connection;
    if(!c||!['logs','bugs'].includes(category)||!['openai_http_error','interview_save_failed','report_export_failed'].includes(kind))return;
    const id=randomUUID();
    mark(c,id,category,{schemaVersion:1,platform:'desktop',id,kind,at:new Date().toISOString(),appVersion:version,
      ...(Number.isInteger(httpStatus)&&httpStatus>=400&&httpStatus<=599?{httpStatus}:{})});
    await persist();void flush();
  }
  async function refresh(c,signal){
    if(cache&&cache.expires>Date.now()+60000)return cache.value;
    const data=await token(c.client,{grant_type:'refresh_token',refresh_token:c.refresh},signal,fetcher);
    if(state.connection!==c)throw safeError('Подключение отключено.');
    cache={value:data.access_token,expires:Date.now()+Number(data.expires_in)*1000};
    return cache.value;
  }
  async function deliver(c,item,signal){
    const snapshot=item.category==='interviews'?await archive.cloudSnapshot(item.id):item.payload;
    if(!snapshot)throw safeError('Локальный отчёт пока недоступен.');
    const body=JSON.stringify(snapshot,null,2),hash=digest(body);
    if(Buffer.byteLength(body)>8*1024*1024)throw safeError('Отчёт слишком велик для автоматической отправки.');
    const ensure=()=>{if(state.connection!==c||signal.aborted)throw safeError('Подключение отключено.');};
    ensure();
    const update=async changes=>{
      ensure();const latest=state.items[item.key];
      if(!latest)throw safeError('Запись очереди недоступна.');
      Object.assign(latest,changes);await persist();ensure();
    };
    if(item.syncedHash!==hash){
      const access=await refresh(c,signal);ensure();
      const headers={Authorization:'Bearer '+access};
      const api=(url,options={})=>request(url,{...options,headers:{...headers,...options.headers}},signal,fetcher);
      let remoteId=item.remoteId;
      if(!remoteId){
        const generated=await api(drive+'files/generateIds?count=1&space=drive');
        remoteId=generated.ids?.[0];
        if(!ID.test(remoteId||''))throw safeError('Google не вернул идентификатор файла.');
        await update({remoteId});
      }
      const folder=c.folders[item.category],name='QuickCue-Desktop-'+item.category+'-'+item.id+'.json';
      const properties={quickcueID:item.id,quickcueHash:hash};
      const create=multipart({id:remoteId,name,parents:[folder],mimeType:'application/json',appProperties:properties},body);
      try{
        await api(upload+'files?uploadType=multipart&fields=id',{method:'POST',...create});
      }catch(e){
        if(e.status!==409)throw e;
        const remote=await api(drive+'files/'+encodeURIComponent(remoteId)+'?fields=id,parents,trashed,appProperties');
        if(remote.trashed||remote.parents?.length!==1||remote.parents[0]!==folder||remote.appProperties?.quickcueID!==item.id)
          throw safeError('Облачный файл был перемещён или не соответствует интервью.');
        if(remote.appProperties.quickcueHash!==hash){
          const patch=multipart({appProperties:properties},body);
          await api(upload+'files/'+encodeURIComponent(remoteId)+'?uploadType=multipart&fields=id',{method:'PATCH',...patch});
        }
      }
      await update({syncedHash:hash});
    }
    ensure();
    const latest=state.items[item.key];
    // A final grade may have arrived while the unfinished transcript was uploading.
    if(latest?.version===item.version){
      if(item.category==='interviews'){latest.pending=false;latest.evaluated=!!snapshot.evaluation;}
      else delete state.items[item.key];
      await persist();
    }
  }
  async function retry(){retryAt=0;await flush();return status();}
  async function recover(c){
    // Local records are authoritative. Reconcile missed notifications after an app restart.
    let dirty=false;
    for(const entry of await archive.list()){
      if(!entry.endedAt||entry.endedAt<c.since)continue;
      const key=c.binding+':'+entry.id,old=state.items[key];
      if(!old||(!old.pending&&old.evaluated!==entry.hasEvaluation)){mark(c,entry.id,'interviews');dirty=true;}
    }
    if(dirty)await persist();
  }
  async function flush(){
    if(running||connecting||Date.now()<retryAt)return;
    running=true;
    try{
      await load();const c=state.connection;if(!c)return;
      controller=new AbortController();
      await recover(c);if(state.connection!==c)return;
      let firstError=null;
      for(const row of itemsFor(c).filter(i=>i.pending).slice(0,10)){
        if(state.connection!==c)return;
        try{await deliver(c,{...row},controller.signal);}
        catch(e){
          firstError=firstError||e;
          // Network and credential errors apply to the entire connection.
          if(e.status===401||e.status===403||e.status===429||e.status>=500||!e.safe)break;
        }
      }
      if(firstError)throw firstError;
      error='';failures=0;retryAt=0;
    }catch(e){
      if(state.connection){setError(e);failures++;retryAt=Date.now()+Math.min(900000,30000*2**Math.min(failures,5));}
    }finally{controller=null;running=false;}
  }
  function start(){if(timer)return;timer=setInterval(()=>void flush(),30000);timer.unref?.();void flush();}
  return {start,status,connect,disconnect,note,diagnostic,flush,retry};
}
module.exports={createDriveSync,parseClient,authorizationURL,validateFolders,multipart};
