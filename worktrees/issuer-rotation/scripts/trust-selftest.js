import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTrustRotationDemo, verifyHandoffRecord, CLOCK } from '../src/trustRotation.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'exports', 'trust-rotation');
await mkdir(outDir, { recursive: true });
const writeJson = async (name, value) => writeFile(join(outDir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');

const demo = createTrustRotationDemo();
const log = (label, value) => {
  console.log(`\n== ${label} ==`);
  if (value) console.log(JSON.stringify(value, null, 2));
};

// ---------- 0. 交接可信记录本身可引用：散列 + 双机构会签 ----------
const handoffV1 = demo.currentHandoff();
const v1Check = verifyHandoffRecord(handoffV1, demo.issuers.map((x) => ({
  issuerId: x.issuerId, windowStart: x.windowStart, windowEnd: x.windowEnd, status: x.status, publicKeyPem: x.publicKeyPem,
})));
assert.equal(v1Check.ok, true);
assert.ok(handoffV1.coSignatures.some((s) => s.issuerId === 'ISS-ALPHA'));
assert.ok(handoffV1.coSignatures.some((s) => s.issuerId === 'ISS-BETA'));
assert.equal(handoffV1.legacyPlaybackScope.mode, 'SCOPED_RETENTION');

// ---------- 1. 一号台：接收两张合法窗口凭单，断网全量核验 ----------
const booth1 = demo.createKiosk({ boothId: 'BOOTH-1', displayName: '一号放映台（接受交接记录）' });
const round1 = booth1.evaluateAll({ trigger: 'FULL_LOCAL_EVALUATION_OFFLINE' });
const decisions1 = new Map(round1.evaluations.map((d) => [d.screeningId, d]));

// 过去场次：旧票证明历史事实（不是当场播放授权）。
assert.equal(decisions1.get('SCR-HB-PAST').verdict, 'VERIFIED');
assert.equal(decisions1.get('SCR-HB-PAST').decision, 'HISTORICAL_ONLY_NO_PLAY_GRANT');
assert.equal(decisions1.get('SCR-HB-PAST').reasonCode, 'OK_HISTORICAL_APPROVAL_VERIFIED');

// 早已承诺的早期场：旧机构已退休，但落在交接暂保范围内，仍可播。
assert.equal(decisions1.get('SCR-HB-EARLY').decision, 'PLAY');
assert.equal(decisions1.get('SCR-HB-EARLY').reasonCode, 'OK_LEGACY_SCOPE_RETAINED');

// 当晚新场：旧票按范围不能覆盖，新机构票核准。
assert.equal(decisions1.get('SCR-HB-LATE').decision, 'PLAY');
assert.equal(decisions1.get('SCR-HB-LATE').reasonCode, 'OK_CURRENT_ISSUER_PERMIT');

// 节目订正后 V2 场：新机构 V2 票核准。
assert.equal(decisions1.get('SCR-HB-CORRECTED').decision, 'PLAY');
assert.equal(decisions1.get('SCR-HB-CORRECTED').reasonCode, 'OK_CURRENT_ISSUER_PERMIT');

// 模拟放映状态确实落地。
const states1 = new Map(booth1.dayProgram.map((s) => [s.screeningId, s.state]));
assert.equal(states1.get('SCR-HB-EARLY'), 'PLAYABLE');
assert.equal(states1.get('SCR-HB-LATE'), 'PLAYABLE');
assert.equal(states1.get('SCR-HB-CORRECTED'), 'PLAYABLE');
assert.equal(states1.get('SCR-HB-PAST'), 'ARCHIVED_VERIFIED');

// 每条决定都由放映台本机签回，且可验证。
for (const d of round1.evaluations) assert.equal(booth1.verifyBoothSignature(d), true);
// 签回体被改动后验签失败。
const tampered = structuredClone(round1.evaluations[0]);
tampered.decision = 'PLAY';
assert.equal(booth1.verifyBoothSignature(tampered), false);

log('一号台首轮', round1.summary);

// ---------- 2. 同一真实入口、两张各自合法窗口凭单：旧事实 vs 新批准 ----------
const oldFact = booth1.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-PAST', mode: 'HISTORICAL_FACT',
});
assert.equal(oldFact.verdict, 'VERIFIED');
const newGrant = booth1.verify({
  permitId: 'PERM-HB-BETA-V1-LATE', screeningId: 'SCR-HB-LATE', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(newGrant.verdict, 'APPROVED');

// 旧票拿去申请新场当场播放：越界暂停。
const oldOnLate = booth1.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-LATE', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(oldOnLate.decision, 'PAUSE');
assert.equal(oldOnLate.reasonCode, 'FAIL_LEGACY_SCREENING_AFTER_CUTOFF');

// 节目订正后，旧机构 V1 票不能核准 V2 当前放映。
const oldOnV2 = booth1.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-CORRECTED', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(oldOnV2.decision, 'PAUSE');
assert.equal(oldOnV2.reasonCode, 'FAIL_EDITION_NOT_COVERED');

log('旧票核晚场（应暂停）', { reasonCode: oldOnLate.reasonCode });
log('旧票核订正版（应暂停）', { reasonCode: oldOnV2.reasonCode });

// ---------- 3. 反事实一：只改变可信交接范围，凭单未改也要改当场放映 ----------
const narrowed = demo.narrowHandoffScope();
assert.equal(narrowed.version, 2);
assert.equal(narrowed.legacyPlaybackScope.lastLegacyScreeningEnd, CLOCK.legacyCutoffNarrowed);
// 凭单内容一字未改。
assert.equal(demo._permitById('PERM-HB-ALPHA-V1').signature.value, demo.permits.find((p) => p.permitId === 'PERM-HB-ALPHA-V1').signature.value);

booth1.acceptHandoffRecord(narrowed);
const round2 = booth1.replayWorkOrder({});
const earlyAfterNarrow = round2.evaluations.find((d) => d.screeningId === 'SCR-HB-EARLY');
assert.equal(earlyAfterNarrow.decision, 'PAUSE');
assert.equal(earlyAfterNarrow.reasonCode, 'FAIL_LEGACY_SCREENING_AFTER_CUTOFF');
assert.equal(booth1.dayProgram.find((s) => s.screeningId === 'SCR-HB-EARLY').state, 'PAUSED');

// 历史结论不受交接范围收窄影响。
const oldFactAfterNarrow = booth1.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-PAST', mode: 'HISTORICAL_FACT',
});
assert.equal(oldFactAfterNarrow.verdict, 'VERIFIED');
// 新机构票的当场播放也不受影响。
const lateStillPlayable = round2.evaluations.find((d) => d.screeningId === 'SCR-HB-LATE');
assert.equal(lateStillPlayable.decision, 'PLAY');

