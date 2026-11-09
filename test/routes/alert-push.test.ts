// P1-MDR-03 (IG-41): S04 advisory publish goes through the Notifier only when the advisory_push switch is on.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,it} from 'node:test';
import type {FastifyInstance} from 'fastify';
import {C,type AlertRow,type NotificationRow} from '../../src/data/collections.ts';
import {ManualClock} from '../../src/ports/clock.ts';
import {MockChannel} from '../../src/adapters/notify/mock.ts';
import type {OutboundMessage,SendResult} from '../../src/ports/notify.ts';
import {ADVISORY_PUSH_SETTING,advisoryPushEnabled,advisoryRoute,dangerAdvisoryRoute,noticePublished,setAdvisoryPush} from '../../src/modules/alerts/push.ts';
import {bearer,buildDemoApp,NICANOR,PERLITA,signIn} from '../helpers.ts';
import {alertFixture} from '../alert-fixtures.ts';

/** Fails the first send to each listed token once (a provider hiccup), then behaves like MockChannel. */
class FlakyChannel extends MockChannel{
  readonly flaky=new Set<string>();
  override async send(msg:OutboundMessage):Promise<SendResult>{if(this.flaky.delete(msg.to))throw new Error('synthetic provider hiccup');return super.send(msg);}
}

/** The row S04 publish wrote before P1-MDR-03 (service.ts:98 at 86006ba), field for field. */
function preChangeRow(a:Pick<AlertRow,'id'|'content_revision'>&{content:{level:'info'|'warning'|'danger'}},userId:string){
  const key=`alert:${a.id}:${a.content_revision}`;
  return{user_id:userId,category:'advisories',kind:'alert.published',level:a.content.level==='danger'?'urgent':a.content.level,title:'Advisory update available',body:'Open to check the current authorized advisory. This notice does not prove delivery or completed outreach.',deep_link:`milagros://advisories/${a.id}`,data:{advisory_id:a.id,content_revision:String(a.content_revision),contract:'S04-1'},event_id:null,dedupe_key:key,read_at:null};
}
const BASE=['id','version','created_at','updated_at'];
function stripped(row:NotificationRow){const out:Record<string,unknown>={};for(const [k,v] of Object.entries(row))if(!BASE.includes(k))out[k]=v;return out;}

