import assert from 'node:assert/strict';
import { createSystem } from '../src/system.js';

const system = createSystem();
system.prepareInitialCollision();
system.shortenSpExclusivityToBeforeEvening();
const after = system.roleExport('desk').workOrders.find(order => order.id === 'WO-SP-1219');
const round = after.rounds.at(-1);
const observed = new Map(round.evaluation.screeningDecisions.map(context => [context.screeningId, context.decision]));
assert.equal(observed.get('SCR-A-SP-PM'), 'PAUSE');
assert.equal(observed.get('SCR-A-SP-EVE'), 'PLAYABLE');
console.log('The noon hold survives the shorter window and the evening screening becomes playable.');
