import assert from 'node:assert/strict';
import { createTrustRotationDemo } from '../src/trustRotation.js';

// 随仓小测（复办）：范围收窄后复办同案工单，验证复办只追加轮次，不会丢失原工单和首轮决定。
const demo = createTrustRotationDemo();
const booth = demo.createKiosk({ boothId: 'BOOTH-REPLAY', displayName: '复办小测台' });

const first = booth.evaluateAll({ trigger: 'BASELINE_FIRST_ROUND' });
const workOrderId = booth.workOrders[0].id;
assert.equal(workOrderId, 'WO-CINE-HB-01');
assert.equal(booth.workOrders.length, 1);
assert.deepEqual(first.summary.playable.sort(), ['SCR-HB-CORRECTED', 'SCR-HB-EARLY', 'SCR-HB-LATE']);
assert.deepEqual(first.summary.historicalVerified, ['SCR-HB-PAST']);
const firstRoundSnapshot = structuredClone(booth.workOrders[0].rounds[0]);

// 馆方收窄交接范围，放映台同步新可信记录后复办原工单。
demo.narrowHandoffScope();
booth.acceptHandoffRecord(demo.currentHandoff());
const second = booth.replayWorkOrder({});

// 仍是同一个工单、同一条记录，只是多了一轮。
assert.equal(booth.workOrders.length, 1);
assert.equal(booth.workOrders[0].id, workOrderId);
assert.equal(booth.workOrders[0].rounds.length, 2);
assert.equal(second.round, 2);
assert.equal(second.trigger, 'REPLAY_ORIGINAL_WORK_ORDER');

// 首轮决定原样保留；第二轮反映新的可信交接范围。
assert.deepEqual(booth.workOrders[0].rounds[0], firstRoundSnapshot);
assert.deepEqual(booth.workOrders[0].rounds[0].summary.playable.sort(), ['SCR-HB-CORRECTED', 'SCR-HB-EARLY', 'SCR-HB-LATE']);
assert.deepEqual(second.summary.paused, ['SCR-HB-EARLY']);
assert.deepEqual(second.summary.historicalVerified, ['SCR-HB-PAST']);

// 模拟放映状态确实随复办改写。
assert.equal(booth.dayProgram.find((s) => s.screeningId === 'SCR-HB-EARLY').state, 'PAUSED');
assert.equal(booth.dayProgram.find((s) => s.screeningId === 'SCR-HB-LATE').state, 'PLAYABLE');

// 再复办一次：三轮同号，历史轮次都还在。
booth.replayWorkOrder({});
assert.equal(booth.workOrders[0].rounds.length, 3);
assert.equal(booth.workOrders[0].rounds[0].round, 1);
assert.equal(booth.workOrders[0].rounds[2].round, 3);

console.log('Replaying the same work order appends rounds and preserves every earlier decision on the original order.');