describe('P1-MDR-03 S04 advisory push through the Notifier',()=>{
  let app:FastifyInstance;let sa:Record<string,string>;let clock:ManualClock;let channel:FlakyChannel;let notifyCalls:number;
  // 2026-10-15T00:00Z is 08:00 in Manila.
  beforeEach(async()=>{clock=new ManualClock('2026-10-15T00:00:00.000Z');channel=new FlakyChannel();app=await buildDemoApp({},{clock,channel});sa=bearer(await signIn(app,'sa@milagros-admin.test'));
    notifyCalls=0;const original=app.deps.notifier.notify.bind(app.deps.notifier);app.deps.notifier.notify=async(tx,input)=>{notifyCalls++;return original(tx,input);};});
  afterEach(()=>app.close());

  const notices=async(id:string)=>(await app.deps.store.repo(C.notifications).all({kind:'alert.published'})).filter(n=>n.data['advisory_id']===id);
  const pushJobs=async()=>(await app.deps.store.repo(C.jobs).all({})).filter(j=>j.name==='notify.push');
  const logFor=async(ids:string[])=>(await app.deps.store.repo(C.deliveryLog).all({})).filter(d=>d.notification_id!==null&&ids.includes(d.notification_id));
  async function resident(email:string,setup:{token?:string;prefs?:unknown}={}){
    const h=bearer(await signIn(app,email));const account=(await app.deps.store.repo(C.residentAccounts).findOne({email}))!;
    if(setup.token){const r=await app.inject({method:'POST',url:'/api/v1/devices',headers:h,payload:{push_token:setup.token,platform:'web'}});assert.equal(r.statusCode,201,r.body);}
    if(setup.prefs){const r=await app.inject({method:'PUT',url:'/api/v1/citizen/notification-preferences',headers:h,payload:setup.prefs as object});assert.equal(r.statusCode,200,r.body);}
    return{h,userId:account.user_id};
  }
  async function publish(f:Awaited<ReturnType<typeof alertFixture>>,uuid=randomUUID()){
    const body={client_uuid:uuid,expected_version:f.bundle.advisory.version,reason:'Synthetic explicitly published exercise'};
    const r=await app.inject({method:'POST',url:'/api/v1'+f.path+'/publish',headers:sa,payload:body});assert.equal(r.statusCode,200,r.body);return{bundle:r.json(),body};
  }

  it('is off by default: publish writes the pre-change inbox row and nothing reaches the Notifier or a device',async()=>{
    assert.equal(await app.deps.store.run(tx=>advisoryPushEnabled(tx)),false);assert.equal(await app.deps.store.repo(C.systemSettings).findOne({key:ADVISORY_PUSH_SETTING}),null);
    const perlita=await resident(PERLITA,{token:'synthetic-off-'+randomUUID()});
    const f=await alertFixture(app,sa,'Approved',true);const jobsBefore=(await pushJobs()).length;const {bundle}=await publish(f);assert.equal(bundle.advisory.state,'Published');
    const rows=await notices(bundle.advisory.id);assert.ok(rows.length>=1);const mine=rows.find(n=>n.user_id===perlita.userId)!;
    assert.deepEqual(stripped(mine),preChangeRow(bundle.advisory,perlita.userId));
    for(const n of rows)assert.deepEqual(stripped(n),preChangeRow(bundle.advisory,n.user_id));
    assert.equal(notifyCalls,0);assert.equal((await pushJobs()).length,jobsBefore);await app.deps.jobs.runDue();assert.equal(channel.sent.length,0);assert.equal((await logFor(rows.map(n=>n.id))).length,0);
    // The app still opens it (IG-12 contract) and the feed still lists it.
    const opened=await app.inject({method:'GET',url:'/api/v1/citizen/alert-notifications/'+mine.id,headers:perlita.h});assert.equal(opened.statusCode,200,opened.body);assert.equal(opened.json().state,'current');
  });

  it('pushes once per eligible resident device when on, and applies the advisories channel, mutes and quiet hours',async()=>{
    await app.deps.store.run(tx=>setAdvisoryPush(tx,true));
    const perlitaToken='synthetic-perlita-'+randomUUID(),nicanorToken='synthetic-nicanor-'+randomUUID(),lizaToken='synthetic-liza-'+randomUUID();
    const perlita=await resident(PERLITA,{token:perlitaToken});
    const nicanor=await resident(NICANOR,{token:nicanorToken,prefs:{channels:{general_advisories:false}}});
    const liza=await resident('liza.manalo@example.com',{token:lizaToken,prefs:{quiet_hours:{enabled:true,start:'07:00',end:'09:00'}}});
    const f=await alertFixture(app,sa,'Approved',true);const {bundle}=await publish(f);const rows=await notices(bundle.advisory.id);
    // The inbox row is unchanged by the switch, for every eligible resident, muted or not.
    for(const n of rows)assert.deepEqual(stripped(n),preChangeRow(bundle.advisory,n.user_id));
    assert.equal(notifyCalls,rows.length);assert.equal((await pushJobs()).length,rows.length);
    await app.deps.jobs.runDue();
    const sentTo=channel.sent.map(m=>m.to).sort();assert.deepEqual(sentTo,[lizaToken,perlitaToken].sort());
    const log=await logFor(rows.map(n=>n.id));const byUser=(u:string)=>log.filter(d=>d.user_id===u).map(d=>d.status);
    assert.deepEqual(byUser(perlita.userId),['sent']);assert.deepEqual(byUser(nicanor.userId),['muted']);assert.deepEqual(byUser(liza.userId),['sent']);
    for(const n of rows)if(![perlita.userId,nicanor.userId,liza.userId].includes(n.user_id))assert.deepEqual(byUser(n.user_id),['no_device']);
    const loud=channel.sent.find(m=>m.to===perlitaToken)!,quiet=channel.sent.find(m=>m.to===lizaToken)!;assert.ok(loud.transport==='push'&&quiet.transport==='push');
    // General advisories channel (warning level), not the emergency one; quiet hours deliver silently.
    assert.equal(loud.message.android.notification.channel_id,'advisories');assert.equal(loud.message.data['contract'],'S04-1');assert.equal(loud.message.data['kind'],'alert.published');assert.equal(loud.message.apns.payload.aps.sound,'default');assert.equal(loud.message.apns.payload.aps['interruption-level'],undefined);
    assert.equal(quiet.message.data['quiet'],'true');assert.equal(quiet.message.apns.payload.aps.sound,undefined);assert.equal(quiet.message.android.notification.default_sound,false);
    // The tap target is the same S04 notice the app already opens.
    const mine=rows.find(n=>n.user_id===perlita.userId)!;assert.equal(loud.message.data['notification_id'],mine.id);const opened=await app.inject({method:'GET',url:'/api/v1/citizen/alert-notifications/'+mine.id,headers:perlita.h});assert.equal(opened.statusCode,200,opened.body);
  });

  it('keeps danger advisories inbox-only while the Q-06 override is undecided, and honours a paused advisory template',async()=>{
    await app.deps.store.run(tx=>setAdvisoryPush(tx,true));assert.equal(dangerAdvisoryRoute(),'inbox_only');
    const perlita=await resident(PERLITA,{token:'synthetic-danger-'+randomUUID(),prefs:{channels:{general_advisories:false},quiet_hours:{enabled:true,start:'07:00',end:'09:00'}}});
    const danger=await alertFixture(app,sa,'Approved',true,{level:'danger'});const d=(await publish(danger)).bundle;const dangerRows=await notices(d.advisory.id);
    const mine=dangerRows.find(n=>n.user_id===perlita.userId)!;assert.deepEqual(stripped(mine),preChangeRow(d.advisory,perlita.userId));assert.equal(mine.level,'urgent');
    assert.equal(notifyCalls,0);await app.deps.jobs.runDue();assert.equal(channel.sent.length,0);
    const paused=await app.inject({method:'PATCH',url:'/api/v1/staff/notification-templates/advisory.published',headers:sa,payload:{status:'Paused'}});assert.equal(paused.statusCode,200,paused.body);
    const info=await alertFixture(app,sa,'Approved',true,{level:'info'});const i=(await publish(info)).bundle;
    assert.ok((await notices(i.advisory.id)).length>=1);assert.equal(notifyCalls,0);await app.deps.jobs.runDue();assert.equal(channel.sent.length,0);
    const sample={id:'x',content_revision:1,content:{level:'danger'}} as unknown as AlertRow;
    assert.deepEqual(advisoryRoute(sample,false,false),{route:'inbox_only',reason:'push_switch_off'});assert.deepEqual(advisoryRoute(sample,true,false),{route:'inbox_only',reason:'danger_pending_q06'});
    assert.deepEqual(advisoryRoute({...sample,content:{level:'warning'}} as unknown as AlertRow,true,true),{route:'inbox_only',reason:'template_paused'});assert.deepEqual(advisoryRoute({...sample,content:{level:'warning'}} as unknown as AlertRow,true,false),{route:'notifier',reason:'push'});
  });

  it('never pushes twice: replayed publish, retried push job, re-run notice and withdrawal',async()=>{
    await app.deps.store.run(tx=>setAdvisoryPush(tx,true));
    const first='synthetic-a-'+randomUUID(),second='synthetic-b-'+randomUUID();const perlita=await resident(PERLITA,{token:first});
    const r=await app.inject({method:'POST',url:'/api/v1/devices',headers:perlita.h,payload:{push_token:second,platform:'web'}});assert.equal(r.statusCode,201,r.body);
    channel.flaky.add(second);
    const f=await alertFixture(app,sa,'Approved',true);const {bundle,body}=await publish(f);const rows=await notices(bundle.advisory.id);const jobs=(await pushJobs()).length;
    // Replaying the same publish command returns the stored result and notifies nobody again.
    const replay=await app.inject({method:'POST',url:'/api/v1'+f.path+'/publish',headers:sa,payload:body});assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().advisory.version,bundle.advisory.version);
    assert.equal((await notices(bundle.advisory.id)).length,rows.length);assert.equal((await pushJobs()).length,jobs);
    // A provider failure on one device retries that device only.
    await app.deps.jobs.runDue();assert.deepEqual(channel.sent.map(m=>m.to),[first]);
    clock.advance(60_000);await app.deps.jobs.runDue();assert.deepEqual(channel.sent.map(m=>m.to).sort(),[first,second].sort());
    clock.advance(60_000);await app.deps.jobs.runDue();assert.equal(channel.sent.length,2);
    // Running the publish notice again (a retried step) finds the rows and queues nothing.
    const stored=await app.deps.store.repo(C.alertAdvisories).require(bundle.advisory.id);const eligible=rows.map(n=>({user_id:n.user_id}));
    await app.deps.store.run(tx=>noticePublished(tx,app.deps.notifier,stored,eligible,false));assert.equal((await notices(bundle.advisory.id)).length,rows.length);assert.equal((await pushJobs()).length,jobs);
    await app.deps.jobs.runDue();assert.equal(channel.sent.length,2);
    // A second publish of the same revision is refused; withdrawal notifies nobody.
    const again=await app.inject({method:'POST',url:'/api/v1'+f.path+'/publish',headers:sa,payload:{client_uuid:randomUUID(),expected_version:bundle.advisory.version,reason:'Synthetic second publish'}});assert.equal(again.statusCode,409,again.body);
    const notesBefore=(await app.deps.store.repo(C.notifications).all({user_id:perlita.userId})).length;
    const w=await app.inject({method:'POST',url:'/api/v1'+f.path+'/withdraw',headers:sa,payload:{client_uuid:randomUUID(),expected_version:bundle.advisory.version,reason:'Synthetic withdrawal'}});assert.equal(w.statusCode,200,w.body);assert.equal(w.json().advisory.state,'Withdrawn');
    clock.advance(60_000);await app.deps.jobs.runDue();assert.equal(channel.sent.length,2);assert.equal((await app.deps.store.repo(C.notifications).all({user_id:perlita.userId})).length,notesBefore);assert.equal((await pushJobs()).length,jobs);
    const log=(await logFor(rows.map(n=>n.id))).filter(d=>d.user_id===perlita.userId);assert.deepEqual(log.filter(d=>d.status==='sent').map(d=>d.to).sort(),[first,second].sort());assert.equal(log.filter(d=>d.status==='failed').length,1);
  });

  it('switches through the system setting and treats a missing or malformed row as off',async()=>{
    const read=()=>app.deps.store.run(tx=>advisoryPushEnabled(tx));assert.equal(await read(),false);
    await app.deps.store.run(tx=>setAdvisoryPush(tx,true));assert.equal(await read(),true);await app.deps.store.run(tx=>setAdvisoryPush(tx,false));assert.equal(await read(),false);
    const row=(await app.deps.store.repo(C.systemSettings).findOne({key:ADVISORY_PUSH_SETTING}))!;assert.deepEqual(row.value,{enabled:false});
    await app.deps.store.repo(C.systemSettings).update(row.id,{value:{enabled:'true'}});assert.equal(await read(),false);
  });
});