log('反事实一：收窄交接范围后复办', round2.summary);

// ---------- 4. 复办不丢原工单：同一工单追加轮次，首轮决定仍在 ----------
const wo = booth1.workOrders[0];
assert.equal(wo.id, 'WO-CINE-HB-01');
assert.equal(wo.rounds.length, 2);
assert.equal(wo.rounds[0].round, 1);
assert.deepEqual(wo.rounds[0].summary.playable.sort(), ['SCR-HB-CORRECTED', 'SCR-HB-EARLY', 'SCR-HB-LATE']);
assert.deepEqual(wo.rounds[0].summary.historicalVerified, ['SCR-HB-PAST']);
assert.equal(wo.rounds[1].trigger, 'REPLAY_ORIGINAL_WORK_ORDER');
assert.deepEqual(wo.rounds[1].summary.paused, ['SCR-HB-EARLY']);

// ---------- 5. 反事实二：同样合法交接，只改放映台本地可信记录，结果不同 ----------
// 5a. 二号台本地不接受交接记录：旧票历史仍可验，暂保场当场暂停。
const booth2 = demo.createKiosk({ boothId: 'BOOTH-2', displayName: '二号放映台（本地不接受交接记录）', acceptHandoff: false });
assert.equal(booth2.localTrust.acceptedHandoffIds.length, 0);
const roundB2 = booth2.evaluateAll({ trigger: 'FULL_LOCAL_EVALUATION_OFFLINE' });
const b2 = new Map(roundB2.evaluations.map((d) => [d.screeningId, d]));
assert.equal(b2.get('SCR-HB-PAST').verdict, 'VERIFIED', '历史事实不依赖交接记录');
assert.equal(b2.get('SCR-HB-EARLY').decision, 'PAUSE');
assert.equal(b2.get('SCR-HB-EARLY').reasonCode, 'FAIL_LEGACY_HANDOFF_NOT_ACCEPTED_LOCALLY');
assert.equal(b2.get('SCR-HB-LATE').decision, 'PLAY', '新机构票不依赖交接记录');
assert.equal(booth2.dayProgram.find((s) => s.screeningId === 'SCR-HB-EARLY').state, 'PAUSED');

