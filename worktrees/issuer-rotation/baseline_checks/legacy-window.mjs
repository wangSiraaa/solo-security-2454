import assert from 'node:assert/strict';
import { createTrustRotationDemo } from '../src/trustRotation.js';

// 随仓小测（窗口）：哪段允许启播。
// 早已承诺的离线节目：旧票覆盖该节目，但只有落在交接暂保界限内的早期场可由旧验证关系支持；
// 某晚的新票只能等新机构。历史场只作“当年确有批准”的核验，不产生播放授权。
const demo = createTrustRotationDemo();
const booth = demo.createKiosk({ boothId: 'BOOTH-WINDOW', displayName: '窗口小测台' });
const round = booth.evaluateAll({ trigger: 'BASELINE_LEGACY_WINDOW' });
const observed = new Map(round.evaluations.map((d) => [d.screeningId, d]));

assert.equal(observed.get('SCR-HB-PAST').verdict, 'VERIFIED');
assert.equal(observed.get('SCR-HB-PAST').decision, 'HISTORICAL_ONLY_NO_PLAY_GRANT');

assert.equal(observed.get('SCR-HB-EARLY').decision, 'PLAY');
assert.equal(observed.get('SCR-HB-EARLY').reasonCode, 'OK_LEGACY_SCOPE_RETAINED');
assert.ok(observed.get('SCR-HB-EARLY').handoffCitation.startsWith('HND-2026-12-01@'));

// 晚场超出旧验证关系截止时限（12-12 18:00），旧票不能启播。
const oldTicketOnLate = booth.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-LATE', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(oldTicketOnLate.decision, 'PAUSE');
assert.equal(oldTicketOnLate.reasonCode, 'FAIL_LEGACY_SCREENING_AFTER_CUTOFF');

// 同一晚场用新机构在合法窗口出具的票即可启播。
assert.equal(observed.get('SCR-HB-LATE').decision, 'PLAY');
assert.equal(observed.get('SCR-HB-LATE').reasonCode, 'OK_CURRENT_ISSUER_PERMIT');

// 交接范围只改可信记录、不动凭单：收窄截止到 12-11 后，早期场立刻变为暂停。
const beforePermit = structuredClone(demo._permitById('PERM-HB-ALPHA-V1'));
demo.narrowHandoffScope();
booth.acceptHandoffRecord(demo.currentHandoff());
const narrowed = booth.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-EARLY', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(narrowed.decision, 'PAUSE');
assert.equal(narrowed.reasonCode, 'FAIL_LEGACY_SCREENING_AFTER_CUTOFF');
assert.deepEqual(demo._permitById('PERM-HB-ALPHA-V1'), beforePermit, '凭单自始至终未被修改');

// 历史事实不受范围收窄影响。
const history = booth.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-PAST', mode: 'HISTORICAL_FACT',
});
assert.equal(history.verdict, 'VERIFIED');

console.log('Legacy window keeps the promised early show playable, blocks the late show on the old ticket, and never changes the historical fact.');
