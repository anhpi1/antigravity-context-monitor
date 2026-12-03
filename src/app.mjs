import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const state = {
  tab: 'session',
  selectedConvId: null,
  selectedDate: null,
  contextLimit: 1_000_000,
  autoRefresh: true,
  loading: false,
  data: null,
  dataSig: '',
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

function toLocalDateKey(dt) {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function fmtDateLabel(dateKey) {
  if (!dateKey) return '—';
  const [y, m, d] = dateKey.split('-');
  return d && m && y ? `${d}/${m}/${y}` : dateKey;
}

function renderHeatmap(daily) {
  const byDate = new Map((daily || []).map((d) => [d.date, d]));
  const totalDays = 112; // 16 weeks
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Align start to Sunday (local time)
  const start = new Date(today);
  start.setDate(start.getDate() - (totalDays - 1));
  start.setDate(start.getDate() - start.getDay());

  const cells = [];
  const monthLabels = [];
  let maxTokens = 1;
  for (const d of daily || []) {
    if (d.totalTokens > maxTokens) maxTokens = d.totalTokens;
  }

  let colIdx = 0;
  let lastMonth = -1;

  for (let dt = new Date(start); dt <= today; dt.setDate(dt.getDate() + 1)) {
    if (dt.getDay() === 0) {
      const mo = dt.getMonth();
      if (mo !== lastMonth) {
        monthLabels.push(`<span>T${mo + 1}</span>`);
        lastMonth = mo;
      } else {
        monthLabels.push('<span></span>');
      }
      colIdx += 1;
    }

    const key = toLocalDateKey(dt);
    const rec = byDate.get(key);
    let lvl = 0;
    if (rec && rec.totalTokens > 0) {
      const r = rec.totalTokens / maxTokens;
      lvl = r > 0.75 ? 4 : r > 0.45 ? 3 : r > 0.15 ? 2 : 1;
    }
    const selCls = state.selectedDate === key ? 'hm-selected' : '';
    cells.push(
      `<div class="hm-cell ${lvl ? 'hm-' + lvl : ''} ${selCls}" data-date="${key}"></div>`
    );
  }

  const dayHeaders = ['CN', 'T2', '', 'T4', '', 'T6', '']
    .map((lbl) => `<span>${lbl}</span>`)
    .join('');

  return `
    <div class="hm-wrap">
      <div class="hm-months">${monthLabels.join('')}</div>
      <div class="hm-body">
        <div class="hm-days">${dayHeaders}</div>
        <div class="heatmap-grid">${cells.join('')}</div>
      </div>
    </div>
  `;
}

function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + deltaDays);
  return toLocalDateKey(dt);
}

