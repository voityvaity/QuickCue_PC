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
