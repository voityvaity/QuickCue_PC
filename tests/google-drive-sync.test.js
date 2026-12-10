'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {parseClient,authorizationURL,validateFolders,multipart}=require('../src/google-drive-sync');
const sample={installed:{client_id:'123-abc.apps.googleusercontent.com',client_secret:'example'}};
test('OAuth uses system browser endpoint, PKCE, per-file scope and folder picker',()=>{
  const client=parseClient(JSON.stringify(sample));
  const u=new URL(authorizationURL(client,'http://127.0.0.1:1234/oauth2callback','state','verifier'));
  assert.equal(u.origin,'https://accounts.google.com');
  assert.equal(u.searchParams.get('scope'),'https://www.googleapis.com/auth/drive.file');
  assert.equal(u.searchParams.get('code_challenge_method'),'S256');
  assert.equal(u.searchParams.get('trigger_onepick'),'true');
  assert.equal(u.searchParams.get('allow_folder_selection'),'true');
  assert.equal(u.searchParams.has('client_secret'),false);
  assert.throws(()=>parseClient(JSON.stringify({web:sample.installed})));
});
test('folder authorization rejects mixed parents, duplicates and readonly folders',()=>{
  const make=(name,id)=>({name,id,mimeType:'application/vnd.google-apps.folder',parents:['parent'],capabilities:{canAddChildren:true}});
  const a=[make('Интервью','a'),make('Баги','b'),make('Логи','c')];
  assert.deepEqual(validateFolders(a),{interviews:'a',bugs:'b',logs:'c'});
  assert.throws(()=>validateFolders([a[0],a[1],{...a[2],parents:['other']}]));
  assert.throws(()=>validateFolders([a[0],a[0],a[2]]));
  assert.throws(()=>validateFolders([a[0],a[1],{...a[2],capabilities:{canAddChildren:false}}]));
});
test('multipart includes metadata and payload without credentials',()=>{
  const p=multipart({name:'report.json'},'{"data":"example"}');
  assert.match(p.headers['Content-Type'],/multipart\/related; boundary=/);
  assert.ok(p.body.includes('report.json')&&p.body.includes('{"data":"example"}'));
});

test('a completed interview is uploaded once and its later grade updates the same remote file',async()=>{
  const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
  const {createDriveSync}=require('../src/google-drive-sync');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'quickcue-drive-test-'));
  const id='00000000-0000-4000-8000-000000000001';
  const client={clientId:'test.apps.googleusercontent.com',clientSecret:'synthetic'};
  const c={client,refresh:'synthetic-test-refresh',folders:{interviews:'folder1',bugs:'folder2',logs:'folder3'},email:'test@example.invalid',binding:'testbinding',since:'2026-01-01T00:00:00.000Z'};
  const storage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  await fs.writeFile(path.join(dir,'quickcue-drive-state.bin'),JSON.stringify({connection:c,items:{}}));
  let evaluation=null,created=null,creates=0,patches=0,generated=0;
  const snapshot=()=>({id,transcript:[{role:'candidate',text:'synthetic answer'}],evaluation});
  const archive={list:async()=>[{id,endedAt:'2026-12-10T00:00:00.000Z',hasEvaluation:!!evaluation}],cloudSnapshot:async()=>snapshot()};
  const response=(status,data)=>({ok:status>=200&&status<300,status,json:async()=>data});
  const meta=body=>JSON.parse(body.split('\r\n\r\n')[1].split('\r\n--')[0]);
  const fetcher=async(url,options)=>{
    assert.equal(options.redirect,'error');
    if(url.endsWith('/token'))return response(200,{access_token:'synthetic-access',expires_in:3600});
    if(url.includes('generateIds')){generated++;return response(200,{ids:['remote1']});}
    if(options.method==='POST'&&url.includes('/upload/drive/')){
      creates++;if(created)return response(409,{});
      const m=meta(options.body);
      created={id:'remote1',parents:m.parents,appProperties:m.appProperties};
      return response(200,{id:'remote1'});
    }
    if(options.method==='PATCH'){
      patches++;created.appProperties=meta(options.body).appProperties;
      return response(200,{id:'remote1'});
    }
    if(url.includes('/files/remote1?'))return response(200,created);
    throw Error('Unexpected mocked URL');
  };
  try{
    const sync=createDriveSync({userData:dir,secureStorage:storage,archive,openExternal:()=>{},version:'test',fetcher});
    await sync.flush();
    assert.equal((await sync.status()).pending,0);
    assert.equal(generated,1);assert.equal(creates,1);
    await sync.flush();
    assert.equal(creates,1);
    evaluation={score:8};
    await sync.flush();
    assert.equal(generated,1);assert.equal(patches,1);
    const persisted=JSON.parse(await fs.readFile(path.join(dir,'quickcue-drive-state.bin'),'utf8'));
    assert.equal(Object.values(persisted.items)[0].remoteId,'remote1');
    assert.equal(Object.values(persisted.items)[0].pending,false);
    const restarted=createDriveSync({userData:dir,secureStorage:storage,archive,openExternal:()=>{},version:'test',fetcher});
    await restarted.flush();
    assert.equal(patches,1);
    assert.equal(creates,2);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});
