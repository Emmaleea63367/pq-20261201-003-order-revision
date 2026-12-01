import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksum } from '../core/proof.js';
import { verifyTerminalArtifact } from '../dispatch/terminal-document.js';
import { verifyCompletion } from '../assurance/transfer-proof.js';
import { setup } from './world.js';

function changed(kind='narrow') {
  return kind==='narrow'
    ? {product:'diesel-demo',quantity:2,purpose:'reserve',reason:'scope-narrowed'}
    : {product:'diesel-demo',quantity:4,purpose:'regular',reason:'product-adjusted'};
}

function propose(s,order,body,person='dispatch') {
  return s.execute(person,'propose-intent',{order,...body});
}

test('意向变更须由独立复核人核准，提议与核准不能同一组织',t=>{
  const s=setup(t);
  s.run();
  // A desk operator proposes; the inspector organization reviews.
  const pending=propose(s,'initial',changed());
  assert.equal(pending.revision,2);
  assert.equal(pending.confirmed_at,null);
  assert.equal(s.db().get('SELECT intent_revision FROM orders WHERE id=?','initial').intent_revision,1);
  assert.throws(()=>s.execute('same','confirm-intent',{order:'initial'}),{code:'DENIED'});
  assert.throws(()=>s.execute('dispatch','confirm-intent',{order:'initial'}),{code:'DENIED'});
  assert.throws(()=>s.inspect('confirm-intent',{order:'initial',quantity:3}),{code:'CONFLICT'});
  assert.throws(()=>s.dispatcher('reserve',{id:'during',order:'initial',station:'primary',expires:35}),
    {code:'CONFLICT'});
  const confirmed=s.inspect('confirm-intent',{order:'initial'});
  assert.equal(confirmed.revision,2);
  assert.equal(confirmed.confirmedBy,'check');
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).currentIntent.quantity,2);
});

test('提议人可以来自复核组织，但同组织的同事不能核准该变更',t=>{
  const s=setup(t);
  s.run();
  // An inspector proposes; a colleague in the same oversight organization
  // cannot be the independent reviewer of that proposal.
  const byInspector=propose(s,'initial',changed(),'check');
  assert.equal(byInspector.revision,2);
  assert.throws(()=>s.execute('check-peer','confirm-intent',{order:'initial'}),{code:'DENIED'});
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).pendingIntent.revision,2);
  // A dispatcher from another organization may propose, and the oversight
  // inspector may then confirm it.
  s.dispatcher('withdraw-intent',{order:'initial'});
  propose(s,'initial',changed());
  assert.equal(s.inspect('confirm-intent',{order:'initial'}).revision,3);
});

test('新意向生效后未下发旧预约释放，已下发旧许可转为等待原凭单事实',t=>{
  const s=setup(t);
  s.run();
  s.enroll('backup');
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).permitted.reserve,false);
  propose(s,'initial',changed());
  const confirmed=s.inspect('confirm-intent',{order:'initial',revision:2});
  assert.deepEqual(confirmed.invalidated,{released:[],awaiting:['reservation-a']});
  // The old permit was already handed to the terminal: it must not execute.
  assert.throws(()=>s.operate('primary','reservation-a'),{code:'DENIED'});
  const status=s.dispatcher('intent-status',{order:'initial'});
  assert.deepEqual(status.waiting.map(row=>[row.id,row.state]),[['reservation-a','review']]);
  assert.equal(status.permitted.reserve,false);
  assert.ok(status.reasons.includes('awaiting-original-result'));
  assert.throws(()=>s.reserve('attempt-two','initial','backup'),{code:'CONFLICT'});
  const permit=s.dispatcher('permit-status',{reservation:'reservation-a'});
  assert.equal(permit.eligible,false);
  assert.ok(permit.reasons.includes('intent-changed'));
  // Only a terminal-signed unused proof settles the old attempt.
  const unused=s.operate('primary','reservation-a','confirm-unused');
  assert.equal(unused.document,null);
  assert.equal(s.record(unused).state,'review');
  assert.equal(s.reconcile('reservation-a','release-unused').staleIntent,true);
  assert.equal(s.reserve('attempt-two','initial','backup').state,'held');
});

