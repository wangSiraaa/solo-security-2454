import crypto from 'node:crypto';
import assert from 'node:assert/strict';

// 签发根更替与离线验凭子系统（零第三方依赖；Ed25519 真实签名）。
//
// 角色对照：
// - 馆方信任管理岗（governance）：持有签发机构密钥、签发窗口、交接可信记录与凭单台账；
// - 放映台验凭岗（kiosk/booth）：只持本地信任配置、随片附档收到的凭单和本地场次排期，
//   断网时在同一个真实入口区分“核验过去批准（HISTORICAL_FACT）”与“授权当场播放（PLAYBACK_AUTHORIZATION）”。
//
// 选择的路径：A 按范围暂保旧验证关系（SCOPED_RETENTION）。
// 另一条允许的路径 B（新机构连续确认 CONTINUOUS_CONFIRMATION）在交接记录中留档但不实施。

const t = (iso) => Date.parse(iso);
const sha256Text = (text) => crypto.createHash('sha256').update(text).digest('hex');
const sha256 = (value) => `sha256:${sha256Text(canonical(value))}`;

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

// 规范串：签名与散列都基于它，保证跨进程可复算。
export function canonical(value) {
  return JSON.stringify(sortKeys(value));
}

function newKeyPair() {
  return crypto.generateKeyPairSync('ed25519');
}

function signWith(privateKey, payload) {
  const key = privateKey?.privateKey ? privateKey.privateKey : privateKey;
  return crypto.sign(null, Buffer.from(canonical(payload)), key).toString('base64');
}

function verifyWith(publicKeyPem, payload, signatureB64) {
  try {
    return crypto.verify(
      null,
      Buffer.from(canonical(payload)),
      crypto.createPublicKey(publicKeyPem),
      Buffer.from(signatureB64, 'base64'),
    );
  } catch {
    return false;
  }
}

// 固定的虚构时间线，避免依赖墙钟，断言可复现。
export const CLOCK = {
  demoNow: '2026-12-12T12:00:00+08:00',
  alphaWindowStart: '2025-01-01T00:00:00+08:00',
  handoffEffectiveAt: '2026-12-01T00:00:00+08:00',
  betaWindowEnd: '2027-12-31T23:59:59+08:00',
  bookingCommitmentAt: '2026-11-10T09:00:00+08:00',
  legacyCutoff: '2026-12-12T18:00:00+08:00',
  legacyCutoffNarrowed: '2026-12-11T23:59:59+08:00',
};

export const REASON = {
  OK_HISTORICAL_APPROVAL_VERIFIED: '旧机构合法窗口内出具：过去批准事实核验通过（不授权当场播放）',
  OK_CURRENT_ISSUER_PERMIT: '当前有效签发机构凭单：当场播放授权成立',
  OK_LEGACY_SCOPE_RETAINED: '旧机构已退休，但交接范围暂保：符合全部准用界限，仍可支持该早期场次',
  FAIL_PERMIT_NOT_RECEIVED: '随片附档中没有这张凭单，放映台本地无件可验',
  FAIL_UNKNOWN_TRUST_ANCHOR: '本地信任配置不认识该签发根，无法建立签名链',
  FAIL_SIGNATURE_INVALID: '凭单内容与签名不符（附档可能被篡改）',
  FAIL_ISSUED_OUTSIDE_VALID_WINDOW: '签发时刻不在该机构合法签发窗口内',
  FAIL_NOT_IN_LOCAL_PROGRAM: '该场次不在放映台本地场次排期/当天许可中',
  FAIL_EDITION_NOT_COVERED: '节目订正后版本不同，旧凭单按版次锁定不能核准新放映',
  FAIL_SCREENING_NOT_IN_PERMIT_SCOPE: '该场次不在这张凭单列明的授权范围内',
  FAIL_HANDOFF_RECORD_TAMPERED: '本地交接可信记录散列或会签校验失败',
  FAIL_LEGACY_HANDOFF_NOT_ACCEPTED_LOCALLY: '放映台本地未接受该交接记录，旧验证关系不得用于当场播放',
  FAIL_LEGACY_PROGRAM_NOT_ELIGIBLE: '该节目不在交接记录允许暂保的节目范围内',
  FAIL_LEGACY_BOOKING_AFTER_HANDOFF: '该场次承诺时间晚于交接生效，不属于早已承诺的离线节目',
  FAIL_LEGACY_SCREENING_AFTER_CUTOFF: '场次超出交接记录允许的旧验证关系最后时限',
};

