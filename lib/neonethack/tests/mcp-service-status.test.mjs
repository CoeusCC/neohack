import {test} from 'node:test';
import assert from 'node:assert/strict';
import {McpService} from '../dist/mcp/service.js';
import {registerWebMcp} from '../dist/typescript/webmcp.js';

const cell=(x,y,type,extra={})=>{
  const {terrain,...rest}=extra;
  return {x,y,terrain:{type,knowledge:'remembered',...terrain},...rest};
};

const makeSnapshot=(overrides={})=>({
  version:1,sessionId:'sess',requestId:'create-1',revision:0,
  outcome:{action:'create',status:'completed',turnsElapsed:0,positionChanged:false,effects:[]},
  observation:{
    turn:1,location:{id:'level',depthLabel:'Dlvl:1'},you:{x:5,y:5},vitals:{},
    inventory:[],inventoryKnown:true,here:{known:true,items:[]},
    perception:{version:1,inventory:'current',here:'current',equipment:'current'},
    world:[
      cell(5,5,'floor',{terrain:{mark:'.'},occupant:{kind:'self',mark:'@'}}),
      cell(6,5,'floor',{terrain:{mark:'.'},occupant:{kind:'creature',mark:'d',appearance:'dog',attitude:'hostile'}}),
    ],
    heard:[],neighborhood:{version:1,status:'unavailable',reason:'unknownPosition'},
  },
  events:[],decision:null,ended:false,end:null,
  ...overrides,
});

test('travel step into an occupied square returns isError false with full structured error',async()=>{
  const requests=[];
  const transport={send:async request=>{
    requests.push(request.method);
    if(request.method==='session.create')return makeSnapshot();
    if(request.method==='session.navigation')return {version:1,error:{code:'unsupported',message:'mock'}};
    throw Error(`unexpected ${request.method}`);
  }};
  const service=new McpService(transport);
  const created=await service.call('session',{action:'create',role:'valkyrie'});
  assert.equal(created.isError,false);
  const viewId=created.structuredContent.basis.viewId;

  const blocked=await service.call('travel',{mode:'step',sessionId:'sess',viewId,target:{direction:'east'}});
  assert.equal(blocked.isError,false);
  assert.deepEqual(JSON.parse(blocked.content[0].text),blocked.structuredContent);
  assert.equal(blocked.structuredContent.error.code,'occupied');
  assert.equal(blocked.structuredContent.error.retry,'afterStateChange');
  assert.equal(blocked.structuredContent.outcome.submission,'rejected');
  assert.equal(blocked.structuredContent.error.occupant.mark,'d');
  assert.equal(blocked.structuredContent.error.occupant.appearance,'dog');
  assert.equal(blocked.structuredContent.error.occupant.attitude,'hostile');
  assert.deepEqual(blocked.structuredContent.error.target.position,{x:6,y:5});
  assert.deepEqual(requests.filter(m=>m.startsWith('game.')),[]);

  // WebMCP passes through McpService results unchanged for recoverable rejections.
  const registered=new Map();
  const registration=await registerWebMcp(transport,{
    registerTool(tool){registered.set(tool.name,tool);},
    unregisterTool(name){registered.delete(name);},
  });
  try {
    const webCreated=await registered.get('session').execute({action:'create',role:'valkyrie'});
    const webBlocked=await registered.get('travel').execute({
      mode:'step',sessionId:'sess',viewId:webCreated.structuredContent.basis.viewId,target:{direction:'east'},
    });
    assert.equal(webBlocked.isError,false);
    assert.equal(webBlocked.structuredContent.error.code,'occupied');
    assert.equal(webBlocked.structuredContent.error.retry,'afterStateChange');
    assert.equal(webBlocked.structuredContent.outcome.submission,'rejected');
  } finally {
    registration.dispose();
  }
});

test('staleView and queued staleRevision rejections return isError false',async()=>{
  let entered,release;
  const barrier=new Promise(r=>{entered=r;});
  const hold=new Promise(r=>{release=r;});
  let gameCalls=0;
  const service=new McpService({send:async request=>{
    if(request.method==='session.create')return makeSnapshot();
    if(request.method==='session.navigation')return {version:1,error:{code:'unsupported',message:'mock'}};
    if(request.method==='game.wait'){
      gameCalls++;
      entered();
      await hold;
      return makeSnapshot({
        requestId:request.params.requestId,revision:1,
        outcome:{action:'wait',status:'completed',turnsElapsed:1,positionChanged:false,effects:[]},
        observation:{...makeSnapshot().observation,turn:2},
      });
    }
    throw Error(`unexpected ${request.method}`);
  }});
  const created=await service.call('session',{action:'create',role:'valkyrie'});
  const viewId=created.structuredContent.basis.viewId;

  const staleView=await service.call('interact',{action:'rest',sessionId:'sess',viewId:'old-view'});
  assert.equal(staleView.isError,false);
  assert.equal(staleView.structuredContent.error.code,'staleView');
  assert.equal(staleView.structuredContent.error.retry,'afterStateChange');
  assert.equal(staleView.structuredContent.outcome.submission,'rejected');
  assert.equal(gameCalls,0);

  const first=service.call('interact',{action:'rest',sessionId:'sess',viewId});
  await barrier;
  const second=service.call('interact',{action:'rest',sessionId:'sess',viewId});
  release();
  const [settled,staleRevision]=await Promise.all([first,second]);
  assert.equal(settled.isError,false);
  assert.equal(staleRevision.isError,false);
  assert.equal(staleRevision.structuredContent.error.code,'staleRevision');
  assert.equal(staleRevision.structuredContent.error.retry,'afterStateChange');
  assert.equal(staleRevision.structuredContent.outcome.submission,'rejected');
  assert.equal(gameCalls,1);
});