test('新意向撤销未下发旧预约，旧凭单迟来仍按旧版审查',t=>{
  const s=setup(t);
  s.profile();
  s.enroll('primary');
  s.request('held-order');
  s.reserve('held-one','held-order');
  s.execute('dispatch','propose-intent',{order:'held-order',...changed()});
  const confirmed=s.inspect('confirm-intent',{order:'held-order'});
  assert.deepEqual(confirmed.invalidated,{released:['held-one'],awaiting:[]});
  assert.equal(s.dispatcher('intent-status',{order:'held-order'}).permitted.reserve,true);
  assert.equal(s.reserve('held-two','held-order').state,'held');
});

test('未办理的旧许可不能执行新意向，旧凭单事实查清后按旧版审查',t=>{
  const s=setup(t);
  s.run({order:{product:'diesel-demo',quantity:4,purpose:'regular'}});
  s.enroll('backup');
  s.time(11);
  const actual=s.operate('primary','reservation-a');
  assert.equal(actual.document.product,'diesel-demo');
  assert.equal(actual.document.intent,1);
  // Change the intent to a different product after the receipt was produced but
  // before it arrived at the desk.
  propose(s,'initial',{product:'gasoline-demo',quantity:4,purpose:'regular',reason:'product-adjusted'});
  s.inspect('confirm-intent',{order:'initial'});
  s.time(12);
  assert.equal(s.record(actual).state,'review');
  const decision=s.reconcile('reservation-a','recognize-produced');
  assert.equal(decision.state,'completed');
  assert.equal(decision.intent,1);
  assert.equal(decision.staleIntent,true);
  // The old delivery is diesel while the new intent is gasoline: it cannot
  // complete the new intent, and it is not silently counted.
  const status=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(status.action,'reserve');
  assert.deepEqual(status.candidates.map(row=>[row.product,row.matches]),[['diesel-demo',false]]);
  assert.equal(s.reserve('attempt-two','initial','backup').state,'held');
  assert.equal(s.dispatcher('permit-status',{reservation:'attempt-two'}).eligible,false);
  assert.ok(s.dispatcher('permit-status',{reservation:'attempt-two'}).reasons.includes('not-issued'));
});

test('旧交付恰满足新意向时须独立承认，承认不改写旧凭单',t=>{
  const s=setup(t);
  s.run({order:{product:'diesel-demo',quantity:4,purpose:'regular'}});
  s.time(11);
  const actual=s.operate('primary','reservation-a');
  s.record(actual);
  s.reconcile('reservation-a','recognize-produced');
  propose(s,'initial',{product:'diesel-demo',quantity:2,purpose:'reserve',reason:'scope-narrowed'});
  s.inspect('confirm-intent',{order:'initial'});
  const before=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(before.action,'acknowledge-earlier-delivery');
  assert.deepEqual(before.candidates.map(row=>[row.reservation,row.matches]),[['reservation-a',true]]);
  assert.throws(()=>s.reserve('attempt-two','initial','primary'),{code:'CONFLICT'});
  // The reviewer who handled the original result cannot acknowledge it again.
  assert.throws(()=>s.inspect('acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'same-need',
  }),{code:'DENIED'});
  const acknowledged=s.execute('check-next','acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'same-need-fulfilled',
  });
  assert.equal(acknowledged.action,'none');
  assert.deepEqual(acknowledged.acknowledged,
    {revision:2,reservation:'reservation-a',by:'check-next',at:11,reason:'same-need-fulfilled'});
  assert.equal(acknowledged.permitted.reserve,false);
  const permit=s.db().get('SELECT signed FROM permits WHERE reservation=?','reservation-a');
  assert.equal(JSON.parse(permit.signed).payload.quantity,4);
  assert.equal(JSON.parse(permit.signed).payload.product,'diesel-demo');
  assert.equal(s.dispatcher('explain-reconciliation',{order:'initial'}).status,'completed');
  const proof=verifyCompletion({
    signed:s.audit('export-completion',{reservation:'reservation-a'}),
    deskKey:s.deskIdentity.public,stationKey:s.local('primary').identity.public,station:'primary',
  });
  assert.equal(proof.intent,1);
});