function unsignedPermitBody(permit) {
  const { signature, ...body } = permit;
  return body;
}

function handoffBody(record) {
  const { recordHash, coSignatures, ...body } = record;
  return body;
}

// 交接记录的可引用标识：记录号 + 内容散列前缀。
function citationOf(record) {
  return `${record.handoffId}@${record.recordHash.replace('sha256:', '').slice(0, 12)}`;
}

export function createTrustRotationDemo() {
  // ---------- 馆方信任管理岗：签发根与窗口 ----------
  const alphaPair = newKeyPair();
  const betaPair = newKeyPair();
  const issuers = [
    {
      issuerId: 'ISS-ALPHA',
      displayName: '旧签发机构（甲签发根）',
      windowStart: CLOCK.alphaWindowStart,
      windowEnd: CLOCK.handoffEffectiveAt,
      status: 'RETIRED',
      keyPair: alphaPair,
      publicKeyPem: alphaPair.publicKey.export({ type: 'spki', format: 'pem' }),
    },
    {
      issuerId: 'ISS-BETA',
      displayName: '新签发机构（乙签发根）',
      windowStart: CLOCK.handoffEffectiveAt,
      windowEnd: CLOCK.betaWindowEnd,
      status: 'ACTIVE',
      keyPair: betaPair,
      publicKeyPem: betaPair.publicKey.export({ type: 'spki', format: 'pem' }),
    },
  ];
  const issuerById = new Map(issuers.map((x) => [x.issuerId, x]));

  const policyText = {
    historicalRule: '凡在签发机构合法窗口内出具且签名有效的凭单，即使机构已退休，仍永久可核验为“当年确有批准”的历史事实；交接范围的收窄不改变历史结论。',
    retirementRule: `旧机构 ${CLOCK.handoffEffectiveAt} 起停止签发；该时刻之后出具的旧机构票据一律不合法。`,
    currentPlayRule: '当场播放只接受当前有效机构凭单，或符合交接记录全部准用界限的旧机构暂保范围。',
    chosenPath: 'A_SCOPED_RETENTION：按范围暂保旧验证关系。',
    rejectedAlternative: 'B_CONTINUOUS_CONFIRMATION：仅由新机构发布连续确认把原承诺带入新验证关系；本样例不实施，仅在交接记录留档。',
  };

  // ---------- 交接可信记录（含散列、双机构会签、版本留痕） ----------
  const handoffVersions = [];

  function buildHandoff(version, scopeOverride = null) {
    const scope = {
      mode: 'SCOPED_RETENTION',
      eligibleProgramIds: ['HB'],
      bookingCommitmentDeadline: CLOCK.handoffEffectiveAt,
      editionLocked: true,
      lastLegacyScreeningEnd: CLOCK.legacyCutoff,
      ...(scopeOverride || {}),
    };
    const body = {
      handoffId: 'HND-2026-12-01',
      version,
      oldIssuerId: 'ISS-ALPHA',
      newIssuerId: 'ISS-BETA',
      effectiveAt: CLOCK.handoffEffectiveAt,
      oldIssuerRetiredAt: CLOCK.handoffEffectiveAt,
      legacyHistoricalVerification: 'REMAINS_VALID_FOREVER',
      legacyPlaybackScope: scope,
      chosenPath: 'A_SCOPED_RETENTION',
      alternativeConsidered: 'B_CONTINUOUS_CONFIRMATION',
      policyText,
    };
    const record = { ...body, recordHash: sha256(body), coSignatures: [] };
    record.coSignatures = issuers.map((issuer) => ({
      issuerId: issuer.issuerId,
      alg: 'Ed25519',
      value: signWith(issuer.keyPair, handoffBody(record)),
    }));
    return record;
  }

  const initialHandoff = buildHandoff(1);
  handoffVersions.push(initialHandoff);

  function currentHandoff() {
    return handoffVersions.at(-1);
  }

  // ---------- 节目版次与订正台账 ----------
  const programEditions = [
    { programId: 'HB', edition: 'V1', title: '《雾港回声》4K 修复版', contentHash: 'sha256:clip-hb-v1' },
    { programId: 'HB', edition: 'V2', title: '《雾港回声》4K 修复版（节目订正 CR-2026-011 后）', contentHash: 'sha256:clip-hb-v2' },
  ];
  const corrections = [
    {
      id: 'CR-2026-011',
      at: '2026-12-06T10:00:00+08:00',
      programId: 'HB',
      fromEdition: 'V1',
      toEdition: 'V2',
      consequence: '订正后新增的当前放映不能靠旧机构核准；旧机构凭单按 V1 版次锁定。',
    },
  ];

  // ---------- 凭单签发 ----------
  const permits = [];

  function issuePermit(issuerId, body) {
    const issuer = issuerById.get(issuerId);
    assert(issuer, `未知签发机构 ${issuerId}`);
    const payload = {
      alg: 'Ed25519',
      caseId: 'WO-CINE-HB-01',
      ...body,
      issuerId,
    };
    const permit = {
      ...payload,
      signature: { alg: 'Ed25519', issuerId, value: signWith(issuer.keyPair, payload) },
    };
    permits.push(permit);
    return permit;
  }

  // 旧事实：旧机构在合法窗口（11/15，退休前）出具，覆盖早已承诺的 V1 早期场次。
  const alphaPermit = issuePermit('ISS-ALPHA', {
    permitId: 'PERM-HB-ALPHA-V1',
    programId: 'HB',
    edition: 'V1',
    editionLocked: true,
    territoryId: 'TERR-LZ',
    issuedAt: '2026-11-15T11:00:00+08:00',
    committedBookingAt: CLOCK.bookingCommitmentAt,
    // 旧票名义覆盖该节目全部早承诺 V1 场；晚场能否当场播放还要再过交接记录的截止界限。
    authorizedScreeningIds: ['SCR-HB-PAST', 'SCR-HB-EARLY', 'SCR-HB-LATE'],
    scopeStatement: '覆盖交接生效前已承诺的《雾港回声》V1 场次；交接后的当场播放另受交接记录准用界限限制。',
  });

  // 新批准：新机构在其合法窗口（12/05）出具，同案新票，只管当前新放映。
  const betaLatePermit = issuePermit('ISS-BETA', {
    permitId: 'PERM-HB-BETA-V1-LATE',
    programId: 'HB',
    edition: 'V1',
    editionLocked: true,
    territoryId: 'TERR-LZ',
    issuedAt: '2026-12-05T10:30:00+08:00',
    committedBookingAt: CLOCK.bookingCommitmentAt,
    authorizedScreeningIds: ['SCR-HB-LATE'],
    scopeStatement: '旧机构时窗结束后的晚场，只能由新机构核准。',
  });

  // 节目订正后的 V2 当前放映：只能由新机构核准。
  const betaV2Permit = issuePermit('ISS-BETA', {
    permitId: 'PERM-HB-BETA-V2',
    programId: 'HB',
    edition: 'V2',
    editionLocked: true,
    territoryId: 'TERR-LZ',
    issuedAt: '2026-12-08T09:00:00+08:00',
    committedBookingAt: '2026-12-07T09:00:00+08:00',
    authorizedScreeningIds: ['SCR-HB-CORRECTED'],
    scopeStatement: 'CR-2026-011 订正后版本的新批准。',
  });

  // ---------- 合成片段随片附档，发给两个放映台 ----------
  const packets = [
    {
      packetId: 'PKT-HB-V1-20261212',
      clip: { programId: 'HB', edition: 'V1', contentHash: programEditions[0].contentHash },
      attachmentPermitIds: [alphaPermit.permitId, betaLatePermit.permitId],
      sentToBoothIds: ['BOOTH-1', 'BOOTH-2'],
      dispatchedAt: '2026-12-11T18:00:00+08:00',
    },
    {
      packetId: 'PKT-HB-V2-20261215',
      clip: { programId: 'HB', edition: 'V2', contentHash: programEditions[1].contentHash },
      attachmentPermitIds: [betaV2Permit.permitId],
      sentToBoothIds: ['BOOTH-1', 'BOOTH-2'],
      dispatchedAt: '2026-12-09T18:00:00+08:00',
    },
  ];

  // 放映台本地场次排期（节目当天许可）。每场均挂随片附档指定的凭单。
  const seededScreenings = [
    {
      screeningId: 'SCR-HB-PAST', programId: 'HB', edition: 'V1', hall: '东屿一号厅',
      start: '2026-11-20T19:30:00+08:00', end: '2026-11-20T21:35:00+08:00',
      bookedAt: '2026-11-08T09:00:00+08:00', dayLicenseRef: 'DAY-LIC-20261120',
      attachedPermitId: alphaPermit.permitId, state: 'STANDBY',
    },
    {
      screeningId: 'SCR-HB-EARLY', programId: 'HB', edition: 'V1', hall: '东屿一号厅',
      start: '2026-12-12T14:00:00+08:00', end: '2026-12-12T16:00:00+08:00',
      bookedAt: CLOCK.bookingCommitmentAt, dayLicenseRef: 'DAY-LIC-20261212',
      attachedPermitId: alphaPermit.permitId, state: 'STANDBY',
    },
    {
      screeningId: 'SCR-HB-LATE', programId: 'HB', edition: 'V1', hall: '东屿一号厅',
      start: '2026-12-12T19:30:00+08:00', end: '2026-12-12T21:35:00+08:00',
      bookedAt: CLOCK.bookingCommitmentAt, dayLicenseRef: 'DAY-LIC-20261212',
      attachedPermitId: betaLatePermit.permitId, state: 'STANDBY',
    },
    {
      screeningId: 'SCR-HB-CORRECTED', programId: 'HB', edition: 'V2', hall: '东屿一号厅',
      start: '2026-12-15T19:30:00+08:00', end: '2026-12-15T21:35:00+08:00',
      bookedAt: '2026-12-07T09:00:00+08:00', dayLicenseRef: 'DAY-LIC-20261215',
      attachedPermitId: betaV2Permit.permitId, state: 'STANDBY',
    },
  ];

  // ---------- 放映台验凭岗 ----------
  function publicIssuerRecord(issuer) {
    return {
      issuerId: issuer.issuerId,
      displayName: issuer.displayName,
      windowStart: issuer.windowStart,
      windowEnd: issuer.windowEnd,
      status: issuer.status,
      publicKeyPem: issuer.publicKeyPem,
    };
  }

  function createKiosk({ boothId, displayName, acceptHandoff = true, includeAlphaAnchor = true }) {
    const boothKeyPair = newKeyPair();
    const localTrust = {
      issuers: issuers
        .filter((issuer) => includeAlphaAnchor || issuer.issuerId !== 'ISS-ALPHA')
        .map(publicIssuerRecord),
      handoffRecords: [],
      handoffLocalAnnotations: {},
      acceptedHandoffIds: [],
    };
    const kiosk = {
      boothId,
      displayName,
      offline: true,
      boothPublicKeyPem: boothKeyPair.publicKey.export({ type: 'spki', format: 'pem' }),
      keyPair: boothKeyPair,
      localTrust,
      receivedPermitIds: [],
      receivedPackets: [],
      dayProgram: structuredClone(seededScreenings),
      decisionLog: [],
      workOrders: [
        {
          id: 'WO-CINE-HB-01',
          caseTitle: '《雾港回声》签发根更替同案验凭',
          boothId,
          createdAt: CLOCK.demoNow,
          rounds: [],
        },
      ],
    };

    // 模拟上线时从馆方同步可信记录，随后断网；二号台可以选择不接受交接记录。
    kiosk.syncPacket = (packet) => {
      kiosk.receivedPackets.push(packet.packetId);
      for (const permitId of packet.attachmentPermitIds) {
        if (!kiosk.receivedPermitIds.includes(permitId)) kiosk.receivedPermitIds.push(permitId);
      }
    };
    kiosk.acceptHandoffRecord = (record) => {
      const verifyResult = verifyHandoffRecord(record, localTrust.issuers, { requireAllCoSigners: false });
      assert(verifyResult.ok, '交接记录会签或散列校验失败，放映台不得接受');
      const verifiedBy = record.coSignatures
        .filter((sig) => localTrust.issuers.some((x) => x.issuerId === sig.issuerId))
        .map((sig) => sig.issuerId);
      const missingCoSigners = record.coSignatures
        .map((sig) => sig.issuerId)
        .filter((id) => !verifiedBy.includes(id));
      // 记录本体逐字段保持原样（否则散列复算会失败）；本地批注放在独立信封。
      if (!localTrust.handoffRecords.some((x) => x.handoffId === record.handoffId && x.version === record.version)) {
        localTrust.handoffRecords.push(structuredClone(record));
      }
      localTrust.handoffLocalAnnotations[`${record.handoffId}#v${record.version}`] = {
        verifiedCoSigners: verifiedBy,
        missingCoSigners,
      };
      if (!localTrust.acceptedHandoffIds.includes(record.handoffId)) {
        localTrust.acceptedHandoffIds.push(record.handoffId);
      }
    };

    for (const packet of packets) kiosk.syncPacket(packet);
    if (acceptHandoff) kiosk.acceptHandoffRecord(currentHandoff());

    function receivedPermit(permitId) {
      if (!kiosk.receivedPermitIds.includes(permitId)) return null;
      return permits.find((p) => p.permitId === permitId) || null;
    }

    function fail(base, reasonCode, extra = {}) {
      return { ...base, verdict: 'REJECTED', decision: base.mode === 'PLAYBACK_AUTHORIZATION' ? 'PAUSE' : 'UNVERIFIABLE', reasonCode, reasonText: REASON[reasonCode], ...extra };
    }

    // 真实入口：mode 区分“核验过去批准”和“授权当场播放”。
    kiosk.verify = ({ permitId, screeningId, mode, at = CLOCK.demoNow }) => {
      assert(mode === 'HISTORICAL_FACT' || mode === 'PLAYBACK_AUTHORIZATION', '未知验凭模式');
      const base = {
        boothId, at, mode, permitId, screeningId,
        offline: true,
        localMaterials: ['本地信任配置', '随片附档凭单', '本地场次排期/当天许可'],
      };
      let screening = null;

      function finish(decision) {
        const signed = {
          ...decision,
          boothSignature: { alg: 'Ed25519', boothId, value: signWith(kiosk.keyPair, decision) },
        };
        kiosk.decisionLog.push(signed);
        if (mode === 'PLAYBACK_AUTHORIZATION' && screening) {
          screening.state = decision.decision === 'PLAY' ? 'PLAYABLE' : 'PAUSED';
          screening.lastDecision = { reasonCode: decision.reasonCode, at };
        }
        return structuredClone(signed);
      }

      const permit = receivedPermit(permitId);
      if (!permit) return finish(fail(base, 'FAIL_PERMIT_NOT_RECEIVED'));

      const trustedIssuer = localTrust.issuers.find((x) => x.issuerId === permit.issuerId);
      if (!trustedIssuer) return finish(fail(base, 'FAIL_UNKNOWN_TRUST_ANCHOR'));

      const signatureOk = verifyWith(trustedIssuer.publicKeyPem, unsignedPermitBody(permit), permit.signature.value);
      if (!signatureOk) return finish(fail(base, 'FAIL_SIGNATURE_INVALID'));

      const inWindow = t(permit.issuedAt) >= t(trustedIssuer.windowStart) && t(permit.issuedAt) < t(trustedIssuer.windowEnd);
      if (!inWindow) return finish(fail(base, 'FAIL_ISSUED_OUTSIDE_VALID_WINDOW'));

      // 历史模式到此为止：只证明当年确有批准，不读取交接范围，也不改变放映状态。
      if (mode === 'HISTORICAL_FACT') {
        return finish({
          ...base,
          verdict: 'VERIFIED',
          decision: 'HISTORICAL_ONLY_NO_PLAY_GRANT',
          reasonCode: 'OK_HISTORICAL_APPROVAL_VERIFIED',
          reasonText: REASON.OK_HISTORICAL_APPROVAL_VERIFIED,
          permitIssuedAt: permit.issuedAt,
          issuerId: permit.issuerId,
        });
      }

      screening = kiosk.dayProgram.find((x) => x.screeningId === screeningId);
      if (!screening) return finish(fail(base, 'FAIL_NOT_IN_LOCAL_PROGRAM'));
      if (screening.programId !== permit.programId) return finish(fail(base, 'FAIL_SCREENING_NOT_IN_PERMIT_SCOPE', { detail: '节目不符' }));
      if (permit.editionLocked && screening.edition !== permit.edition) {
        return finish(fail(base, 'FAIL_EDITION_NOT_COVERED', { permitEdition: permit.edition, screeningEdition: screening.edition }));
      }
      if (!permit.authorizedScreeningIds.includes(screeningId)) {
        return finish(fail(base, 'FAIL_SCREENING_NOT_IN_PERMIT_SCOPE'));
      }

      // 当前有效机构：窗口内直接授权。
      if (trustedIssuer.status === 'ACTIVE' && t(at) >= t(trustedIssuer.windowStart) && t(at) <= t(trustedIssuer.windowEnd)) {
        return finish({
          ...base,
          verdict: 'APPROVED',
          decision: 'PLAY',
          reasonCode: 'OK_CURRENT_ISSUER_PERMIT',
          reasonText: REASON.OK_CURRENT_ISSUER_PERMIT,
        });
      }

      // 退休机构：只能走交接记录的准用界限（路径 A）。取本地已接受记录的最新版本。
      const accepted = localTrust.handoffRecords
        .filter((r) => localTrust.acceptedHandoffIds.includes(r.handoffId))
        .sort((a, b) => a.version - b.version)
        .at(-1);
      const handoff = accepted || null;
      if (!handoff) return finish(fail(base, 'FAIL_LEGACY_HANDOFF_NOT_ACCEPTED_LOCALLY'));

      const handoffCheck = verifyHandoffRecord(handoff, localTrust.issuers, { requireAllCoSigners: false });
      if (!handoffCheck.ok) return finish(fail(base, 'FAIL_HANDOFF_RECORD_TAMPERED', { detail: handoffCheck.reasonCode }));

      const scope = handoff.legacyPlaybackScope;
      if (!scope.eligibleProgramIds.includes(screening.programId)) {
        return finish(fail(base, 'FAIL_LEGACY_PROGRAM_NOT_ELIGIBLE'));
      }
      if (t(screening.bookedAt) >= t(scope.bookingCommitmentDeadline)) {
        return finish(fail(base, 'FAIL_LEGACY_BOOKING_AFTER_HANDOFF'));
      }
      if (scope.editionLocked && screening.edition !== permit.edition) {
        return finish(fail(base, 'FAIL_EDITION_NOT_COVERED'));
      }
      if (t(screening.end) > t(scope.lastLegacyScreeningEnd)) {
        return finish(fail(base, 'FAIL_LEGACY_SCREENING_AFTER_CUTOFF', {
          cutoff: scope.lastLegacyScreeningEnd,
          screeningEnd: screening.end,
          handoffCitation: citationOf(handoff),
        }));
      }
      return finish({
        ...base,
        verdict: 'APPROVED',
        decision: 'PLAY',
        reasonCode: 'OK_LEGACY_SCOPE_RETAINED',
        reasonText: REASON.OK_LEGACY_SCOPE_RETAINED,
        handoffCitation: citationOf(handoff),
      });
    };

    kiosk.verifyBoothSignature = (decision) => {
      const { boothSignature, ...body } = decision;
      return verifyWith(kiosk.boothPublicKeyPem, body, boothSignature.value);
    };

    kiosk.evaluateAll = ({ at = CLOCK.demoNow, trigger = 'FULL_LOCAL_EVALUATION' } = {}) => {
      const evaluations = [];
      for (const screening of kiosk.dayProgram) {
        const past = t(screening.end) < t(at);
        const mode = past ? 'HISTORICAL_FACT' : 'PLAYBACK_AUTHORIZATION';
        const decision = kiosk.verify({ permitId: screening.attachedPermitId, screeningId: screening.screeningId, mode, at });
        if (past) screening.state = decision.verdict === 'VERIFIED' ? 'ARCHIVED_VERIFIED' : 'ARCHIVED_UNVERIFIABLE';
        evaluations.push(decision);
      }
      const wo = kiosk.workOrders[0];
      const round = {
        round: wo.rounds.length + 1,
        at,
        trigger,
        offline: true,
        evaluations,
        summary: {
          playable: evaluations.filter((x) => x.decision === 'PLAY').map((x) => x.screeningId),
          paused: evaluations.filter((x) => x.decision === 'PAUSE').map((x) => x.screeningId),
          historicalVerified: evaluations.filter((x) => x.verdict === 'VERIFIED').map((x) => x.screeningId),
        },
      };
      wo.rounds.push(round);
      return structuredClone(round);
    };

    // 复办原工单：追加轮次，绝不覆盖第一轮。
    kiosk.replayWorkOrder = ({ at = CLOCK.demoNow } = {}) => kiosk.evaluateAll({ at, trigger: 'REPLAY_ORIGINAL_WORK_ORDER' });

    kiosk.exportRole = () => ({
      exportedAt: CLOCK.demoNow,
      post: 'trust-kiosk',
      boothId,
      displayName,
      offline: true,
      localTrust: structuredClone(kiosk.localTrust),
      receivedPackets: structuredClone(kiosk.receivedPackets),
      receivedPermits: kiosk.receivedPermitIds.map((id) => structuredClone(permits.find((p) => p.permitId === id))),
      dayProgram: structuredClone(kiosk.dayProgram),
      workOrders: structuredClone(kiosk.workOrders),
      decisionLog: structuredClone(kiosk.decisionLog),
      boundary: TRUST_ROLE_BOUNDARIES.find((x) => x.post === 'trust-kiosk'),
    });

    return kiosk;
  }

  // 馆方收窄交接范围（反事实一）：凭单一字未改，只改可信交接记录。
  function narrowHandoffScope() {
    const nextVersion = currentHandoff().version + 1;
    const narrowed = buildHandoff(nextVersion, { lastLegacyScreeningEnd: CLOCK.legacyCutoffNarrowed });
    handoffVersions.push(narrowed);
    return narrowed;
  }

  function exportGovernance() {
    return {
      exportedAt: CLOCK.demoNow,
      post: 'trust-governance',
      policyText,
      issuers: issuers.map(publicIssuerRecord),
      handoffRecords: handoffVersions.map((r) => ({ ...structuredClone(r), citation: citationOf(r) })),
      currentHandoffCitation: citationOf(currentHandoff()),
      permits: structuredClone(permits),
      packets: structuredClone(packets),
      programEditions: structuredClone(programEditions),
      corrections: structuredClone(corrections),
      boundary: TRUST_ROLE_BOUNDARIES.find((x) => x.post === 'trust-governance'),
    };
  }

  return {
    clock: CLOCK,
    policyText,
    issuers,
    permits,
    packets,
    handoffVersions,
    currentHandoff,
    narrowHandoffScope,
    issuePermit,
    createKiosk,
    exportGovernance,
    // 测试钩子：取机构私钥只在本模拟进程内，导出断言保证私钥不出岗。
    _issuerKey: (id) => issuerById.get(id)?.keyPair,
    _permitById: (id) => permits.find((p) => p.permitId === id),
    // 测试钩子：登记外部伪造/篡改件，模拟随片附档在送达途中被改。
    _registerExternalPermit: (permit) => {
      permits.push(permit);
      return permit;
    },
  };
}

