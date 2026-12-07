const $ = (selector) => document.querySelector(selector);
const roleView = $('#role-view');
const viewTitle = $('#view-title');
const tabActions = $('#tab-actions');
const actionResult = $('#action-result');
let activeTab = 'governance';

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `请求失败 ${res.status}`);
  return body;
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
function dt(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}
function badge(text, cls) {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}
function stateBadge(state) {
  if (state === 'PLAYABLE') return badge('可播 PLAYABLE', 'play');
  if (state === 'PAUSED') return badge('暂停 PAUSED', 'pause');
  if (state === 'ARCHIVED_VERIFIED') return badge('历史已核验', 'ok');
  return badge(state, 'neutral');
}
function decisionBadge(d) {
  if (d === 'PLAY') return badge('启播 PLAY', 'play');
  if (d === 'PAUSE') return badge('暂停 PAUSE', 'pause');
  if (d === 'HISTORICAL_ONLY_NO_PLAY_GRANT') return badge('仅核历史，不授权播放', 'info');
  return badge(d, 'warn');
}
function kv(obj, keys) {
  return `<dl class="kv">${keys.map(([k, label]) => `<dt>${esc(label)}</dt><dd>${esc(obj[k])}</dd>`).join('')}</dl>`;
}

function renderGovernance(gov) {
  const issuers = gov.issuers.map((x) => `
    <div class="item-card">
      <h4>${esc(x.issuerId)} ${badge(x.status, x.status === 'ACTIVE' ? 'active' : 'neutral')}</h4>
      ${kv(x, [['displayName', '机构'], ['windowStart', '窗口起'], ['windowEnd', '窗口止']])}
      <p class="muted">公钥指纹（SHA256 前 16 位）：<code>${esc(x.publicKeyPem.match(/[A-Za-z0-9+/]+/g).slice(1, -1).join('').slice(0, 16))}…</code></p>
    </div>`).join('');

  const handoffs = gov.handoffRecords.map((h) => `
    <div class="wo">
      <div class="wo-head">
        <h4>${esc(h.handoffId)} · v${h.version}</h4>
        ${badge(h.legacyPlaybackScope.mode, 'info')}
      </div>
      ${kv(h, [['effectiveAt', '生效/退休'], ['citation', '可引用标识']])}
      <dl class="kv">
        <dt>暂保节目</dt><dd>${esc(h.legacyPlaybackScope.eligibleProgramIds.join(', '))}</dd>
        <dt>承诺截止</dt><dd>${esc(h.legacyPlaybackScope.bookingCommitmentDeadline)}</dd>
        <dt>版次锁定</dt><dd>${esc(String(h.legacyPlaybackScope.editionLocked))}</dd>
        <dt>旧关系最后时限</dt><dd><code>${esc(h.legacyPlaybackScope.lastLegacyScreeningEnd)}</code></dd>
      </dl>
      <p class="muted">会签：${h.coSignatures.map((s) => esc(s.issuerId)).join(' / ')}</p>
    </div>`).join('');

  const permits = gov.permits.map((p) => `
    <tr>
      <td><code>${esc(p.permitId)}</code></td>
      <td>${esc(p.issuerId)}</td>
      <td>${esc(p.programId)} ${esc(p.edition)}</td>
      <td>${dt(p.issuedAt)}</td>
      <td>${esc(p.authorizedScreeningIds.join(', '))}</td>
    </tr>`).join('');

  return `
    <div class="section-title"><h3>规则文本</h3></div>
    <div class="item-card"><p class="muted">${esc(gov.policyText.historicalRule)}</p><p class="muted">${esc(gov.policyText.currentPlayRule)}</p>
      <p class="muted">选择：${esc(gov.policyText.chosenPath)}；备选未实施：${esc(gov.policyText.rejectedAlternative)}</p></div>
    <div class="section-title"><h3>签发根与合法窗口</h3></div>
    <div class="grid-2">${issuers}</div>
    <div class="section-title"><h3>交接可信记录（散列 + 双会签，版本留痕）</h3></div>
    ${handoffs}
    <div class="section-title"><h3>凭单台账（真实 Ed25519 签名）</h3></div>
    <div class="table-wrap"><table>
      <thead><tr><th>凭单号</th><th>签发根</th><th>节目/版次</th><th>签发时刻</th><th>授权场次</th></tr></thead>
      <tbody>${permits}</tbody>
    </table></div>`;
}

