/** SOURCE preparation: NEW private generated cohort only; normal handlers, no listener or media/report seed. */
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve,relative,isAbsolute,sep,join} from 'node:path';
import {buildApp} from '../src/app.ts';
import {parseConfig} from '../src/config/env.ts';
import {C} from '../src/data/collections.ts';

const checkout=resolve(import.meta.dirname,'..');assert.equal(resolve('.'),checkout,'Run from isolated preparation checkout');
const base=join(checkout,'data'),root=resolve(process.argv[2]??'');assert(process.argv[2],'Provide a NEW root under checkout/data');
const rel=relative(base,root);assert(rel&&!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));assert(!existsSync(root),'Never overwrite/reseed');
mkdirSync(root,{recursive:true,mode:0o700});
if(process.platform==='win32'){
  const sid=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{encoding:'utf8',windowsHide:true}).trim();
  assert(/^S-1-\d+(?:-\d+)+$/.test(sid));
  execFileSync('icacls.exe',[root,'/inheritance:r','/grant:r',`*${sid}:(OI)(CI)F`,'*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F'],{stdio:'pipe',windowsHide:true});
}
const app=await buildApp({config:parseConfig({NODE_ENV:'development',AUTH_PROVIDER:'mock',DATA_ADAPTER:'file',DATA_DIR:join(root,'collections'),STORAGE:'local',UPLOADS_DIR:join(root,'uploads'),SEED_DEMO_ON_BOOT:'true',SEED_DEMO_REQUESTS:'false',LOG_LEVEL:'silent'}),logger:false});
try{
  await app.ready();assert(!app.server.listening);assert(!app.deps.background.running);
  const login=async(identifier:string)=>{const r=await app.inject({method:'POST',url:'/api/v1/auth/sign-in',payload:{method:'password',identifier,password:'demo'}});assert.equal(r.statusCode,200,'Normal password sign-in required');return r.json();};
  const admin=await login('sa@milagros-admin.test'),headers={authorization:'Bearer '+admin.token};
  const citizen=await login('perlita.quiambao@example.com');
  const account=await app.deps.store.repo(C.residentAccounts).findOne({user_id:citizen.user.id});assert(account);
  const office=await app.deps.store.repo(C.offices).findOne({key:'mdrrmo'});assert(office);
  const send=async(url:string,payload:object)=>{const r=await app.inject({method:'PUT',url:'/api/v1'+url,headers,payload});assert.equal(r.statusCode,200,`${url}: ${r.statusCode}`);return r.json();};
  const detail=await app.inject({url:'/api/v1/staff/users/viewer',headers});assert.equal(detail.statusCode,200);
  await send('/staff/users/viewer/grants',{scope:[account.barangay],tabs:{sakuna:{subs:['command-and-response'],items:{'Command & response':['View']}}},expected_version:detail.json().version});
  await send('/staff/command-office-access/viewer',{expected_version:0,office_ids:[office.id],event_ids:null});
  const staff=await login('viewer@milagros-admin.test');
  const context=await app.inject({url:'/api/v1/staff/command-context',headers:{authorization:'Bearer '+staff.token}});assert.equal(context.statusCode,200);assert.deepEqual(context.json().offices.map((o:{id:string})=>o.id),[office.id]);
  assert.equal(await app.deps.store.repo(C.commandCases).count(),0);assert.equal(await app.deps.store.repo(C.files).count(),0);
  for(const session of [admin,citizen,staff]){
    const h={authorization:'Bearer '+session.token};
    const out=await app.inject({method:'POST',url:'/api/v1/auth/sign-out',headers:h,payload:{}});assert.equal(out.statusCode,200);
    const denied=await app.inject({url:'/api/v1/me',headers:h});assert.equal(denied.statusCode,401,'Preparation session must be revoked');
  }
  writeFileSync(join(root,'credentials.private.json'),JSON.stringify({synthetic:true,provider:'local mock identity through normal password handler',citizen:{identifier:'perlita.quiambao@example.com',password:'demo'},staff:{identifier:'viewer@milagros-admin.test',password:'demo'}},null,2)+'\n',{flag:'wx',mode:0o600});
  writeFileSync(join(root,'fixture.json'),JSON.stringify({generated:true,created_at:new Date().toISOString(),citizen_user_id:citizen.user.id,staff_user_id:staff.user.id,staff_person_id:'viewer',barangay_id:account.barangay_id,office_id:office.id,seeded_reports:0,seeded_uploads:0,preparation_sessions_revoked:3,listener_started:false,background_started:false,policy:'Single fresh M5b native report; no dispatch/resources/provider claims. Never reseed/replay consumed root.'},null,2)+'\n',{flag:'wx'});
}finally{await app.close();}
console.log('Fresh M5b fixture closed; private credentials and public metadata are under the supplied root. No listener started.');