// 5b. 三号台本地根本没有旧签发根：旧票连历史都无法建立信任链；新票照常。
const booth3 = demo.createKiosk({
  boothId: 'BOOTH-3', displayName: '三号放映台（本地未装旧签发根）', includeAlphaAnchor: false,
});
const b3early = booth3.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-EARLY', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(b3early.verdict, 'REJECTED');
assert.equal(b3early.reasonCode, 'FAIL_UNKNOWN_TRUST_ANCHOR');
const b3history = booth3.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-PAST', mode: 'HISTORICAL_FACT',
});
assert.equal(b3history.reasonCode, 'FAIL_UNKNOWN_TRUST_ANCHOR');
const b3late = booth3.verify({
  permitId: 'PERM-HB-BETA-V1-LATE', screeningId: 'SCR-HB-LATE', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(b3late.decision, 'PLAY');

log('反事实二：二号台暂保场', { reasonCode: b2.get('SCR-HB-EARLY').reasonCode });
log('反事实二：三号台无旧根', { reasonCode: b3early.reasonCode });

// ---------- 6. 负例：篡改、窗口外、不在本地排期 ----------
const alphaPermit = demo._permitById('PERM-HB-ALPHA-V1');
const tamperedPermit = structuredClone(alphaPermit);
tamperedPermit.authorizedScreeningIds.push('SCR-HB-LATE');
// 探针台：通过测试注入口收下一张内容被改过、签名未重算的附档。
const probe = demo.createKiosk({ boothId: 'BOOTH-PROBE', displayName: '探针台' });
probe.receivedPermitIds.push('PERM-TAMPERED');
const forgedEntry = structuredClone(tamperedPermit);
forgedEntry.permitId = 'PERM-TAMPERED';
demo._registerExternalPermit(forgedEntry);
const tamperDecision = probe.verify({
  permitId: 'PERM-TAMPERED', screeningId: 'SCR-HB-EARLY', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(tamperDecision.reasonCode, 'FAIL_SIGNATURE_INVALID');

// 窗口外旧票：12/02 仍由旧机构签发（已退休）。
const lateAlpha = demo.issuePermit('ISS-ALPHA', {
  permitId: 'PERM-HB-ALPHA-LATE-FORGED', programId: 'HB', edition: 'V1', editionLocked: true,
  territoryId: 'TERR-LZ', issuedAt: '2026-12-02T08:00:00+08:00',
  committedBookingAt: CLOCK.bookingCommitmentAt, authorizedScreeningIds: ['SCR-HB-EARLY'],
  scopeStatement: '退休后违规出具。',
});
probe.receivedPermitIds.push(lateAlpha.permitId);
const outOfWindow = probe.verify({
  permitId: lateAlpha.permitId, screeningId: 'SCR-HB-EARLY', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(outOfWindow.reasonCode, 'FAIL_ISSUED_OUTSIDE_VALID_WINDOW');

const notInProgram = probe.verify({
  permitId: 'PERM-HB-BETA-V1-LATE', screeningId: 'SCR-NO-SUCH', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(notInProgram.reasonCode, 'FAIL_NOT_IN_LOCAL_PROGRAM');

// 交接可信记录被本地篡改：散列复算失败，旧关系不得用于当场播放。
const tamperedHandoffKiosk = demo.createKiosk({ boothId: 'BOOTH-TAMPER-HND', displayName: '交接记录被改的台' });
const stored = tamperedHandoffKiosk.localTrust.handoffRecords[0];
stored.legacyPlaybackScope.lastLegacyScreeningEnd = '2027-01-01T00:00:00+08:00';
const handoffTamper = tamperedHandoffKiosk.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-EARLY', mode: 'PLAYBACK_AUTHORIZATION',
});
assert.equal(handoffTamper.reasonCode, 'FAIL_HANDOFF_RECORD_TAMPERED');
assert.equal(handoffTamper.decision, 'PAUSE');
// 同一张旧票的历史核验不依赖交接记录，仍然成立。
const historyDespiteHandoff = tamperedHandoffKiosk.verify({
  permitId: 'PERM-HB-ALPHA-V1', screeningId: 'SCR-HB-PAST', mode: 'HISTORICAL_FACT',
});
assert.equal(historyDespiteHandoff.verdict, 'VERIFIED');

log('负例', {
  tampered: tamperDecision.reasonCode,
  outOfWindow: outOfWindow.reasonCode,
  notInProgram: notInProgram.reasonCode,
  handoffTampered: handoffTamper.reasonCode,
});

// ---------- 7. 断网可核往事、履行既有承诺：全部决定离线完成 ----------
for (const d of [...round1.evaluations, ...round2.evaluations, ...roundB2.evaluations]) {
  assert.equal(d.offline, true);
}

// ---------- 8. 岗位导出边界：私钥不出岗，台间互不可见本地配置 ----------
const govExport = demo.exportGovernance();
const kioskExport = booth1.exportRole();
const govText = JSON.stringify(govExport);
assert.ok(!govText.includes('privateKey'), '馆方导出不得含私钥');
assert.ok(!govText.includes('PRIVATE KEY'), '馆方导出不得含 PEM 私钥');
assert.ok(!govText.includes('decisionLog'), '馆方导出台账不含放映台签回决定');
assert.ok(!govText.includes('PLAYABLE'), '馆方导出台账不含放映台当场可播状态');
assert.ok(!govText.includes('dayProgram'), '馆方导出台账不含放映台本地排期');
const kioskText = JSON.stringify(kioskExport);
assert.ok(!kioskText.includes('privateKey') && !kioskText.includes('PRIVATE KEY'), '放映台导出不得含任何私钥');
assert.ok(!kioskText.includes('keyPair'), '放映台导出不得含本机密钥对对象');
// 二号台不接受交接的事实不出现在一号台导出中。
assert.equal(kioskText.includes('FAIL_LEGACY_HANDOFF_NOT_ACCEPTED_LOCALLY'), false);
// 馆方导出含规则文本与版本史，可被引用。
assert.ok(govExport.handoffRecords.length === 2);
assert.ok(govExport.policyText.historicalRule.includes('永久可核验'));
assert.equal(verifyHandoffRecord(govExport.handoffRecords[1], govExport.issuers).ok, true);

// 两类凭件各能改变的放映动作，落到规则字段。
const authorityMatrix = {
  legacyPermit: {
    permitId: 'PERM-HB-ALPHA-V1',
    canDo: ['HISTORICAL_FACT 永久核验为当年批准', '在交接暂保界限内 PLAY 早期承诺场'],
    cannotDo: ['授权交接后新承诺', '授权超出截止时限的晚场', '核准节目订正后的新版次放映'],
  },
  currentPermit: {
    permitId: 'PERM-HB-BETA-V1-LATE / PERM-HB-BETA-V2',
    canDo: ['授权窗口内当前场次播放（含晚场与订正版 V2）', '作为同案新批准进入新验证关系'],
    cannotDo: ['改变旧票的历史事实结论', '追溯重写旧工单首轮决定'],
  },
};

const summary = {
  ok: true,
  chosenPath: 'A_SCOPED_RETENTION',
  handoffCitationV1: verifyHandoffRecord(handoffV1, govExport.issuers).citation,
  twoPermitsSameCase: {
    legacy: { permitId: 'PERM-HB-ALPHA-V1', issuedAt: '2026-11-15T11:00:00+08:00', issuer: 'ISS-ALPHA' },
    current: { permitId: 'PERM-HB-BETA-V1-LATE', issuedAt: '2026-12-05T10:30:00+08:00', issuer: 'ISS-BETA' },
  },
  counterfactual1ScopeOnly: {
    unchangedPermit: 'PERM-HB-ALPHA-V1',
    changedHandoff: 'HND-2026-12-01 v1 -> v2（截止 12-12 18:00 收窄到 12-11 23:59）',
    earlyScreening: { before: 'PLAY', after: 'PAUSE' },
    historicalFact: '保持 VERIFIED',
  },
  counterfactual2LocalTrustOnly: {
    booth2: { early: 'PAUSE', reasonCode: 'FAIL_LEGACY_HANDOFF_NOT_ACCEPTED_LOCALLY', history: 'VERIFIED' },
    booth3: { early: 'REJECTED', reasonCode: 'FAIL_UNKNOWN_TRUST_ANCHOR', newIssuerLate: 'PLAY' },
  },
  workOrderReplay: {
    id: 'WO-CINE-HB-01', rounds: wo.rounds.length,
    firstRoundPreserved: wo.rounds[0].summary, secondRound: wo.rounds[1].summary,
  },
  authorityMatrix,
  negativeCases: [
    'FAIL_SIGNATURE_INVALID（附档篡改）',
    'FAIL_ISSUED_OUTSIDE_VALID_WINDOW（退休后旧机构出票）',
    'FAIL_NOT_IN_LOCAL_PROGRAM（无本地当天许可）',
    'FAIL_EDITION_NOT_COVERED（旧票核 V2 订正版）',
    'FAIL_HANDOFF_RECORD_TAMPERED（本地交接记录被改，散列复算失败）',
  ],
};

await writeJson('governance.json', govExport);
await writeJson('booth-1.json', booth1.exportRole());
await writeJson('booth-2.json', booth2.exportRole());
await writeJson('summary.json', summary);

console.log('\n' + JSON.stringify(summary, null, 2));
console.log('\n信任交接自检通过：旧票核往事、范围暂保旧承诺、新票管新场、两类反事实、负例与复办留痕均符合预期。');
