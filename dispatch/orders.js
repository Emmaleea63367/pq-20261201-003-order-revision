import { choice, code, ensure, integer, required, shape } from '../core/input.js';
import { actor,requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { products,purposes } from './intent-policy.js';

export function order(store,id) {
  return required(store.get('SELECT * FROM orders WHERE id=?',code(id,'工单')),'工单');
}

export function availableOrder(store,id,at) {
  const value=order(store,id);
  ensure(value.closed_at===null&&value.confirmed_at!==null&&at<value.due,'STATE','工单未确认、已关闭或已到期');
  const confirm=actor(store,value.confirmed_by,['inspector']);
  requireZone(confirm,value.zone);
  return value;
}

export function orderIntent(store,id) {
  const value=order(store,id);
  return required(store.get(
    `SELECT * FROM intents WHERE order_id=? AND revision=? AND confirmed_at IS NOT NULL
      AND withdrawn_at IS NULL AND superseded_at IS NULL`,value.id,value.intent_revision,
  ),'工单当前意向');
}

export function openOrder(store,person,at,input) {
  shape(input,['id','zone','product','quantity','purpose','due']);
  const id=code(input.id,'工单');
  const zone=code(input.zone,'库区');
  requireZone(person,zone);
  const product=choice(input.product,products,'模拟品类');
  const purpose=choice(input.purpose,purposes,'业务用途');
  const quantity=integer(input.quantity,'模拟数量',1,10_000);
  const due=integer(input.due,'截止时间',at+1);
  ensure(!store.get('SELECT 1 FROM orders WHERE id=?',id),'CONFLICT','工单号已登记');
  store.change(`INSERT INTO orders(id,zone,product,quantity,purpose,due,opened_at,opened_by,intent_revision)
                VALUES(?,?,?,?,?,?,?,?,1)`,id,zone,product,quantity,purpose,due,at,person.id);
  store.change(`INSERT INTO intents(order_id,revision,product,quantity,purpose,reason,proposed_by,proposed_at,confirmed_by,confirmed_at)
                VALUES(?,1,?,?,?,?,?,?,NULL,NULL)`,id,product,quantity,purpose,'initial-request',person.id,at);
  event(store,person,at,'open-order',id,{zone,product,quantity,purpose});
  return order(store,id);
}

export function confirmOrder(store,person,at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const author=required(store.get('SELECT organization FROM operators WHERE id=?',work.opened_by),'开单人');
  ensure(author.organization!==person.organization,'DENIED','复核人须为独立组织');
  ensure(work.confirmed_at===null&&work.closed_at===null&&at<work.due,'STATE','工单当前不可确认');
  ensure(store.change('UPDATE intents SET confirmed_by=?,confirmed_at=? WHERE order_id=? AND revision=1 AND confirmed_at IS NULL',
    person.id,at,work.id).changes===1,'STATE','初始意向已被处理');
  store.change('UPDATE orders SET confirmed_at=?,confirmed_by=? WHERE id=?',at,person.id,work.id);
  event(store,person,at,'confirm-order',work.id);
  return order(store,work.id);
}
