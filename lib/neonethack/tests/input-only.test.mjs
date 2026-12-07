import {test} from 'node:test';
import assert from 'node:assert/strict';
import {access,readFile,rm,writeFile} from 'node:fs/promises';
import {fixture,identity} from './native-fixture.mjs';

const exists=path=>access(path).then(()=>true,()=>false);
const lines=async path=>(await readFile(path,'utf8')).split('\n').slice(0,-1);
const compass=['north','northeast','east','southeast','south','southwest','west','northwest'];

async function create(f,recording){
  const response=await f.transport.send({version:1,method:'session.create',params:{...identity,...(recording?{recording}:{})}});
  assert.equal(response.error,undefined,JSON.stringify(response.error));
  return {id:response.sessionId,revision:response.revision,response};
}
async function act(f,game,method,params,n){
  const response=await f.transport.send({version:1,method,params:{sessionId:game.id,requestId:`step-${n}`,expectedRevision:game.revision,...params}});
  assert.equal(response.error,undefined,JSON.stringify(response.error));
  game.revision=response.revision;
  return response;
}
async function play(f,game,count){
  const responses=[];
  for(let n=0;n<count;n++){
    const [method,params]=n%5===4?['game.search',{turns:3}]:['game.move',{direction:compass[n%8]}];
    responses.push(await act(f,game,method,params,n));
  }
  return responses;
}
async function close(f,game){
  const response=await f.transport.send({version:1,method:'session.close',params:{sessionId:game.id}});
  assert.equal(response.error,undefined,JSON.stringify(response.error));
}
async function resume(t,sessions,id){
  const next=await fixture(t,{sessions});
  return {next,response:await next.transport.send({version:1,method:'session.resume',params:{sessionId:id}})};
}

for(const recording of [undefined,'journal'])
  test(`default recording is the unchanged journal (${recording??'omitted'})`,async t=>{
    const f=await fixture(t),game=await create(f,recording);
    await play(f,game,6);
    await close(f,game);
    const root=`${f.sessions}/${game.id}`;
    for(const name of ['perceptions.jsonl','perceptions.index.jsonl','run.json'])assert.ok(await exists(`${root}/${name}`),name);
    assert.equal(await exists(`${root}/requests.jsonl`),false);
    assert.equal('inputOnly' in JSON.parse(await readFile(`${root}/meta.json`,'utf8')),false);
    assert.equal('recording' in JSON.parse((await lines(`${root}/input.log.jsonl`))[0]).params,false);
  });

test('input-only keeps the input and RNG logs plus one exact request line per frame',async t=>{
  const f=await fixture(t),game=await create(f,'input-only');
  const responses=await play(f,game,40);
  const root=`${f.sessions}/${game.id}`,meta=JSON.parse(await readFile(`${root}/meta.json`,'utf8'));
  for(const name of ['perceptions.jsonl','perceptions.index.jsonl','run.json'])assert.equal(await exists(`${root}/${name}`),false,name);
  assert.equal(meta.inputOnly,true);
  assert.equal(meta.frameCount,41);
  assert.equal(JSON.parse((await lines(`${root}/input.log.jsonl`))[0]).params.recording,'input-only');
  assert.ok((await readFile(`${root}/rng.jsonl`,'utf8')).length>0);
  const requests=(await lines(`${root}/requests.jsonl`)).map(line=>JSON.parse(line));
  assert.equal(requests.length,41);
  assert.equal(requests[0].tool,'new_game');
  assert.equal(requests[0].recording,'input-only');
  assert.equal(requests[0].seed,identity.seed);
  requests.slice(1).forEach((request,n)=>{
    assert.equal(request.tool,'act');
    assert.equal(request.sessionId,game.id);
    assert.equal(request.requestId,`step-${n}`);
    assert.equal(request.expectedRevision,n?responses[n-1].revision:game.response.revision);
    if(n%5===4){assert.equal(request.action,'search');assert.equal(request.turns,3);}
    else{assert.equal(request.action,'move');assert.equal(request.direction,compass[n%8]);}
  });
  assert.ok(responses.at(-1).revision>game.response.revision);
});

test('input-only sessions cold-resume and match an uninterrupted control',async t=>{
  const f=await fixture(t),game=await create(f,'input-only');
  await play(f,game,12);
  const control=await fixture(t),twin=await create(control,'input-only');
  await play(control,twin,12);
  await close(f,game);
  const {next,response}=await resume(t,f.sessions,game.id);
  assert.equal(response.error,undefined,JSON.stringify(response.error));
  assert.equal(response.revision,twin.revision);
  const resumed={id:game.id,revision:response.revision},more=[];
  for(let n=12;n<20;n++)more.push(await act(next,resumed,'game.search',{turns:2},n));
  const parallel=[];
  for(let n=12;n<20;n++)parallel.push(await act(control,twin,'game.search',{turns:2},n));
  assert.deepEqual(more.map(r=>[r.revision,r.observation.turn]),parallel.map(r=>[r.revision,r.observation.turn]));
  assert.equal((await lines(`${f.sessions}/${game.id}/requests.jsonl`)).length,23);
});