test('旧交付产品不同或用途不覆盖时不能承认，仍需避免同工单重复承诺',t=>{
  const s=setup(t);
  s.run({order:{product:'blend-demo',quantity:4,purpose:'reserve'}});
  s.time(11);
  s.record(s.operate('primary','reservation-a'));
  s.reconcile('reservation-a','recognize-produced');
  propose(s,'initial',{product:'blend-demo',quantity:4,purpose:'regular',reason:'scope-broadened'});
  s.inspect('confirm-intent',{order:'initial'});
  const widened=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(widened.action,'reserve');
  assert.deepEqual(widened.candidates.map(row=>row.matches),[false]);
  assert.throws(()=>s.inspect('acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'trying',
  }),{code:'CONFLICT'});
  propose(s,'initial',{product:'gasoline-demo',quantity:4,purpose:'reserve',reason:'product-adjust'});
  s.inspect('confirm-intent',{order:'initial'});
  const changedProduct=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(changedProduct.action,'reserve');
  assert.deepEqual(changedProduct.candidates.map(row=>[row.product,row.matches]),[['blend-demo',false]]);
  assert.throws(()=>s.inspect('acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'trying',
  }),{code:'CONFLICT'});
});

test('迟来的旧凭单只能按旧版审查，不能执行新意向',t=>{
  const s=setup(t);
  s.run({order:{product:'diesel-demo',quantity:4,purpose:'exercise'}});
  s.enroll('backup');
  s.time(11);
  const permit=s.dispatcher('export-permit',{reservation:'reservation-a'});
  propose(s,'initial',{product:'diesel-demo',quantity:4,purpose:'regular',reason:'use-changed'});
  s.inspect('confirm-intent',{order:'initial'});
  // The terminal still holds the old permit; the desk refuses to execute it.
  assert.throws(()=>s.operate('primary','reservation-a'),{code:'DENIED'});
  const terminal=s.local('primary');
  const produced=terminal.process(permit,11);
  assert.equal(produced.document.product,'diesel-demo');
  assert.equal(produced.document.intent,1);
  assert.equal(verifyTerminalArtifact({
    deskKey:s.deskIdentity.public,stationKey:terminal.identity.public,permit,result:produced,
  }).intent,1);
  const recorded=s.record(produced);
  assert.equal(recorded.state,'review');
  assert.equal(s.reconcile('reservation-a','recognize-produced').intent,1);
  const status=s.dispatcher('intent-status',{order:'initial'});
  assert.deepEqual(status.candidates.map(row=>[row.reservation,row.purpose,row.matches]),
    [['reservation-a','exercise',false]]);
  assert.throws(()=>s.inspect('acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'exercise-is-not-real-use',
  }),{code:'CONFLICT'});
  assert.equal(s.reserve('attempt-two','initial','backup').state,'held');
});

test('原许可重送时，已变更意向的旧许可不能再次签发或执行',t=>{
  const s=setup(t);
  s.run();
  const oldPermit=s.dispatcher('export-permit',{reservation:'reservation-a'});
  propose(s,'initial',changed());
  s.inspect('confirm-intent',{order:'initial'});
  // Neither the exported copy nor the stored permit may be handed out again.
  assert.throws(()=>s.dispatcher('export-permit',{reservation:'reservation-a'}),{code:'DENIED'});
  assert.throws(()=>s.dispatcher('issue-permit',{reservation:'reservation-a'}),{code:'STATE'});
  assert.throws(()=>s.operate('primary','reservation-a'),{code:'DENIED'});
  assert.equal(oldPermit.payload.intent,1);
  assert.equal(oldPermit.payload.quantity,4);
  // A terminal-side replay of the recalled permit is not authorized by the desk;
  // the old attempt can only be settled by a terminal-signed unused proof.
  const unused=s.operate('primary','reservation-a','confirm-unused');
  assert.equal(unused.document,null);
  s.time(12);
  s.record(unused);
  assert.equal(s.reconcile('reservation-a','release-unused').state,'released');
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).action,'reserve');
  assert.equal(s.reserve('attempt-two','initial','primary').state,'held');
});

test('许可失效后终端才产出的旧凭单不能追认为新意向的完结',t=>{
  const s=setup(t);
  s.run();
  const oldPermit=s.dispatcher('export-permit',{reservation:'reservation-a'});
  propose(s,'initial',changed());
  s.inspect('confirm-intent',{order:'initial'});
  // The terminal produced after the desk recalled the permit: a review case,
  // never a completed new intent.
  s.time(12);
  const late=s.local('primary').process(oldPermit,12);
  assert.equal(s.record(late).state,'review');
  assert.throws(()=>s.reconcile('reservation-a','recognize-produced'),{code:'CONFLICT'});
  const status=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(status.action,'await-original-result');
  assert.equal(status.permitted.reserve,false);
  assert.throws(()=>s.reserve('attempt-two','initial','primary'),{code:'CONFLICT'});
});

