import assert from 'node:assert/strict';
import { createSystem } from '../src/system.js';

const system = createSystem();
system.prepareInitialCollision();
const before = system.roleExport('desk').workOrders.find(order => order.id === 'WO-HB-1212');
assert.equal(before.status, 'PAUSED');
assert.deepEqual(before.targetScreeningIds, ['SCR-B-HB']);

const {workOrder} = system.runCorrectionAndReplayHb();
assert.equal(workOrder.id, before.id);
assert.equal(workOrder.status, 'LIFTED_DIFFERENT_CUT');
assert.equal(workOrder.rounds.at(-1).reasonCode, 'DIFFERENT_CUT');
assert.ok(workOrder.rounds.length > before.rounds.length);
console.log('Edition correction releases the one blocked screening and preserves the earlier work order.');
