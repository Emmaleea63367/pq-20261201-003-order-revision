import { choice,code,ensure,integer,required,shape,smallText } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { order } from './orders.js';
import { deliverySatisfies,products,purposes,purposeCovers } from './intent-policy.js';

export { products,purposes,purposeCovers };

export function intentRevision(store,orderId,revision) {
  return required(store.get('SELECT * FROM intents WHERE order_id=? AND revision=?',
    code(orderId,'工单'),integer(revision,'意向版次',1)),'工单意向');
}

export function activeIntentOrNull(store,orderId) {
  return store.get(
    `SELECT * FROM intents WHERE order_id=? AND confirmed_at IS NOT NULL
      AND withdrawn_at IS NULL AND superseded_at IS NULL`,
    code(orderId,'工单'),
  )??null;
}
export function pendingIntent(store,orderId) {
  return store.get(
    'SELECT * FROM intents WHERE order_id=? AND confirmed_at IS NULL AND withdrawn_at IS NULL ORDER BY revision DESC LIMIT 1',
    code(orderId,'工单'),
  );
}

export function acknowledgedIntent(store,orderId,revision) {
  return store.get('SELECT * FROM acknowledgements WHERE order_id=? AND intent_revision=?',
    code(orderId,'工单'),integer(revision,'意向版次',1))??null;
}

export function intentSnapshot(row) {
  if (!row) return null;
  return {
    revision:row.revision,product:row.product,quantity:row.quantity,purpose:row.purpose,
    reason:row.reason,proposedBy:row.proposed_by,proposedAt:row.proposed_at,
    confirmedBy:row.confirmed_by,confirmedAt:row.confirmed_at,
    withdrawnAt:row.withdrawn_at,supersededAt:row.superseded_at,
    decisionReason:row.decision_reason??null,
  };
}

function organization(store,id) {
  return store.get('SELECT organization FROM operators WHERE id=?',id)?.organization??null;
}

function ensureIndependent(store,person,work) {
  ensure(organization(store,work.opened_by)!==person.organization,'DENIED','复核人须与开单人独立');
}

function ensureChangeIndependent(store,person,proposedBy) {
  ensure(organization(store,proposedBy)!==person.organization,'DENIED','复核人须与提议人独立');
}

// Revoke every still-executable authorization that was issued under the prior
// intent.  Something already handed to a terminal is never assumed unused: it
// is parked for review so an actual terminal result or an unused proof settles
// it.  Recalling a permit is therefore not a substitute for that proof.
function invalidatePrior(store,person,at,orderId,priorRevision,reason) {
  const rows=store.all(
    "SELECT * FROM reservations WHERE order_id=? AND intent_revision=? AND state IN ('held','dispatched','observed')",
    orderId,priorRevision,
  );
  const released=[];
  const awaiting=[];
  for (const row of rows) {
    if (row.state==='held') {
      store.change("UPDATE reservations SET state='released',reason=?,changed_at=? WHERE id=? AND state='held'",
        reason,at,row.id);
      event(store,person,at,'reservation-state',row.id,{from:'held',state:'released',reason});
      released.push(row.id);
      continue;
    }
    store.change('UPDATE permits SET revoked_at=?,revocation_reason=? WHERE reservation=? AND revoked_at IS NULL',
      at,reason,row.id);
    store.change("UPDATE reservations SET state='review',reason=?,changed_at=? WHERE id=? AND state=?",
      reason,at,row.id,row.state);
    event(store,person,at,'reservation-state',row.id,{from:row.state,state:'review',reason});
    awaiting.push(row.id);
  }
  return {released,awaiting};
}

