import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Server, utils } from 'ssh2';
import { authenticate, inspect, collect, parseReading, message } from '../src/ssh';
import { Endpoint, Snapshot } from '../src/contract';
import { profiles, remember, checkPin } from '../src/profiles';
import { health } from '../src/format';
import { demo } from '../src/demo';

const read = (file:string) => readFileSync(file,'utf8');
const host = '127.0.0.1';
const metrics = JSON.stringify(demo.dispatcher.metrics);
function temp(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'nomad-desktop-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('Профиль хранит только адрес, роль и проверенный отпечаток',t=>{
  const file=join(temp(t),'profiles.json');
  const profile={host,port:22,user:'root',role:'dispatcher' as const,fingerprint:'SHA256:'+'a'.repeat(43)};
  assert.equal(checkPin([],profile,profile.fingerprint),false);
  remember(file,profile);
  assert.throws(()=>remember(file,{...profile,secret:'never-save'} as typeof profile));
  assert.deepEqual(profiles(file),[profile]);
  assert.throws(()=>checkPin(profiles(file),profile,'SHA256:'+'b'.repeat(43)),/изменился/);
  writeFileSync(file,'corrupt');
  assert.throws(()=>profiles(file),/отпечатки/);
});
test('Валидация адресов, протокола и исключение сырого stderr',()=>{
  assert.equal(Endpoint.safeParse({host:'host.invalid',port:0,user:'root'}).success,false);
  assert.equal(Endpoint.safeParse({host,port:22,user:'root',command:'id'}).success,false);
  assert.equal(Snapshot.safeParse({...demo.dispatcher.snapshot,token:'secret'}).success,false);
  assert.equal(Snapshot.safeParse(demo.dispatcher.snapshot).success,true);
  assert.throws(()=>parseReading('dispatcher',host,metrics+'\n{}'),/формат/);
  assert.doesNotMatch(message(new Error('SECRET')),/SECRET/);
});
test('Потеря сети у диспетчера и старый снимок отличаются от сбоя портала',()=>{
  const data = demo.dispatcher.snapshot!;
  const at = data.monitor.checkedAt!;
  assert.equal(health(data,at,false),'Доступен');
  assert.equal(health(data,at+130000,false),'Устарело');
  assert.equal(health(data,at,true),'Нет связи');
  assert.equal(health({...data,monitor:{...data.monitor,offline:at}},at,false),'Нет сети у VPS');
  assert.equal(health({...data,monitor:{...data.monitor,status:'down'}},at,false),'Недоступен');
});
test('SSH по паролю и ключу, подмена отпечатка блокирует передачу пароля', {timeout:15000},async t=>{
  const pair=utils.generateKeyPairSync('ed25519');
  const auth:string[]=[];
  const server=new Server({hostKeys:[pair.private]},connection=>{
    connection.on('error',()=>{});
    connection.on('authentication',ctx=>{
      if(ctx.method==='password') auth.push(ctx.password);
      if(ctx.method==='publickey'||ctx.method==='password'&&ctx.password==='only-test')ctx.accept();
      else ctx.reject();
    });
    connection.on('ready',()=>connection.on('session',accept=>{
      accept().on('exec',(accept,_reject,info)=>{
        const stream=accept();
        let body='';
        stream.on('data',(d:Buffer)=>{body+=d;});
        stream.on('end',()=>{
          assert.equal(info.command,'bash -s');
          assert.equal(body,read('src/host.sh'));
          stream.write(metrics+'\n'); stream.exit(0);stream.end();
        });
      });
    }));
  });
  await new Promise<void>(resolve=>{server.listen(0,host,resolve);});
  t.after(()=>{server.close();});
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const ep={host,port:address.port,user:'root'};
  const pin=await inspect(ep);
  const signal=new AbortController().signal;
  assert.match(pin,/^SHA256:/);
  await assert.rejects(authenticate(ep,'wrong-pin',{password:'never-send'},signal),/изменился/);
  assert.deepEqual(auth,[]);
  for (const creds of [{password:'only-test'},{privateKey:pair.private}]) {
    const client=await authenticate(ep,pin,creds,signal);
    try {
      const reading=await collect(client,'vpn',host,read('src/host.sh'));
      assert.deepEqual(reading.metrics,demo.dispatcher.metrics);
    } finally {client.end();}
  }
  assert.deepEqual(auth,['only-test']);
});
test('Снимок совместим с реальными модулями диспетчера и не изменяет том',t=>{
  const dir=temp(t), now=Date.now(), hour=3600000;
  const state={
    startedAt:now-hour, monitor:{status:'up',ip:'192.0.2.1',checkedAt:now},
    rotation:{lastAt:now-hour,server:{id:'10',name:'family-vpn-123',ip:'192.0.2.1',provider:'zomro',orderedAt:now-2*hour}},
    balance:{amount:4.22,currency:'EUR',checkedAt:now}, backup:{lastAt:now,size:6000},
    migration:{phase:'done',reason:'по команде',error:'NEVER_SHOW',orderNumber:2}
  };
  writeFileSync(join(dir,'state.json'),JSON.stringify(state));
  const history=join(dir,'migration','history');
  mkdirSync(history,{recursive:true});
  for(let i=0;i<11;i++)writeFileSync(join(history,'migrate-'+(now-i)+'.log'),
    '['+new Date(now).toISOString()+'] Переезд по команде\n['+new Date(now).toISOString()+'] Этап ssh, NEVER_SHOW\npassword NEVER_SHOW');
  mkdirSync(join(dir,'orders'));
  writeFileSync(join(dir,'orders','manual-zomro-11.json'),JSON.stringify({provider:'zomro',id:'11',purpose:'manual',status:'building',name:'NEVER_SHOW'}));
  const before=readdirSync(dir,{recursive:true});
  const env={...process.env,PORTAL_HOST:'portal.nomad.example',DATA_DIR:dir,ROTATION_INTERVAL_H:'20',ZOMRO_USER:'test',ZOMRO_PASSWORD:'NEVER_SHOW'};
  const r=spawnSync(process.execPath,['--input-type=module'],{
    cwd:resolve('../dispatcher'),input:read('src/snapshot.mjs'),env,encoding:'utf8'
  });
  assert.equal(r.status,0,r.stderr);
  assert.doesNotMatch(r.stdout,/NEVER_SHOW/);
  const snap=parseReading('dispatcher',host,metrics+'\n'+r.stdout).snapshot!;
  assert.equal(snap.schedule.order,now+18*hour);
  assert.equal(snap.migration.order,2);
  assert.equal(snap.history.length,10);
  assert.equal(snap.history[0].id,String(now));
  assert.equal(snap.history[0].events.at(-1)?.title,'Этап ssh');
  assert.equal(snap.entries[0].building,true);
  assert.equal(snap.balance.amount,4.22);
  assert.deepEqual(before,readdirSync(dir,{recursive:true}));
  assert.equal(read(join(dir,'state.json')),JSON.stringify(state));
});
test('Числовые показатели и полный сценарий bash на Linux с имитацией Docker',{skip:process.platform!=='linux'},t=>{
  const dir=temp(t);
  writeFileSync(join(dir,'state.json'),JSON.stringify({startedAt:Date.now()}));
  const r=spawnSync('bash',['-s'],{
    cwd:resolve('../dispatcher'),env:{...process.env,PORTAL_HOST:'portal.nomad.example',DATA_DIR:dir,TEST_NODE:process.execPath},
    input:'docker() { if [[ $1 == ps ]]; then echo 000000000001; elif [[ $1 == exec ]]; then "$TEST_NODE" --input-type=module; else return 1; fi; }\n'+
      read('src/host.sh')+'\n'+read('src/dispatcher.sh')+'\n'+read('src/snapshot.mjs')+'\nNOMAD_SNAPSHOT\n',
    encoding:'utf8'
  });
  assert.equal(r.status,0,r.stderr);
  assert.ok(parseReading('dispatcher',host,r.stdout).metrics.ram>0);
});