test('resume fails closed on a mode or request-log mismatch',async t=>{
  const cases={
    'inputOnly removed from meta':async root=>{
      const meta=JSON.parse(await readFile(`${root}/meta.json`,'utf8'));delete meta.inputOnly;
      await writeFile(`${root}/meta.json`,JSON.stringify(meta));
    },
    'torn request log tail':async root=>{
      const text=await readFile(`${root}/requests.jsonl`,'utf8');
      await writeFile(`${root}/requests.jsonl`,text.slice(0,-7));
    },
    'missing request log':root=>rm(`${root}/requests.jsonl`),
    'request log shorter than committed frames':async root=>{
      const text=(await lines(`${root}/requests.jsonl`)).slice(0,-2).join('\n')+'\n';
      await writeFile(`${root}/requests.jsonl`,text);
    },
  };
  for(const [name,damage] of Object.entries(cases)){
    const f=await fixture(t),game=await create(f,'input-only');
    await play(f,game,5);await close(f,game);
    const root=`${f.sessions}/${game.id}`;await damage(root);
    const before={input:await readFile(`${root}/input.log.jsonl`,'utf8'),rng:await readFile(`${root}/rng.jsonl`,'utf8')};
    const {response}=await resume(t,f.sessions,game.id);
    assert.ok(response.error,name);
    assert.equal(await readFile(`${root}/input.log.jsonl`,'utf8'),before.input,name);
    assert.equal(await readFile(`${root}/rng.jsonl`,'utf8'),before.rng,name);
  }
  const f=await fixture(t),game=await create(f);
  await play(f,game,5);await close(f,game);
  const root=`${f.sessions}/${game.id}`,meta=JSON.parse(await readFile(`${root}/meta.json`,'utf8'));
  await writeFile(`${root}/meta.json`,JSON.stringify({...meta,inputOnly:true}));
  const {response}=await resume(t,f.sessions,game.id);
  assert.ok(response.error,'injected inputOnly on a journal session');
  assert.ok(await exists(`${root}/perceptions.jsonl`));
});

const mask=value=>JSON.parse(JSON.stringify(value,(key,item)=>key==='sessionId'||key==='requestId'?undefined:item));
const stripMode=line=>JSON.stringify((({recording,calendarEpoch,...params})=>params)(JSON.parse(line).params));

test('replaying requests.jsonl into a journal session regenerates identical responses and logs',async t=>{
  const f=await fixture(t),game=await create(f,'input-only');
  const script=[['game.move',{direction:'east'}],['game.search',{turns:7}],['game.open',{target:{direction:'north'}}],['game.rest',{turns:4}],['game.move',{direction:'west'}],['game.search',{turns:1}]];
  const first=[game.response];
  for(let n=0;n<20;n++)first.push(await act(f,game,...script[n%script.length],n).catch(()=>null));
  const accepted=first.filter(Boolean);
  const root=`${f.sessions}/${game.id}`,requests=(await lines(`${root}/requests.jsonl`)).map(line=>JSON.parse(line));
  assert.equal(requests.length,accepted.length);
  await close(f,game);
  const twin=await fixture(t),{tool,sessionId,requestId,expectedRevision,recording,...identityParams}=requests[0];
  const created=await twin.transport.send({version:1,method:'session.create',params:identityParams});
  assert.equal(created.error,undefined,JSON.stringify(created.error));
  assert.deepEqual(mask(created),mask(accepted[0]));
  const replay={id:created.sessionId,revision:created.revision};
  for(const [n,{tool:kind,sessionId:old,requestId:rid,expectedRevision:expected,action,...params}] of requests.slice(1).entries()){
    assert.equal(kind,'act');
    const response=await act(twin,replay,`game.${action}`,params,n);
    assert.deepEqual(mask(response),mask(accepted[n+1]),`frame ${n+1} ${action}`);
  }
  await close(twin,replay);
  const twinRoot=`${twin.sessions}/${replay.id}`;
  assert.equal(await readFile(`${twinRoot}/rng.jsonl`,'utf8'),await readFile(`${root}/rng.jsonl`,'utf8'));
  const leanInput=await lines(`${root}/input.log.jsonl`),journalInput=await lines(`${twinRoot}/input.log.jsonl`);
  assert.equal(stripMode(leanInput[0]),stripMode(journalInput[0]));
  assert.deepEqual(leanInput.slice(1),journalInput.slice(1));
});

test('a cold duplicate retry in an input-only session fails closed without new input',async t=>{
  const f=await fixture(t),game=await create(f,'input-only');
  await play(f,game,3);
  const params={sessionId:game.id,requestId:'step-1',expectedRevision:0,direction:compass[1]};
  await close(f,game);
  const root=`${f.sessions}/${game.id}`,input=await readFile(`${root}/input.log.jsonl`,'utf8');
  const {next,response}=await resume(t,f.sessions,game.id);
  assert.equal(response.error,undefined,JSON.stringify(response.error));
  const retry=await next.transport.send({version:1,method:'game.move',params});
  assert.ok(retry.error,'duplicate must not be answered or executed');
  assert.equal(retry.error.code,'incompleteRequest');
  assert.equal(await readFile(`${root}/input.log.jsonl`,'utf8'),input);
  const receipt=await next.transport.send({version:1,method:'session.receipt',params:{sessionId:game.id,requestId:'step-1'}});
  assert.equal(receipt.error.code,'receiptUnavailable');
  assert.match(receipt.error.message,/input-only/);
});

test('an unknown recording mode is rejected before any session is created',async t=>{
  const f=await fixture(t);
  const response=await f.transport.send({version:1,method:'session.create',params:{...identity,recording:'lean'}});
  assert.ok(response.error);
  assert.equal(await exists(`${f.sessions}/${response.sessionId??'none'}`),false);
});