test('改意向后旧许可重送只能由终端留作历史，新许可带新意向版次',t=>{
  const s=setup(t);
  s.run();
  s.time(12);
  const old=s.dispatcher('export-permit',{reservation:'reservation-a'});
  propose(s,'initial',changed());
  s.inspect('confirm-intent',{order:'initial'});
  const unused=s.operate('primary','reservation-a','confirm-unused');
  s.record(unused);
  s.reconcile('reservation-a','release-unused');
  s.reserve('attempt-two','initial','primary');
  const fresh=s.issue('attempt-two');
  assert.equal(fresh.payload.intent,2);
  assert.equal(fresh.payload.quantity,2);
  assert.equal(fresh.payload.purpose,'reserve');
  assert.notEqual(checksum(old),checksum(fresh));
  const result=s.operate('primary','attempt-two');
  assert.equal(result.document.intent,2);
  assert.equal(result.document.quantity,2);
});

test('已办旧凭单仍按原核准验签，凭单与完结凭证不因改意向改名',t=>{
  const s=setup(t);
  s.run();
  s.time(11);
  const result=s.operate('primary','reservation-a');
  s.record(result);
  s.reconcile('reservation-a','recognize-produced');
  const before=verifyCompletion({
    signed:s.audit('export-completion',{reservation:'reservation-a'}),
    deskKey:s.deskIdentity.public,stationKey:s.local('primary').identity.public,
  });
  propose(s,'initial',{product:'gasoline-demo',quantity:1,purpose:'regular',reason:'product-adjust'});
  s.inspect('confirm-intent',{order:'initial'});
  const after=verifyCompletion({
    signed:s.audit('export-completion',{reservation:'reservation-a'}),
    deskKey:s.deskIdentity.public,stationKey:s.local('primary').identity.public,
  });
  assert.deepEqual(after,before);
  assert.equal(after.document,checksum(result.document));
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).action,'reserve');
  assert.equal(s.dispatcher('intent-history',{order:'initial'}).intents.length,2);
});

test('驳回或撤回待审定意向不改变当前许可，也不产生新版本',t=>{
  const s=setup(t);
  s.run();
  propose(s,'initial',changed());
  assert.equal(s.dispatcher('withdraw-intent',{order:'initial'}).withdrawnAt,10);
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).permitted.reserve,false);
  assert.equal(s.dispatcher('permit-status',{reservation:'reservation-a'}).eligible,true);
  propose(s,'initial',changed());
  assert.throws(()=>s.dispatcher('reject-intent',{order:'initial',reason:'scope-unclear'}),{code:'DENIED'});
  const rejected=s.inspect('reject-intent',{order:'initial',reason:'scope-unclear'});
  assert.equal(rejected.withdrawnAt,10);
  assert.equal(rejected.decisionReason,'scope-unclear');
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).permitted.reserve,false);
  assert.equal(s.dispatcher('permit-status',{reservation:'reservation-a'}).eligible,true);
  assert.equal(s.dispatcher('intent-history',{order:'initial'}).intents.length,3);
  // A proposer in the oversight organization cannot have a same-organization
  // colleague confirm the change.
  propose(s,'initial',{...changed(),reason:'second-look'},'check');
  assert.throws(()=>s.execute('check-peer','confirm-intent',{order:'initial'}),{code:'DENIED'});
});

