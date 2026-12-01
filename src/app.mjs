import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const state = {
  tab: 'session',
  selectedConvId: null,
  contextLimit: 1_000_000,
  autoRefresh: true,
  loading: false,
  data: null,
  error: null,
};

let refreshTimer = null;

const app = new App({ name: 'Context Monitor', version: '1.0.0' }, {});

function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
  if (v >= 1_000) return (v / 1_000).toFixed(1) + 'K';
  return String(Math.round(v));
}

function fmtExact(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtPct(ratio) {
  return (Number(ratio || 0) * 100).toFixed(1) + '%';
}

function fmtCost(usd) {
  const v = Number(usd || 0);
  if (v < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderTurnChart(turns) {
  if (!turns || turns.length === 0) return '';
  const slice = turns.slice(-40);
  const maxVal = Math.max(...slice.map((t) => t.totalContext), 1);
  const barW = 10;
  const gap = 3;
  const height = 74;
  const width = Math.max(slice.length * (barW + gap), 160);

  const bars = slice
    .map((t, i) => {
      const x = i * (barW + gap);
      const totalH = Math.max(2, Math.round((t.totalContext / maxVal) * (height - 8)));
      const cacheH = Math.round((t.cacheReadTokens / Math.max(t.totalContext, 1)) * totalH);
      const inH = totalH - cacheH;
      const yIn = height - totalH;
      const yCache = height - cacheH;
      const tip = `Step #${t.stepIndex} | Context: ${fmtExact(t.totalContext)} (In: ${fmtExact(t.inputTokens)}, Cache: ${fmtExact(t.cacheReadTokens)}, Out: ${fmtExact(t.outputTokens)})`;
      return `<g>
        <title>${esc(tip)}</title>
        <rect x="${x}" y="${yIn}" width="${barW}" height="${Math.max(inH, 0)}" rx="1.5" fill="${t.cacheDrop ? 'var(--danger)' : 'var(--warn)'}" />
        <rect x="${x}" y="${yCache}" width="${barW}" height="${Math.max(cacheH, 0)}" rx="1.5" fill="var(--ok)" />
      </g>`;
    })
    .join('');

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="display:block;max-width:100%">${bars}</svg>`;
}

function renderHeatmap(daily) {
  const byDate = new Map((daily || []).map((d) => [d.date, d]));
  const totalDays = 112; // 16 weeks
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Align start to Sunday
  const start = new Date(today);
  start.setDate(start.getDate() - (totalDays - 1));
  start.setDate(start.getDate() - start.getDay());

  const cells = [];
  let maxTokens = 1;
  for (const d of daily || []) {
    if (d.totalTokens > maxTokens) maxTokens = d.totalTokens;
  }

  for (let dt = new Date(start); dt <= today; dt.setDate(dt.getDate() + 1)) {
    const key = dt.toISOString().slice(0, 10);
    const rec = byDate.get(key);
    let lvl = 0;
    if (rec && rec.totalTokens > 0) {
      const r = rec.totalTokens / maxTokens;
      lvl = r > 0.75 ? 4 : r > 0.45 ? 3 : r > 0.15 ? 2 : 1;
    }
    const title = rec
      ? `${key}: ${rec.requests} lượt, ${fmtNum(rec.totalTokens)} tokens (${fmtCost(rec.costUsd)})`
      : `${key}: 0 lượt`;
    cells.push(`<div class="hm-cell ${lvl ? 'hm-' + lvl : ''}" title="${esc(title)}"></div>`);
  }

  return `<div class="heatmap-grid">${cells.join('')}</div>`;
}

function renderSessionTab(data) {
  const sel = data.selectedConversation;
  const convs = data.conversations || [];

  const convOptions = convs
    .map((c) => {
      const selectedAttr = sel && c.id === sel.id ? 'selected' : '';
      return `<option value="${esc(c.id)}" ${selectedAttr}>${esc(c.title)} (${fmtNum(c.latestContext)} · ${fmtDateTime(c.lastTimestamp)})</option>`;
    })
    .join('');

  const selectorHtml = `
    <div class="conv-bar">
      <select id="convSelect" class="conv-select">${convOptions || '<option>Chưa có hội thoại</option>'}</select>
      <select id="limitSelect" title="Mốc Context Window">
        <option value="200000" ${state.contextLimit === 200_000 ? 'selected' : ''}>Mốc 200K</option>
        <option value="1000000" ${state.contextLimit === 1_000_000 ? 'selected' : ''}>Mốc 1M</option>
      </select>
    </div>
  `;

  if (!sel) {
    return selectorHtml + `<div class="empty">Không tìm thấy file transcript.jsonl nào.</div>`;
  }

  const usedPct = Math.min(100, (sel.latestContext / state.contextLimit) * 100);
  const cachePct = Math.min(100, (sel.latestCacheRead / state.contextLimit) * 100);
  const inputPct = Math.max(0, usedPct - cachePct);

  const dropAlert =
    sel.cacheDropCount > 0
      ? `<div class="alert">Phát hiện <strong>${sel.cacheDropCount}</strong> lượt tụt cache bất thường (cache_read giảm mạnh trong khoảng thời gian ngắn).</div>`
      : '';

  const turnRows = [...sel.turns]
    .reverse()
    .slice(0, 60)
    .map(
      (t) => `<tr>
        <td>#${t.stepIndex}</td>
        <td>${fmtTime(t.timestamp)}</td>
        <td>${esc(t.model)}</td>
        <td class="num"><strong>${fmtExact(t.totalContext)}</strong></td>
        <td class="num">${fmtExact(t.inputTokens)}</td>
        <td class="num">${fmtExact(t.cacheReadTokens)}</td>
        <td class="num">${fmtExact(t.outputTokens)}</td>
        <td>${t.cacheDrop ? '<span class="badge badge-drop">Drop</span>' : `<span class="badge badge-ok">${fmtPct(t.cacheHitRate)}</span>`}</td>
        <td class="muted">${esc(t.toolNames.slice(0, 3).join(', '))}</td>
      </tr>`
    )
    .join('');

  return `
    ${selectorHtml}
    ${dropAlert}
    <div class="card">
      <div class="card-title">
        <span>Context hiện tại · ${esc(sel.model)}</span>
        <span>${fmtExact(sel.latestContext)} / ${fmtNum(state.contextLimit)} (${usedPct.toFixed(1)}%)</span>
      </div>
      <div class="meter-wrap">
        <div class="meter-cache" style="width:${cachePct.toFixed(2)}%"></div>
        <div class="meter-input" style="width:${inputPct.toFixed(2)}%"></div>
      </div>
      <div class="legend">
        <span><i class="dot" style="background:var(--ok)"></i>Cache read: ${fmtExact(sel.latestCacheRead)}</span>
        <span><i class="dot" style="background:var(--warn)"></i>New input: ${fmtExact(sel.latestInput)}</span>
        <span>Output gần nhất: ${fmtExact(sel.latestOutput)}</span>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Cache Hit (lượt cuối)</div>
        <div class="kpi-val">${fmtPct(sel.latestCacheHitRate)}</div>
        <div class="kpi-sub">TB phiên: ${fmtPct(sel.avgCacheHitRate)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Context đỉnh</div>
        <div class="kpi-val">${fmtNum(sel.maxContext)}</div>
        <div class="kpi-sub">${sel.turnCount} lượt gọi model</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Tổng Output phiên</div>
        <div class="kpi-val">${fmtNum(sel.sumOutput)}</div>
        <div class="kpi-sub">New in: ${fmtNum(sel.sumInput)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Chi phí API tham khảo</div>
        <div class="kpi-val">${fmtCost(sel.costUsd)}</div>
        <div class="kpi-sub">Ước tính từ log</div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Biến thiên Context theo lượt (tối đa 40 lượt gần nhất)</span>
        <span class="muted">Đỏ = Cache drop</span>
      </div>
      <div class="chart-box">${renderTurnChart(sel.turns)}</div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Chi tiết từng lượt gọi model</span>
        <span class="muted">Cập nhật: ${fmtTime(data.updatedAt)}</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Step</th>
              <th>Giờ</th>
              <th>Model</th>
              <th class="num">Context</th>
              <th class="num">New In</th>
              <th class="num">Cache</th>
              <th class="num">Out</th>
              <th>Cache%</th>
              <th>Tools</th>
            </tr>
          </thead>
          <tbody>${turnRows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function renderOverviewTab(data) {
  const ov = data.overview;
  const convs = data.conversations || [];
  const maxModelTok = Math.max(
    ...(ov.models || []).map((m) => m.inputTokens + m.cacheReadTokens + m.outputTokens),
    1
  );

  const modelBars = (ov.models || [])
    .map((m) => {
      const tot = m.inputTokens + m.cacheReadTokens + m.outputTokens;
      const pct = Math.max(2, (tot / maxModelTok) * 100);
      return `<div class="model-bar-row">
        <div class="model-bar-head">
          <strong>${esc(m.model)}</strong>
          <span class="muted">${m.requests} lượt · ${fmtNum(tot)} tok · ${fmtCost(m.costUsd)}</span>
        </div>
        <div class="model-bar-track"><div class="model-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
      </div>`;
    })
    .join('');

  const convRows = convs
    .slice(0, 25)
    .map(
      (c) => `<tr class="clickable" data-conv-id="${esc(c.id)}">
        <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis">${esc(c.title)}</td>
        <td>${esc(c.model)}</td>
        <td class="num">${c.turnCount}</td>
        <td class="num"><strong>${fmtNum(c.latestContext)}</strong></td>
        <td class="num">${fmtPct(c.avgCacheHitRate)}</td>
        <td class="num">${fmtCost(c.costUsd)}</td>
        <td class="muted">${fmtDateTime(c.lastTimestamp)}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Tổng hội thoại</div>
        <div class="kpi-val">${ov.totalConversations}</div>
        <div class="kpi-sub">${fmtExact(ov.totalRequests)} lượt gọi</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Cache Read / New In</div>
        <div class="kpi-val">${fmtNum(ov.totalCacheRead)}</div>
        <div class="kpi-sub">New in: ${fmtNum(ov.totalInput)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Cache Hit trung bình</div>
        <div class="kpi-val">${fmtPct(ov.avgCacheHitRate)}</div>
        <div class="kpi-sub">Cache drops: ${ov.totalCacheDrops}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Chi phí API tham khảo</div>
        <div class="kpi-val">${fmtCost(ov.totalCostUsd)}</div>
        <div class="kpi-sub">Output: ${fmtNum(ov.totalOutput)}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Hoạt động theo ngày (16 tuần gần nhất)</span>
        <span class="muted">Hover từng ô để xem chi tiết</span>
      </div>
      <div class="chart-box">${renderHeatmap(ov.daily)}</div>
    </div>

    <div class="card">
      <div class="card-title"><span>Phân bổ theo Model</span></div>
      ${modelBars || '<div class="muted">Chưa có dữ liệu model.</div>'}
    </div>

    <div class="card">
      <div class="card-title">
        <span>Hội thoại gần đây (nhấn để xem Context chi tiết)</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Hội thoại</th>
              <th>Model</th>
              <th class="num">Lượt</th>
              <th class="num">Context</th>
              <th class="num">Cache%</th>
              <th class="num">Ước tính</th>
              <th>Cập nhật</th>
            </tr>
          </thead>
          <tbody>${convRows}</tbody>
        </table>
      </div>
      <div class="footer-note">Dữ liệu đọc read-only từ file transcript.jsonl cục bộ. Chi phí chỉ là ước tính tham khảo theo giá API, không phải quota gói thuê bao.</div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('root');
  if (!state.data) {
    root.innerHTML = state.error
      ? `<div class="alert">${esc(state.error)}</div>`
      : `<div class="empty">Đang tải dữ liệu context cục bộ…</div>`;
    return;
  }

  const topbar = `
    <div class="topbar">
      <div class="tabs">
        <button class="tab-btn ${state.tab === 'session' ? 'active' : ''}" data-tab="session">Phiên hiện tại</button>
        <button class="tab-btn ${state.tab === 'overview' ? 'active' : ''}" data-tab="overview">Tổng quan</button>
      </div>
      <div class="controls">
        <button id="autoBtn" class="btn ${state.autoRefresh ? 'active' : ''}">${state.autoRefresh ? 'Auto 5s: Bật' : 'Auto 5s: Tắt'}</button>
        <button id="refreshBtn" class="btn">${state.loading ? 'Đang tải…' : 'Làm mới'}</button>
      </div>
    </div>
  `;

  const body =
    state.tab === 'overview'
      ? renderOverviewTab(state.data)
      : renderSessionTab(state.data);

  root.innerHTML = topbar + (state.error ? `<div class="alert">${esc(state.error)}</div>` : '') + body;

  root.querySelectorAll('[data-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      state.tab = el.dataset.tab;
      render();
    });
  });

  document.getElementById('refreshBtn')?.addEventListener('click', () => refreshData());
  document.getElementById('autoBtn')?.addEventListener('click', () => {
    state.autoRefresh = !state.autoRefresh;
    syncTimer();
    render();
  });

  document.getElementById('convSelect')?.addEventListener('change', (e) => {
    state.selectedConvId = e.target.value;
    refreshData();
  });

  document.getElementById('limitSelect')?.addEventListener('change', (e) => {
    state.contextLimit = Number(e.target.value) || 1_000_000;
    render();
  });

  root.querySelectorAll('tr[data-conv-id]').forEach((row) => {
    row.addEventListener('click', () => {
      state.selectedConvId = row.dataset.convId;
      state.tab = 'session';
      refreshData();
    });
  });
}

async function refreshData() {
  if (state.loading) return;
  state.loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'get_dashboard_data',
      arguments: state.selectedConvId ? { conversationId: state.selectedConvId } : {},
    });
    if (res?.structuredContent) {
      state.data = res.structuredContent;
      if (!state.selectedConvId && state.data.selectedConversation) {
        state.selectedConvId = state.data.selectedConversation.id;
      }
      state.error = null;
    }
  } catch (err) {
    state.error = 'Không thể làm mới dữ liệu: ' + (err?.message || String(err));
  } finally {
    state.loading = false;
    render();
  }
}

function syncTimer() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (state.autoRefresh) {
    refreshTimer = setInterval(() => {
      if (!document.hidden) refreshData();
    }, 5000);
  }
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

app.ontoolinput = () => {
  state.loading = true;
  render();
};

app.ontoolresult = (result) => {
  state.loading = false;
  if (result?.structuredContent) {
    state.data = result.structuredContent;
    if (result.structuredContent.initialTab) {
      state.tab = result.structuredContent.initialTab;
    }
    if (state.data.selectedConversation) {
      state.selectedConvId = state.data.selectedConversation.id;
    }
    state.error = null;
  }
  render();
};

app.onhostcontextchanged = (ctx) => applyTheme(ctx);

async function init() {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    syncTimer();

    // If opened directly without prior ontoolresult payload, fetch immediately
    if (!state.data) {
      refreshData();
    }
  } catch (err) {
    state.error = 'Lỗi kết nối MCP App: ' + (err?.message || String(err));
    render();
  }
}

init();
