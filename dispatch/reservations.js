import { code, ensure, integer, required, shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation, publicTrust, stationTrust } from '../terminal/profiles.js';
import { availableOrder,orderIntent } from './orders.js';
import { activeIntentOrNull,acknowledgedIntent,unacknowledgedSatisfyingDelivery,unresolvedAttempts } from './intent.js';

export const activeStates=['held','dispatched','observed','review','completed'];

export function reservation(store,id) {
  return required(store.get('SELECT * FROM reservations WHERE id=?',code(id,'预约')),'预约');
}

export function occupied(store,station,at) {
  const row=store.get(
    `SELECT COALESCE(SUM(units),0) AS total FROM reservations WHERE station=?
     AND ((state='held' AND expires>?) OR state IN ('dispatched','observed','review'))`,station,at,
  );
  return row.total;
}

export function transition(store,person,at,row,state,why) {
  const result=store.change(
    'UPDATE reservations SET state=?,reason=?,changed_at=? WHERE id=? AND state=?',
    state,why,at,row.id,row.state,
  );
  ensure(result.changes===1,'STATE','预约已被处理');
  event(store,person,at,'reservation-state',row.id,{from:row.state,state,reason:why});
}

export function expireHeld(store,person,at,filter,args) {
  const expired=store.all("SELECT * FROM reservations WHERE state='held' AND expires<=? AND ("+filter+")",at,...args);
  for (const row of expired) transition(store,person,at,row,'released','hold-expired');
}

// A reservation may only be opened against the current, independently
// confirmed intent, and only while no earlier attempt still owes a result.
export function ensureReservable(store,work,at) {
  const intent=activeIntentOrNull(store,work.id);
  ensure(intent,'STATE','工单意向尚未核准');
  ensure(intent.revision===work.intent_revision,'STATE','工单意向已改变');
  ensure(!acknowledgedIntent(store,work.id,intent.revision),'CONFLICT','当前意向已由旧交付完成');
  ensure(!store.get(
    "SELECT 1 FROM reservations WHERE order_id=? AND intent_revision=? AND state='completed'",
    work.id,intent.revision,
  ),'CONFLICT','当前意向已经完成');
  ensure(!unacknowledgedSatisfyingDelivery(store,work.id,intent.revision),'CONFLICT','旧交付尚待独立承认');
  ensure(!unresolvedAttempts(store,work.id,at).length,'CONFLICT','旧凭单事实尚未查清');
  return intent;
}

export function allocationOptions(store,person,at,input) {
  shape(input,['order']);
  const work=availableOrder(store,input.order,at);
  requireZone(person,work.zone);
  const intent=orderIntent(store,work.id);
  const rows=store.all('SELECT * FROM stations WHERE zone=? ORDER BY id',work.zone);
  return rows.map(station=>{
    const trust=stationTrust(store,station,at);
    const remaining=station.capacity-occupied(store,station.id,at);
    return {...publicTrust(station,trust),remaining,eligible:trust.trusted&&remaining>=intent.quantity};
  });
}

export function reserve(store,person,at,input) {
  shape(input,['id','order','station','expires']);
  const id=code(input.id,'预约');
  const work=availableOrder(store,input.order,at);
  const station=getStation(store,input.station);
  requireZone(person,work.zone);
  ensure(station.zone===work.zone,'DENIED','站点与工单不在同一区域');
  ensure(!store.get('SELECT 1 FROM reservations WHERE id=?',id),'CONFLICT','预约号已登记');
  expireHeld(store,person,at,'order_id=? OR station=?',[work.id,station.id]);
  const trust=stationTrust(store,station,at);
  ensure(trust.trusted,'TRUST','站点尚无可用合规证据');
  const intent=ensureReservable(store,work,at);
  const expires=integer(input.expires,'预约到期',at+1,Math.min(work.due,trust.observation.sensed_at+trust.profile.max_age));
  ensure(station.capacity-occupied(store,station.id,at)>=intent.quantity,'CAPACITY','站点名额不足');
  store.change(`INSERT INTO reservations(id,order_id,intent_revision,station,profile,profile_revision,counter,units,
    reserved_at,expires,state,changed_at) VALUES(?,?,?,?,?,?,?,?,?,?,'held',?)`,id,work.id,intent.revision,
    station.id,trust.profile.id,trust.profile.revision,trust.observation.counter,intent.quantity,at,expires,at);
  event(store,person,at,'reserve',id,{order:work.id,intent:intent.revision,station:station.id,units:intent.quantity});
  return reservation(store,id);
}

export function cancelHeld(store,person,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  requireZone(person,getStation(store,row.station).zone);
  ensure(row.state==='held','STATE','已下发或有未知执行的预约不能直接取消');
  transition(store,person,at,row,'released','operator-cancelled');
  return reservation(store,row.id);
}