function renderModelBars(models) {
  if (!models || models.length === 0) {
    return '<div class="muted">Chưa có dữ liệu model.</div>';
  }
  const maxModelTok = Math.max(
    ...models.map((m) => (m.inputTokens || 0) + (m.cacheReadTokens || 0) + (m.outputTokens || 0)),
    1
  );
  return models
    .map((m) => {
      const tot = (m.inputTokens || 0) + (m.cacheReadTokens || 0) + (m.outputTokens || 0);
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
}

function renderDailyTab(data) {
  const daily = data.overview?.daily || [];
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const todayKey = toLocalDateKey(new Date());
  const activeKey =
    state.selectedDate || (daily.length ? daily[daily.length - 1].date : todayKey);
  const rec = byDate.get(activeKey);

  const sortedDesc = [...daily].reverse();
  const hasSelectedInList = sortedDesc.some((d) => d.date === activeKey);
  const dateOptions = [
    ...(!hasSelectedInList
      ? [`<option value="${esc(activeKey)}" selected>${fmtDateLabel(activeKey)} (0 lượt)</option>`]
      : []),
    ...sortedDesc.map((d) => {
      const selAttr = d.date === activeKey ? 'selected' : '';
      return `<option value="${esc(d.date)}" ${selAttr}>${fmtDateLabel(d.date)} · ${fmtExact(d.requests)} lượt · ${fmtNum(d.totalTokens)} tok</option>`;
    }),
  ].join('');

  const navBar = `
    <div class="date-nav">
      <button id="prevDayBtn" class="btn" title="Ngày trước">◀</button>
      <select id="dateSelect" class="date-select">${dateOptions}</select>
      <button id="nextDayBtn" class="btn" title="Ngày sau" ${activeKey >= todayKey ? 'disabled' : ''}>▶</button>
      <button id="todayBtn" class="btn ${activeKey === todayKey ? 'active' : ''}">Hôm nay</button>
    </div>
  `;

  const heatmapCard = `
    <div class="card">
      <div class="card-title">
        <span>Chọn ngày nhanh (16 tuần gần nhất)</span>
        <span class="muted">Đang xem: ${fmtDateLabel(activeKey)}</span>
      </div>
      <div class="chart-box">${renderHeatmap(daily)}</div>
    </div>
  `;

  if (!rec) {
    return `
      ${navBar}
      ${heatmapCard}
      <div class="card">
        <div class="empty">Ngày ${fmtDateLabel(activeKey)} chưa có lượt gọi model nào.</div>
      </div>
    `;
  }

  const modelRows = (rec.models || [])
    .map((m) => {
      const inAll = (m.inputTokens || 0) + (m.cacheReadTokens || 0);
      const hit = inAll > 0 ? m.cacheReadTokens / inAll : 0;
      return `<tr>
        <td>${esc(m.model)}</td>
        <td class="num">${m.requests}</td>
        <td class="num">${fmtNum(m.inputTokens)}</td>
        <td class="num">${fmtNum(m.cacheReadTokens)}</td>
        <td class="num">${fmtNum(m.outputTokens)}</td>
        <td class="num">${fmtPct(hit)}</td>
        <td class="num">${fmtCost(m.costUsd)}</td>
      </tr>`;
    })
    .join('');

  const convRows = (rec.conversations || [])
    .map(
      (c) => `<tr class="clickable" data-conv-id="${esc(c.id)}">
        <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis">${esc(c.title)}</td>
        <td>${esc(c.model)}</td>
        <td class="num">${c.requests}</td>
        <td class="num"><strong>${fmtNum(c.totalTokens)}</strong></td>
        <td class="num">${fmtPct(c.cacheHitRate)}</td>
        <td class="num">${fmtCost(c.costUsd)}</td>
        <td class="muted">${fmtTime(c.lastTimestamp)}</td>
      </tr>`
    )
    .join('');

  return `
    ${navBar}
    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Lượt gọi (${fmtDateLabel(rec.date)})</div>
        <div class="kpi-val">${fmtExact(rec.requests)}</div>
        <div class="kpi-sub">${(rec.conversations || []).length} hội thoại</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Cache Read / New In</div>
        <div class="kpi-val">${fmtNum(rec.cacheReadTokens)}</div>
        <div class="kpi-sub">New in: ${fmtNum(rec.inputTokens)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Cache Hit ngày</div>
        <div class="kpi-val">${fmtPct(rec.cacheHitRate)}</div>
        <div class="kpi-sub">Cache drops: ${rec.cacheDropCount || 0}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Chi phí API tham khảo</div>
        <div class="kpi-val">${fmtCost(rec.costUsd)}</div>
        <div class="kpi-sub">Output: ${fmtNum(rec.outputTokens)}</div>
      </div>
    </div>

    ${heatmapCard}

    <div class="card">
      <div class="card-title">
        <span>Phân bổ theo Model · ${fmtDateLabel(rec.date)}</span>
        <span class="muted">Tổng ${fmtNum(rec.totalTokens)} tok</span>
      </div>
      ${renderModelBars(rec.models)}
      ${
        modelRows
          ? `<div class="table-wrap" style="margin-top:10px">
              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th class="num">Lượt</th>
                    <th class="num">New In</th>
                    <th class="num">Cache</th>
                    <th class="num">Out</th>
                    <th class="num">Cache%</th>
                    <th class="num">Ước tính</th>
                  </tr>
                </thead>
                <tbody>${modelRows}</tbody>
              </table>
            </div>`
          : ''
      }
    </div>

    <div class="card">
      <div class="card-title">
        <span>Hội thoại trong ngày (nhấn để xem Context chi tiết)</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Hội thoại</th>
              <th>Model</th>
              <th class="num">Lượt</th>
              <th class="num">Tổng tok</th>
              <th class="num">Cache%</th>
              <th class="num">Ước tính</th>
              <th>Lượt cuối</th>
            </tr>
          </thead>
          <tbody>${convRows || '<tr><td colspan="7" class="muted">Không có dữ liệu hội thoại.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;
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
        <span class="muted">Hover xem nhanh · Nhấn ô để mở tab Theo ngày</span>
      </div>
      <div class="chart-box">${renderHeatmap(ov.daily)}</div>
    </div>

    <div class="card">
      <div class="card-title"><span>Phân bổ theo Model</span></div>
      ${renderModelBars(ov.models)}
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

function hideTooltip() {
  const tip = document.getElementById('hmTooltip');
  if (tip) tip.style.display = 'none';
}

function positionTooltip(tip, clientX, clientY) {
  const pad = 10;
  tip.style.display = 'block';
  const rect = tip.getBoundingClientRect();
  let left = clientX + 12;
  let top = clientY + 12;
  if (left + rect.width + pad > window.innerWidth) {
    left = Math.max(pad, clientX - rect.width - 12);
  }
  if (top + rect.height + pad > window.innerHeight) {
    top = Math.max(pad, clientY - rect.height - 12);
  }
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function bindHeatmapEvents(root) {
  const tip = document.getElementById('hmTooltip');
  const daily = state.data?.overview?.daily || [];
  const byDate = new Map(daily.map((d) => [d.date, d]));

  root.querySelectorAll('.hm-cell[data-date]').forEach((cell) => {
    cell.addEventListener('mouseenter', (e) => {
      if (!tip) return;
      const key = cell.dataset.date;
      const rec = byDate.get(key);
      if (rec) {
        tip.innerHTML = `<strong>${fmtDateLabel(key)}</strong><br/>${fmtExact(rec.requests)} lượt · ${fmtNum(rec.totalTokens)} tok<br/>In: ${fmtNum(rec.inputTokens)} · Cache: ${fmtNum(rec.cacheReadTokens)} · Out: ${fmtNum(rec.outputTokens)}<br/>Cache hit: ${fmtPct(rec.cacheHitRate)} · Ước tính: ${fmtCost(rec.costUsd)}`;
      } else {
        tip.innerHTML = `<strong>${fmtDateLabel(key)}</strong><br/>0 lượt gọi model`;
      }
      positionTooltip(tip, e.clientX, e.clientY);
    });
    cell.addEventListener('mousemove', (e) => {
      if (!tip || tip.style.display !== 'block') return;
      positionTooltip(tip, e.clientX, e.clientY);
    });
    cell.addEventListener('mouseleave', () => hideTooltip());
    cell.addEventListener('click', () => {
      hideTooltip();
      state.selectedDate = cell.dataset.date;
      state.tab = 'daily';
      render();
    });
  });
}

function computeDataSig(data) {
  if (!data) return '';
  const ov = data.overview || {};
  const sel = data.selectedConversation || {};
  return [
    ov.totalConversations || 0,
    ov.totalRequests || 0,
    ov.totalInput || 0,
    ov.totalCacheRead || 0,
    ov.totalOutput || 0,
    sel.id || '',
    sel.turnCount || 0,
    sel.latestContext || 0,
  ].join('|');
}

function applyIncomingData(data, initialTab) {
  state.data = data;
  state.dataSig = computeDataSig(data);
  if (initialTab) {
    state.tab = initialTab;
  }
  if (!state.selectedConvId && data?.selectedConversation) {
    state.selectedConvId = data.selectedConversation.id;
  }
  const daily = data?.overview?.daily || [];
  if (!state.selectedDate && daily.length > 0) {
    state.selectedDate = daily[daily.length - 1].date;
  }
  state.error = null;
}

function render() {
  hideTooltip();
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
        <button class="tab-btn ${state.tab === 'daily' ? 'active' : ''}" data-tab="daily">Theo ngày</button>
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
      : state.tab === 'daily'
        ? renderDailyTab(state.data)
        : renderSessionTab(state.data);

  root.innerHTML = topbar + (state.error ? `<div class="alert">${esc(state.error)}</div>` : '') + body;

  root.querySelectorAll('[data-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      state.tab = el.dataset.tab;
      render();
    });
  });

  document.getElementById('refreshBtn')?.addEventListener('click', () => refreshData(true));
  document.getElementById('autoBtn')?.addEventListener('click', () => {
    state.autoRefresh = !state.autoRefresh;
    syncTimer();
    render();
  });

  document.getElementById('convSelect')?.addEventListener('change', (e) => {
    state.selectedConvId = e.target.value;
    refreshData(true);
  });

  document.getElementById('limitSelect')?.addEventListener('change', (e) => {
    state.contextLimit = Number(e.target.value) || 1_000_000;
    render();
  });

  document.getElementById('dateSelect')?.addEventListener('change', (e) => {
    state.selectedDate = e.target.value;
    render();
  });

  document.getElementById('prevDayBtn')?.addEventListener('click', () => {
    const base = state.selectedDate || toLocalDateKey(new Date());
    state.selectedDate = shiftDateKey(base, -1);
    render();
  });

  document.getElementById('nextDayBtn')?.addEventListener('click', () => {
    const todayKey = toLocalDateKey(new Date());
    const base = state.selectedDate || todayKey;
    const next = shiftDateKey(base, 1);
    if (next <= todayKey) {
      state.selectedDate = next;
      render();
    }
  });

  document.getElementById('todayBtn')?.addEventListener('click', () => {
    state.selectedDate = toLocalDateKey(new Date());
    render();
  });

  root.querySelectorAll('tr[data-conv-id]').forEach((row) => {
    row.addEventListener('click', () => {
      state.selectedConvId = row.dataset.convId;
      state.tab = 'session';
      refreshData(true);
    });
  });

  if (state.tab === 'overview' || state.tab === 'daily') {
    bindHeatmapEvents(root);
  }
}

async function refreshData(force = false) {
  if (state.loading) return;
  state.loading = true;
  if (force || !state.data) render();
  try {
    const res = await app.callServerTool({
      name: 'get_dashboard_data',
      arguments: state.selectedConvId ? { conversationId: state.selectedConvId } : {},
    });
    if (res?.structuredContent) {
      const nextSig = computeDataSig(res.structuredContent);
      const changed = nextSig !== state.dataSig || !state.data;
      applyIncomingData(res.structuredContent);
      state.loading = false;
      if (force || changed) render();
      return;
    }
  } catch (err) {
    state.error = 'Không thể làm mới dữ liệu: ' + (err?.message || String(err));
    state.loading = false;
    render();
    return;
  }
  state.loading = false;
  if (force) render();
}

function syncTimer() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (state.autoRefresh) {
    refreshTimer = setInterval(() => {
      if (!document.hidden) refreshData(false);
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
  if (!state.data) render();
};

app.ontoolresult = (result) => {
  state.loading = false;
  if (result?.structuredContent) {
    applyIncomingData(
      result.structuredContent,
      result.structuredContent.initialTab
    );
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