export function proposeIntent(store,person,at,input) {
  shape(input,['order','product','purpose','quantity','reason']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  ensure(work.confirmed_at!==null&&work.closed_at===null&&at<work.due,'STATE','工单未确认、已关闭或已到期');
  const current=activeIntentOrNull(store,work.id);
  ensure(current,'STATE','工单意向尚未核准');
  ensure(!pendingIntent(store,work.id),'CONFLICT','工单已有待审定意向');
  const product=choice(input.product,products,'模拟品类');
  const purpose=choice(input.purpose,purposes,'业务用途');
  const quantity=integer(input.quantity,'模拟数量',1,10_000);
  const reason=smallText(input.reason,'变更原因',256);
  ensure(product!==current.product||purpose!==current.purpose||quantity!==current.quantity,
    'INPUT','意向没有改变产品、用途或数量');
  const latest=store.get('SELECT MAX(revision) AS revision FROM intents WHERE order_id=?',work.id);
  const revision=latest.revision+1;
  store.change(`INSERT INTO intents(order_id,revision,product,quantity,purpose,reason,proposed_by,proposed_at)
                VALUES(?,?,?,?,?,?,?,?)`,work.id,revision,product,quantity,purpose,reason,person.id,at);
  event(store,person,at,'propose-intent',work.id,
    {revision,product,quantity,purpose,reason,previous:current.revision});
  return intentRevision(store,work.id,revision);
}

export function confirmIntent(store,person,at,input) {
  shape(input,['order'],['revision','product','purpose','quantity']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  ensure(work.confirmed_at!==null&&work.closed_at===null&&at<work.due,'STATE','工单未确认、已关闭或已到期');
  const pending=required(pendingIntent(store,work.id),'待审定意向');
  if (input.revision!==undefined) {
    ensure(integer(input.revision,'意向版次',1)===pending.revision,'STATE','待审定意向已经改变');
  }
  const product=input.product===undefined?pending.product:choice(input.product,products,'模拟品类');
  const purpose=input.purpose===undefined?pending.purpose:choice(input.purpose,purposes,'业务用途');
  const quantity=input.quantity===undefined?pending.quantity:integer(input.quantity,'模拟数量',1,10_000);
  ensure(product===pending.product&&purpose===pending.purpose&&quantity===pending.quantity,
    'CONFLICT','复核内容与待审定意向不一致');
  ensureIndependent(store,person,work);
  ensureChangeIndependent(store,person,pending.proposed_by);
  const current=activeIntentOrNull(store,work.id);
  ensure(current,'STATE','工单意向尚未核准');
  ensure(pending.revision>current.revision,'STATE','意向版次不能回退');
  store.change('UPDATE intents SET superseded_at=? WHERE order_id=? AND revision=? AND superseded_at IS NULL',
    at,work.id,current.revision);
  store.change('UPDATE intents SET confirmed_by=?,confirmed_at=? WHERE order_id=? AND revision=?',
    person.id,at,work.id,pending.revision);
  store.change('UPDATE orders SET intent_revision=? WHERE id=?',pending.revision,work.id);
  const affected=invalidatePrior(store,person,at,work.id,current.revision,'intent-changed');
  event(store,person,at,'confirm-intent',work.id,{revision:pending.revision,previous:current.revision,...affected});
  return {...intentSnapshot(intentRevision(store,work.id,pending.revision)),invalidated:affected};
}

export function withdrawIntent(store,person,at,input) {
  shape(input,['order'],['revision']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const pending=required(pendingIntent(store,work.id),'待审定意向');
  if (input.revision!==undefined) {
    ensure(integer(input.revision,'意向版次',1)===pending.revision,'STATE','待审定意向已经改变');
  }
  store.change('UPDATE intents SET withdrawn_at=? WHERE order_id=? AND revision=?',at,work.id,pending.revision);
  event(store,person,at,'withdraw-intent',work.id,{revision:pending.revision});
  return intentSnapshot(intentRevision(store,work.id,pending.revision));
}

export function rejectIntent(store,person,at,input) {
  shape(input,['order','reason'],['revision']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const pending=required(pendingIntent(store,work.id),'待审定意向');
  if (input.revision!==undefined) {
    ensure(integer(input.revision,'意向版次',1)===pending.revision,'STATE','待审定意向已经改变');
  }
  ensureIndependent(store,person,work);
  ensureChangeIndependent(store,person,pending.proposed_by);
  const reason=smallText(input.reason,'驳回原因',256);
  store.change('UPDATE intents SET withdrawn_at=?,decision_reason=? WHERE order_id=? AND revision=?',
    at,reason,work.id,pending.revision);
  event(store,person,at,'reject-intent',work.id,{revision:pending.revision,reason});
  return intentSnapshot(intentRevision(store,work.id,pending.revision));
}

function priorDeliveries(store,orderId,revision) {
  return store.all(
    `SELECT t.reservation,t.reviewed_by,r.intent_revision,p.signed AS permit,p.intent_revision AS permit_intent,
       i.product AS intent_product,i.quantity AS intent_quantity,i.purpose AS intent_purpose,
       i.confirmed_at AS intent_confirmed,i.withdrawn_at AS intent_withdrawn,i.superseded_at AS intent_superseded
      FROM receipts AS t
      JOIN reservations AS r ON r.id=t.reservation
      JOIN permits AS p ON p.reservation=t.reservation
      LEFT JOIN intents AS i ON i.order_id=r.order_id AND i.revision=p.intent_revision
      WHERE r.order_id=? AND r.intent_revision<? AND r.state='completed'
        AND t.outcome='produced' AND t.reviewed_at IS NOT NULL
      ORDER BY r.intent_revision,r.id`,
    orderId,revision,
  ).map(row=>({...row,permit:JSON.parse(row.permit).payload}));
}

function deliveryOf(row) {
  return {product:row.permit.product,purpose:row.permit.purpose,quantity:row.permit.quantity};
}

// The original permit only counts when its signed intent revision, the stored
// reservation revision and a real approved intent all agree.  If the
// authorization behind an old receipt cannot be established, it must not be
// dressed up as completing the new intent.
function authorizationClear(row) {
  return row.permit_intent===row.intent_revision&&
    row.permit.intent===row.intent_revision&&
    row.intent_confirmed!==null&&row.intent_withdrawn===null&&row.intent_superseded!==null&&
    row.intent_product===row.permit.product&&
    row.intent_quantity===row.permit.quantity&&
    row.intent_purpose===row.permit.purpose;
}

// An earlier delivery may cover the current intent, but until an independent
// reviewer acknowledges it the desk must not promise the same need again.
export function unacknowledgedSatisfyingDelivery(store,orderId,revision) {
  if (acknowledgedIntent(store,orderId,revision)) return null;
  return priorDeliveries(store,orderId,revision).find(row=>authorizationClear(row)&&deliverySatisfies(
    intentRevision(store,orderId,revision),deliveryOf(row),
  ))??null;
}

// Attempts that still owe a terminal fact.  A new intent is not allowed to
// reserve around them: only an actual result (or a verified unused proof) can
// settle what the earlier authorization did.  An expired hold contributes
// nothing and is released by the reservation path.
export function unresolvedAttempts(store,orderId,at) {
  return store.all(
    `SELECT id,intent_revision,state,reason FROM reservations WHERE order_id=?
      AND state IN ('held','dispatched','observed','review')
      AND NOT (state='held' AND expires<=?)
      ORDER BY id`,
    orderId,at,
  );
}

// Independent acknowledgement lets an earlier actual delivery count toward the
// new intent, but only when it is provably the same requirement.  It records a
// link; it never rewrites the historical reservation or its permit.
export function acknowledgeIntent(store,person,at,input) {
  shape(input,['order','reservation','reason']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  ensure(work.closed_at===null&&at<work.due,'STATE','工单已关闭或已到期');
  const current=activeIntentOrNull(store,work.id);
  ensure(current,'STATE','工单意向尚未核准');
  ensure(!acknowledgedIntent(store,work.id,current.revision),'STATE','当前意向已经得到承认');
  const reservationId=code(input.reservation,'预约');
  const candidate=priorDeliveries(store,work.id,current.revision).find(row=>row.reservation===reservationId);
  ensure(candidate,'STATE','旧交付尚未形成已复核的真实结果');
  ensure(authorizationClear(candidate),'CONFLICT','原凭单实际据何许可签出不能确定');
  ensure(deliverySatisfies(current,deliveryOf(candidate)),'CONFLICT','旧交付的产品、用途或数量不满足当前意向');
  ensureIndependent(store,person,work);
  ensureChangeIndependent(store,person,current.proposed_by);
  ensure(organization(store,candidate.reviewed_by)!==person.organization,'DENIED','承认须独立于原结果复核人');
  const reason=smallText(input.reason,'承认依据',256);
  store.change(`INSERT INTO acknowledgements(order_id,intent_revision,reservation,acknowledged_by,acknowledged_at,reason)
                VALUES(?,?,?,?,?,?)`,work.id,current.revision,candidate.reservation,person.id,at,reason);
  event(store,person,at,'acknowledge-intent',work.id,
    {revision:current.revision,reservation:candidate.reservation,reason});
  return intentStatus(store,person,at,{order:work.id});
}

export function intentStatus(store,person,at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const current=activeIntentOrNull(store,work.id);
  const pending=intentSnapshot(pendingIntent(store,work.id));
  if (!current) {
    return {
      order:work.id,zone:work.zone,due:work.due,closed:work.closed_at!==null,
      currentIntent:null,pendingIntent:pending,acknowledged:null,
      permitted:{reserve:false,issue:false},action:'none',waiting:[],candidates:[],
      reasons:[work.closed_at===null?'order-awaiting-review':'order-closed'],
    };
  }
  const acknowledgement=acknowledgedIntent(store,work.id,current.revision);
  // A current-intent attempt still being worked is not "waiting for the
  // original permit fact": it is the ordinary in-flight reservation.  Only
  // stale attempts that still owe a terminal fact block a new promise.
  const attempts=unresolvedAttempts(store,work.id,at);
  const blocking=attempts.filter(row=>row.intent_revision!==current.revision);
  const inFlight=attempts.filter(row=>row.intent_revision===current.revision);
  const completedCurrent=store.get(
    "SELECT COUNT(*) AS total FROM reservations WHERE order_id=? AND intent_revision=? AND state='completed'",
    work.id,current.revision,
  ).total;
  const candidates=priorDeliveries(store,work.id,current.revision).map(row=>{
    const delivery=deliveryOf(row);
    const clear=authorizationClear(row);
    const matches=clear&&deliverySatisfies(current,delivery);
    return {
      reservation:row.reservation,intentRevision:row.intent_revision,...delivery,
      acknowledged:row.reservation===acknowledgement?.reservation,
      matches,
      reason:matches?'covers-intent':clear?'different-product-purpose-or-quantity':
        'original-authorization-unclear',
    };
  });
  const satisfying=candidates.filter(row=>row.matches&&!row.acknowledged);
  const open=work.closed_at===null&&at<work.due;
  const reasons=[];
  if (!open) reasons.push(work.closed_at===null?'order-expired':'order-closed');
  if (pending) reasons.push('intent-awaiting-review');
  if (acknowledgement) reasons.push('intent-satisfied-by-old-delivery');
  if (blocking.length) reasons.push('awaiting-original-result');
  if (inFlight.length) reasons.push('attempt-in-progress');
  if (completedCurrent) reasons.push('intent-already-completed');
  if (satisfying.length) reasons.push('earlier-delivery-needs-acknowledgement');
  // Until a change is confirmed the current intent still governs, so work may
  // continue under it; a confirmed change invalidates what it leaves behind.
  const reserve=open&&!acknowledgement&&!blocking.length&&!inFlight.length&&
    !completedCurrent&&!satisfying.length;
  const action=reserve?'reserve':blocking.length?'await-original-result':
    inFlight.length?'await-terminal-result':
    acknowledgement||completedCurrent?'none':!open?'none':
    satisfying.length?'acknowledge-earlier-delivery':'reserve';
  return {
    order:work.id,zone:work.zone,due:work.due,closed:work.closed_at!==null,
    currentIntent:intentSnapshot(current),pendingIntent:pending,
    acknowledged:acknowledgement?{
      revision:acknowledgement.intent_revision,reservation:acknowledgement.reservation,
      by:acknowledgement.acknowledged_by,at:acknowledgement.acknowledged_at,reason:acknowledgement.reason,
    }:null,
    permitted:{reserve,issue:reserve},
    action,
    waiting:blocking.map(row=>({...row,awaiting:'original-permit-result'})),
    inFlight:inFlight.map(row=>({id:row.id,state:row.state,reason:row.reason})),
    candidates,
    reasons:[...new Set(reasons)],
  };
}

export function intentHistory(store,person,_at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const intents=store.all('SELECT * FROM intents WHERE order_id=? ORDER BY revision',work.id);
  const acknowledgements=store.all('SELECT * FROM acknowledgements WHERE order_id=? ORDER BY intent_revision',work.id);
  return {
    order:work.id,current:work.intent_revision,
    intents:intents.map(intentSnapshot),
    acknowledgements:acknowledgements.map(row=>({
      revision:row.intent_revision,reservation:row.reservation,
      by:row.acknowledged_by,at:row.acknowledged_at,reason:row.reason,
    })),
  };
}