// 馆方交接记录校验：散列自洽 + 本地信任的会签机构逐一验签（缺根的机构跳过，由调用方判断）。
// citation 是导出时附加的派生展示字段，不属于签名/散列覆盖体。
export function verifyHandoffRecord(record, trustedIssuers, { requireAllCoSigners = true } = {}) {
  const { recordHash, coSignatures, citation: _citation, ...body } = record;
  if (sha256(body) !== recordHash) return { ok: false, reasonCode: 'FAIL_HANDOFF_RECORD_TAMPERED' };
  const verified = [];
  const missing = [];
  for (const sig of coSignatures) {
    const issuer = trustedIssuers.find((x) => x.issuerId === sig.issuerId);
    if (!issuer) {
      missing.push(sig.issuerId);
      continue;
    }
    if (!verifyWith(issuer.publicKeyPem, body, sig.value)) {
      return { ok: false, reasonCode: 'FAIL_HANDOFF_RECORD_TAMPERED' };
    }
    verified.push(sig.issuerId);
  }
  if (requireAllCoSigners && missing.length) return { ok: false, reasonCode: 'FAIL_UNKNOWN_TRUST_ANCHOR', missing };
  return {
    ok: true,
    verifiedCoSigners: verified,
    missingCoSigners: missing,
    citation: `${record.handoffId}@${recordHash.replace('sha256:', '').slice(0, 12)}`,
  };
}