function renderKiosk(k) {
  const anchors = k.localTrust.issuers.map((x) => `<div class="item-card"><h4>${esc(x.issuerId)} ${badge(x.status, x.status === 'ACTIVE' ? 'active' : 'neutral')}</h4>
    <p class="muted">窗口 ${dt(x.windowStart)} → ${dt(x.windowEnd)}</p></div>`).join('');
  const handoffs = k.localTrust.handoffRecords.map((h) => `
    <div class="item-card"><h4>${esc(h.handoffId)} v${h.version}</h4>
      <p class="muted">本地${k.localTrust.acceptedHandoffIds.includes(h.handoffId) ? '已接受' : '未接受'}；旧关系截止 <code>${esc(h.legacyPlaybackScope.lastLegacyScreeningEnd)}</code></p></div>`).join('')
    || '<p class="muted">本地未接受任何交接记录。</p>';

  const rows = k.dayProgram.map((s) => {
    const last = s.lastDecision ? `<br><span class="muted">${esc(s.lastDecision.reasonCode)}</span>` : '';
    return `<tr>
      <td><code>${esc(s.screeningId)}</code></td>
      <td>${esc(s.programId)} ${esc(s.edition)}</td>
      <td>${dt(s.start)}–${dt(s.end)}</td>
      <td>承诺于 ${dt(s.bookedAt)}</td>
      <td><code>${esc(s.attachedPermitId)}</code></td>
      <td>${stateBadge(s.state)}${last}</td>
    </tr>`;
  }).join('');

  const wo = k.workOrders[0];
  const rounds = wo.rounds.map((r) => `
    <div class="round">
      <h5>第 ${r.round} 轮 · ${esc(r.trigger)}</h5>
      <div class="pill-row">
        ${badge(`可播 ${r.summary.playable.length}`, 'play')}
        ${badge(`暂停 ${r.summary.paused.length}`, 'pause')}
        ${badge(`历史核验 ${r.summary.historicalVerified.length}`, 'info')}
      </div>
      <p class="muted">可播：${esc(r.summary.playable.join(', ') || '无')}；暂停：${esc(r.summary.paused.join(', ') || '无')}</p>
    </div>`).join('') || '<p class="muted">尚未运行验凭。</p>';

  const recentLog = k.decisionLog.slice(-6).map((d) => `
    <div class="event"><time>${dt(d.at)}</time><code>${esc(d.screeningId)}</code> · ${esc(d.mode)} · ${decisionBadge(d.decision)}
      <div class="muted">${esc(d.reasonCode)}</div></div>`).join('');

  return `
    <div class="section-title"><h3>本地信任配置（离线自持）</h3></div>
    <div class="grid-2">${anchors}</div>
    <h4>交接记录</h4>${handoffs}
    <div class="section-title"><h3>本地场次排期/当天许可与模拟放映状态</h3></div>
    <div class="table-wrap"><table>
      <thead><tr><th>场次</th><th>节目</th><th>时间</th><th>承诺</th><th>随片附档凭单</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="section-title"><h3>同案工单 <code>${esc(wo.id)}</code>（复办追加不覆盖）</h3></div>
    ${rounds}
    <div class="section-title"><h3>最近签回决定（本机 Ed25519）</h3></div>
    <div class="events">${recentLog || '<p class="muted">无</p>'}</div>`;
}

async function load() {
  document.querySelectorAll('.tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === activeTab));
  if (activeTab === 'governance') {
    viewTitle.textContent = '馆方信任管理岗';
    tabActions.innerHTML = '<a class="button small" href="/api/trust/governance" download>导出 governance JSON</a>';
    const gov = await api('/api/trust/governance');
    roleView.innerHTML = renderGovernance(gov);
  } else {
    const boothId = activeTab;
    const k = await api(`/api/trust/booths/${boothId}/export`, { method: 'POST' });
    viewTitle.textContent = `${k.displayName}（离线）`;
    tabActions.innerHTML = `
      <button class="button small" data-act="evaluate">全量离线验凭</button>
      <button class="button small" data-act="replay">复办原工单</button>
      <button class="button small" data-act="export">导出本台 JSON</button>`;
    roleView.innerHTML = renderKiosk(k);
    tabActions.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          if (btn.dataset.act === 'export') {
            const data = await api(`/api/trust/booths/${boothId}/export`, { method: 'POST' });
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${boothId}-trust-export.json`;
            a.click();
            URL.revokeObjectURL(a.href);
          } else {
            await api(`/api/trust/booths/${boothId}/${btn.dataset.act}`, { method: 'POST' });
            notice(`已在 ${boothId} 执行 ${btn.textContent}（全程离线）`, 'ok');
            load();
          }
        } catch (error) {
          notice(error.message, 'danger');
        }
      });
    });
  }
}

function notice(text, cls) {
  actionResult.innerHTML = `<div class="notice ${cls}">${esc(text)}</div>`;
}

document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => {
  activeTab = btn.dataset.tab;
  load();
}));
$('#btn-reset').addEventListener('click', async () => {
  await api('/api/trust/reset', { method: 'POST' });
  notice('演示态已重置：三台本地信任与工单回到种子。', 'warn');
  load();
});
$('#btn-narrow').addEventListener('click', async () => {
  const record = await api('/api/trust/handoff/narrow', { method: 'POST' });
  notice(`馆方已发布 ${record.handoffId} v${record.version}：旧关系截止收窄到 ${record.legacyPlaybackScope.lastLegacyScreeningEnd}。一号台需重新接受后复办；凭单未改。`, 'info');
  // 一号台自动同步新记录，模拟上线窗口拉取后再次断网。
  await api('/api/trust/booths/BOOTH-1/accept-handoff', { method: 'POST' });
  load();
});

load().catch((error) => notice(error.message, 'danger'));