test('不能确定原凭单实际据何许可签出时，旧交付不能承认且巡检报警',t=>{
  const s=setup(t);
  s.run({order:{product:'diesel-demo',quantity:4,purpose:'regular'}});
  s.time(11);
  s.record(s.operate('primary','reservation-a'));
  s.reconcile('reservation-a','recognize-produced');
  // Simulate a permit whose recorded intent basis no longer agrees with the
  // reservation: the result exists, but its authorization is not provable.
  s.db().change('UPDATE permits SET intent_revision=? WHERE reservation=?',99,'reservation-a');
  propose(s,'initial',{product:'diesel-demo',quantity:2,purpose:'reserve',reason:'scope-narrowed'});
  s.inspect('confirm-intent',{order:'initial'});
  const status=s.dispatcher('intent-status',{order:'initial'});
  const [candidate]=status.candidates;
  assert.equal(candidate.matches,false);
  assert.equal(candidate.reason,'original-authorization-unclear');
  assert.equal(status.action,'reserve');
  assert.throws(()=>s.execute('check-next','acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'unclear-basis',
  }),{code:'CONFLICT'});
  const checked=s.audit('inspect');
  assert.equal(checked.valid,false);
  assert.ok(checked.issues.some(issue=>issue.id==='reservation-a'));
  // The old delivery is neither renamed nor counted: a new promise is needed.
  assert.equal(s.reserve('attempt-two','initial','primary').state,'held');
});

test('回执已登记但未复核时改意向，旧结果仍按旧版审定且不能充作新意向',t=>{
  const s=setup(t);
  s.run({order:{product:'diesel-demo',quantity:2,purpose:'regular'}});
  s.enroll('backup');
  s.time(11);
  const actual=s.operate('primary','reservation-a');
  assert.equal(s.record(actual).state,'observed');
  propose(s,'initial',{product:'diesel-demo',quantity:4,purpose:'regular',reason:'quantity-increase'});
  s.inspect('confirm-intent',{order:'initial'});
  const decision=s.reconcile('reservation-a','recognize-produced');
  assert.equal(decision.state,'completed');
  assert.equal(decision.staleIntent,true);
  const status=s.dispatcher('intent-status',{order:'initial'});
  // Two units delivered cannot cover a four-unit intent, and the shortfall is
  // not papered over by repeating the same promise.
  assert.deepEqual(status.candidates.map(row=>[row.quantity,row.matches]),[[2,false]]);
  assert.equal(status.action,'reserve');
  assert.equal(s.reserve('attempt-two','initial','backup').state,'held');
  assert.equal(s.audit('inspect').valid,true);
});

test('当前意向已完结后不再重复承诺，改意向也不能把已办结果改名',t=>{
  const s=setup(t);
  s.run();
  s.time(11);
  s.record(s.operate('primary','reservation-a'));
  s.reconcile('reservation-a','recognize-produced');
  const status=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(status.action,'none');
  assert.ok(status.reasons.includes('intent-already-completed'));
  assert.throws(()=>s.reserve('again','initial','primary'),{code:'CONFLICT'});
  assert.throws(()=>s.inspect('acknowledge-intent',{
    order:'initial',reservation:'reservation-a',reason:'not-an-old-delivery',
  }),{code:'STATE'});
  assert.throws(()=>propose(s,'initial',{product:'diesel-demo',quantity:4,purpose:'exercise',reason:'same-quantity'}),{code:'INPUT'});
});

test('当前意向在办与等待旧凭单事实在状态查询中可区分',t=>{
  const s=setup(t);
  s.run();
  const normal=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(normal.action,'await-terminal-result');
  assert.deepEqual(normal.inFlight.map(row=>row.id),['reservation-a']);
  assert.deepEqual(normal.waiting,[]);
  propose(s,'initial',changed());
  s.inspect('confirm-intent',{order:'initial'});
  const stale=s.dispatcher('intent-status',{order:'initial'});
  assert.equal(stale.action,'await-original-result');
  assert.deepEqual(stale.waiting.map(row=>[row.id,row.awaiting]),[['reservation-a','original-permit-result']]);
  assert.deepEqual(stale.inFlight,[]);
});

test('同一变更不能重复生效，已核准的旧意向不能被再次变更覆盖',t=>{
  const s=setup(t);
  s.run();
  propose(s,'initial',changed());
  s.inspect('confirm-intent',{order:'initial'});
  assert.throws(()=>s.inspect('confirm-intent',{order:'initial'}),{code:'MISSING'});
  assert.throws(()=>propose(s,'initial',changed()),{code:'INPUT'});
  const next=propose(s,'initial',{product:'diesel-demo',quantity:1,purpose:'reserve',reason:'further-narrow'});
  assert.equal(next.revision,3);
  s.inspect('confirm-intent',{order:'initial'});
  assert.equal(s.dispatcher('intent-status',{order:'initial'}).currentIntent.revision,3);
  assert.equal(s.dispatcher('explain-reconciliation',{order:'initial'}).pendingIntent,null);
});