test('non-recoverable errors and non-rejected afterStateChange responses keep isError true',async()=>{
  let mode='staleSnapshot';
  const service=new McpService({send:async request=>{
    if(request.method==='session.create')return makeSnapshot();
    if(request.method==='session.navigation')return {version:1,error:{code:'unsupported',message:'mock'}};
    if(request.method==='game.wait'){
      if(mode==='staleSnapshot'){
        return makeSnapshot({
          requestId:request.params.requestId,
          outcome:{action:'wait',status:'blocked',reason:'staleRevision',turnsElapsed:0,positionChanged:false,effects:[]},
          error:{code:'staleRevision',message:'revision moved; read again'},
        });
      }
      throw Error('lost transport reply');
    }
    throw Error(`unexpected ${request.method}`);
  }});
  const created=await service.call('session',{action:'create',role:'valkyrie'});
  const viewId=created.structuredContent.basis.viewId;

  const invalid=await service.call('travel',{mode:'step',sessionId:'sess',viewId,target:{direction:'east'},unexpected:true});
  assert.equal(invalid.isError,true);
  assert.equal(invalid.structuredContent.error.code,'invalidParams');
  assert.equal(invalid.structuredContent.error.retry,'afterArgumentCorrection');
  assert.equal(invalid.structuredContent.outcome.submission,'rejected');

  // An engine-returned staleRevision snapshot is reported with outcome.submission 'accepted'
  // today (frame.ts present() treats a snapshot as an action), so it keeps isError true;
  // if frame.ts later reports it as rejected, update this case on purpose.
  const nonRejected=await service.call('interact',{action:'rest',sessionId:'sess',viewId});
  assert.equal(nonRejected.isError,true);
  assert.equal(nonRejected.structuredContent.error.code,'staleRevision');
  assert.equal(nonRejected.structuredContent.error.retry,'afterStateChange');
  assert.notEqual(nonRejected.structuredContent.outcome.submission,'rejected');

  mode='throw';
  const uncertain=await service.call('interact',{action:'rest',sessionId:'sess',viewId});
  assert.equal(uncertain.isError,true);
  assert.equal(uncertain.structuredContent.error.code,'uncertainExecution');
  assert.equal(uncertain.structuredContent.error.retry,'verifyReceipt');
  assert.equal(uncertain.structuredContent.outcome.submission,'unknown');
});

test('death keeps isError true while postmortem observe returns isError false',async()=>{
  const dead=makeSnapshot({
    requestId:'fatal-1',revision:1,ended:true,
    end:{kind:'death',cause:'killed by a newt',turn:2},
    outcome:{action:'wait',status:'completed',turnsElapsed:1,positionChanged:false,effects:[]},
    observation:{...makeSnapshot().observation,turn:2},
  });
  const service=new McpService({send:async request=>{
    if(request.method==='session.create')return makeSnapshot();
    if(request.method==='session.navigation')return {version:1,error:{code:'unsupported',message:'mock'}};
    if(request.method==='game.wait')return {...dead,requestId:request.params.requestId};
    if(request.method==='session.observe')return {...dead,requestId:null};
    throw Error(`unexpected ${request.method}`);
  }});
  const created=await service.call('session',{action:'create',role:'valkyrie'});
  const viewId=created.structuredContent.basis.viewId;

  const fatal=await service.call('interact',{action:'rest',sessionId:'sess',viewId});
  assert.equal(fatal.isError,true);
  assert.equal(fatal.structuredContent.error,undefined);
  assert.equal(fatal.structuredContent.control.gate,'ended');
  assert.equal(fatal.structuredContent.scene.end.kind,'death');
  assert.equal(fatal.structuredContent.outcome.actionsTaken,1);

  const postmortem=await service.call('observe',{sessionId:'sess'});
  assert.equal(postmortem.isError,false);
  assert.equal(postmortem.structuredContent.control.gate,'ended');
  assert.equal(postmortem.structuredContent.scene.end.kind,'death');
  assert.equal(postmortem.structuredContent.outcome.actionsTaken,0);
});