export const TRUST_ROLE_BOUNDARIES = [
  {
    post: 'trust-governance',
    name: '馆方信任管理岗',
    aloneCanExport: [
      '签发机构公钥与合法签发窗口（生效/退休时刻）',
      '带散列与双机构会签的交接可信记录及其版本历史',
      '全部凭单台账（含签名、授权场次与承诺时间）',
      '节目版次与订正台账、随片附档分发记录',
      '实际已批准范围与继续验证历史的书面规则',
    ],
    aloneCannotReconstruct: [
      '放映台本地信任配置（是否接受交接记录由各台自决）',
      '放映台当场可播/暂停状态与签回决定',
      '任何机构的私钥（仅留在签发侧，不进入导出）',
    ],
  },
  {
    post: 'trust-kiosk',
    name: '放映台验凭岗',
    aloneCanExport: [
      '本机信任配置：信任的签发根公钥/窗口、已接受的交接记录',
      '随片附档收到的凭单与合成片段分发包号',
      '本地场次排期/当天许可与模拟放映状态（可播/暂停）',
      '验凭决定日志及本机签回签名、同案工单与全部复办轮次',
    ],
    aloneCannotReconstruct: [
      '签发机构私钥与馆方未下发的凭单',
      '另一放映台的本地信任配置与决定',
      '馆方尚未同步到本机的交接记录新版本',
    ],
  },
];
