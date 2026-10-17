import {it} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {buildDemoApp} from '../helpers.ts';
import {reliefFixture} from '../relief-fixtures.ts';
async function cleanup(dir:string){if(dirname(resolve(dir))!==resolve(tmpdir())||!basename(dir).startsWith('mil-stock-restart-'))throw Error('Unexpected generated cleanup path');await rm(dir,{recursive:true,force:true});}
it('fresh OS process recovers normal received stock/original while ledger and balances persist',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mil-stock-restart-')),data=join(dir,'data');let app;
 try{
  app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:data,UPLOADS_DIR:join(dir,'uploads')});const f=await reliefFixture(app),lot=await f.call('POST','/staff/relief-lots',f.sa,{client_uuid:randomUUID(),data:{...f.lotData,lot_code:randomUUID(),expiry_kind:'not_applicable'}});assert.equal(lot.statusCode,200,lot.body);const path='/staff/relief-lots/'+lot.json().id;
  const opening={client_uuid:randomUUID(),expected_version:1,expected_item_version:1,fields:{quantity:'0',source:'Generated empty warehouse declaration',reason:'Explicit generated zero',occurred_at:app.deps.clock.now().toISOString()}};assert.equal((await f.call('POST',path+'/opening',f.sa,opening)).statusCode,200);
  const body={client_uuid:randomUUID(),expected_version:2,expected_item_version:1,fields:{...f.physical,quantity:'2.5',occurred_at:app.deps.clock.now().toISOString()}};const received=await f.call('POST',path+'/receive',f.sa,body);assert.equal(received.statusCode,200,received.body);const original=received.json().original;await app.close();
  const source=`import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';const i=JSON.parse(process.env.STOCK_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const get=await app.inject({url:'/api/v1/staff/relief-stock-commands/'+i.body.client_uuid,headers:i.headers});assert.equal(get.statusCode,200,get.body);assert.deepEqual(get.json().original,i.original);assert.equal(get.json().current.balance.on_hand,'2.500');const replay=await app.inject({method:'POST',url:'/api/v1'+i.path+'/receive',headers:i.headers,payload:i.body});assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().original,i.original);const ledger=await app.inject({url:'/api/v1/staff/relief-items/'+i.item+'/ledger?warehouse_id='+i.warehouse+'&lot_id='+i.lot,headers:i.headers});assert.equal(ledger.statusCode,200);assert.equal(ledger.json().items.length,2);process.stdout.write('NORMAL_STOCK_RESTART_PASS');}finally{await app.close();}`;
  const result=execFileSync(process.execPath,['--import',pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,'--input-type=module','-e',source],{cwd:process.cwd(),env:{...process.env,ENV_FILE:'/nonexistent',STOCK_RESTART_INPUT:JSON.stringify({data,uploads:join(dir,'uploads'),path,lot:lot.json().id,item:f.i.id,warehouse:f.w.id,body,headers:f.sa,original})},encoding:'utf8',windowsHide:true,timeout:30000});assert.match(result,/NORMAL_STOCK_RESTART_PASS/);
 }finally{await app?.close();await cleanup(dir);}
});
