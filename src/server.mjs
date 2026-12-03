import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://context-monitor/app.html';
const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

// In-memory cache keyed by transcript path -> { mtimeMs, size, parsed }
const transcriptCache = new Map();

function estimateCostUsd(model, inputTokens, cacheReadTokens, outputTokens) {
  const m = String(model || '').toLowerCase();
  let inRate = 1.25;
  let cacheRate = 0.3125;
  let outRate = 10.0;

  if (m.includes('flash-lite') || m.includes('flash_lite')) {
    inRate = 0.1;
    cacheRate = 0.025;
    outRate = 0.4;
  } else if (m.includes('flash')) {
    inRate = 0.3;
    cacheRate = 0.075;
    outRate = 2.5;
  }

  return (
    (inputTokens * inRate + cacheReadTokens * cacheRate + outputTokens * outRate) /
    1_000_000
  );
}

function toLocalDateKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function extractTitleFromUserInput(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw;
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 72) text = text.slice(0, 71) + '…';
  return text;
}

async function parseTranscript(convId, filePath, stat) {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.parsed;
  }

  const raw = await fs.readFile(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);

  let title = '';
  let firstTimestamp = null;
  let lastTimestamp = null;
  const turns = [];

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.created_at) {
      if (!firstTimestamp) firstTimestamp = obj.created_at;
      lastTimestamp = obj.created_at;
    }

    if (!title && obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      title = extractTitleFromUserInput(obj.content);
    }

    const hasTokens =
      obj.input_tokens !== undefined ||
      obj.cache_read_tokens !== undefined ||
      obj.output_tokens !== undefined;

    if (obj.type === 'PLANNER_RESPONSE' || hasTokens) {
      const inputTokens = Number(obj.input_tokens || 0);
      const cacheReadTokens = Number(obj.cache_read_tokens || 0);
      const outputTokens = Number(obj.output_tokens || 0);
      const totalContext = inputTokens + cacheReadTokens;
      const model = obj.model || 'unknown';
      const toolNames = Array.isArray(obj.tool_calls)
        ? obj.tool_calls.map((t) => t?.name).filter(Boolean)
        : [];

      const prev = turns[turns.length - 1];
      let cacheDrop = false;
      if (prev && prev.totalContext >= 10_000) {
        const dtMs =
          obj.created_at && prev.timestamp
            ? Date.parse(obj.created_at) - Date.parse(prev.timestamp)
            : Infinity;
        if (
          dtMs >= 0 &&
          dtMs <= 10 * 60 * 1000 &&
          cacheReadTokens < prev.totalContext * 0.5 &&
          inputTokens > prev.inputTokens * 1.5
        ) {
          cacheDrop = true;
        }
      }

      turns.push({
        stepIndex: Number(obj.step_index ?? turns.length),
        timestamp: obj.created_at || null,
        model,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalContext,
        cacheHitRate: totalContext > 0 ? cacheReadTokens / totalContext : 0,
        costUsd: estimateCostUsd(model, inputTokens, cacheReadTokens, outputTokens),
        toolNames,
        cacheDrop,
      });
    }
  }

  let sumInput = 0;
  let sumCache = 0;
  let sumOutput = 0;
  let sumCost = 0;
  let cacheDropCount = 0;
  let maxContext = 0;

  for (const t of turns) {
    sumInput += t.inputTokens;
    sumCache += t.cacheReadTokens;
    sumOutput += t.outputTokens;
    sumCost += t.costUsd;
    if (t.cacheDrop) cacheDropCount += 1;
    if (t.totalContext > maxContext) maxContext = t.totalContext;
  }

  const latest = turns[turns.length - 1] || null;
  const totalInAll = sumInput + sumCache;

  const parsed = {
    id: convId,
    title: title || convId.slice(0, 8),
    mtimeMs: stat.mtimeMs,
    firstTimestamp,
    lastTimestamp: lastTimestamp || new Date(stat.mtimeMs).toISOString(),
    model: latest?.model || 'unknown',
    turnCount: turns.length,
    latestContext: latest?.totalContext || 0,
    latestInput: latest?.inputTokens || 0,
    latestCacheRead: latest?.cacheReadTokens || 0,
    latestOutput: latest?.outputTokens || 0,
    latestCacheHitRate: latest?.cacheHitRate || 0,
    maxContext,
    sumInput,
    sumCache,
    sumOutput,
    avgCacheHitRate: totalInAll > 0 ? sumCache / totalInAll : 0,
    costUsd: sumCost,
    cacheDropCount,
    turns,
  };

  transcriptCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    parsed,
  });

  return parsed;
}

async function loadAllConversations() {
  let entries;
  try {
    entries = await fs.readdir(BRAIN_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory()) return;
      const logPath = path.join(
        BRAIN_DIR,
        entry.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      try {
        const stat = await fs.stat(logPath);
        if (!stat.isFile() || stat.size === 0) return;
        const parsed = await parseTranscript(entry.name, logPath, stat);
        if (parsed.turnCount > 0) {
          results.push(parsed);
        }
      } catch {
        // Skip directories without transcript.jsonl
      }
    })
  );

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

async function buildDashboardData(requestedConvId) {
  const all = await loadAllConversations();

  let totalRequests = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;
  let totalCacheDrops = 0;

  const modelMap = new Map();
  const dailyMap = new Map();

  for (const conv of all) {
    totalRequests += conv.turnCount;
    totalInput += conv.sumInput;
    totalCacheRead += conv.sumCache;
    totalOutput += conv.sumOutput;
    totalCostUsd += conv.costUsd;
    totalCacheDrops += conv.cacheDropCount;

    for (const t of conv.turns) {
      const m = modelMap.get(t.model) || {
        model: t.model,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      m.requests += 1;
      m.inputTokens += t.inputTokens;
      m.cacheReadTokens += t.cacheReadTokens;
      m.outputTokens += t.outputTokens;
      m.costUsd += t.costUsd;
      modelMap.set(t.model, m);

      if (t.timestamp) {
        const day = toLocalDateKey(t.timestamp);
        const d = dailyMap.get(day) || {
          date: day,
          requests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          cacheDropCount: 0,
          modelsMap: new Map(),
          convsMap: new Map(),
        };
        const turnTotal = t.inputTokens + t.cacheReadTokens + t.outputTokens;
        d.requests += 1;
        d.inputTokens += t.inputTokens;
        d.cacheReadTokens += t.cacheReadTokens;
        d.outputTokens += t.outputTokens;
        d.totalTokens += turnTotal;
        d.costUsd += t.costUsd;
        if (t.cacheDrop) d.cacheDropCount += 1;

        const dm = d.modelsMap.get(t.model) || {
          model: t.model,
          requests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
        };
        dm.requests += 1;
        dm.inputTokens += t.inputTokens;
        dm.cacheReadTokens += t.cacheReadTokens;
        dm.outputTokens += t.outputTokens;
        dm.totalTokens += turnTotal;
        dm.costUsd += t.costUsd;
        d.modelsMap.set(t.model, dm);

        const dc = d.convsMap.get(conv.id) || {
          id: conv.id,
          title: conv.title,
          model: t.model,
          requests: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          lastTimestamp: t.timestamp,
        };
        dc.requests += 1;
        dc.model = t.model;
        dc.inputTokens += t.inputTokens;
        dc.cacheReadTokens += t.cacheReadTokens;
        dc.outputTokens += t.outputTokens;
        dc.totalTokens += turnTotal;
        dc.costUsd += t.costUsd;
        if (t.timestamp > dc.lastTimestamp) dc.lastTimestamp = t.timestamp;
        d.convsMap.set(conv.id, dc);

        dailyMap.set(day, d);
      }
    }
  }

  const selected =
    (requestedConvId && all.find((c) => c.id === requestedConvId)) || all[0] || null;

  const conversations = all.slice(0, 60).map((c) => ({
    id: c.id,
    title: c.title,
    model: c.model,
    lastTimestamp: c.lastTimestamp,
    turnCount: c.turnCount,
    latestContext: c.latestContext,
    maxContext: c.maxContext,
    sumInput: c.sumInput,
    sumCache: c.sumCache,
    sumOutput: c.sumOutput,
    avgCacheHitRate: c.avgCacheHitRate,
    costUsd: c.costUsd,
    cacheDropCount: c.cacheDropCount,
  }));

  const selectedConversation = selected
    ? {
        id: selected.id,
        title: selected.title,
        model: selected.model,
        lastTimestamp: selected.lastTimestamp,
        turnCount: selected.turnCount,
        latestContext: selected.latestContext,
        latestInput: selected.latestInput,
        latestCacheRead: selected.latestCacheRead,
        latestOutput: selected.latestOutput,
        latestCacheHitRate: selected.latestCacheHitRate,
        maxContext: selected.maxContext,
        sumInput: selected.sumInput,
        sumCache: selected.sumCache,
        sumOutput: selected.sumOutput,
        avgCacheHitRate: selected.avgCacheHitRate,
        costUsd: selected.costUsd,
        cacheDropCount: selected.cacheDropCount,
        turns: selected.turns.slice(-200),
      }
    : null;

  const models = Array.from(modelMap.values()).sort(
    (a, b) =>
      b.inputTokens +
      b.cacheReadTokens +
      b.outputTokens -
      (a.inputTokens + a.cacheReadTokens + a.outputTokens)
  );

  const daily = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(({ modelsMap, convsMap, ...d }) => {
      const inAll = d.inputTokens + d.cacheReadTokens;
      return {
        ...d,
        cacheHitRate: inAll > 0 ? d.cacheReadTokens / inAll : 0,
        models: Array.from(modelsMap.values()).sort(
          (a, b) => b.totalTokens - a.totalTokens
        ),
        conversations: Array.from(convsMap.values())
          .sort((a, b) => b.totalTokens - a.totalTokens)
          .slice(0, 30)
          .map((c) => {
            const cInAll = c.inputTokens + c.cacheReadTokens;
            return {
              ...c,
              cacheHitRate: cInAll > 0 ? c.cacheReadTokens / cInAll : 0,
            };
          }),
      };
    });

  const totalAllIn = totalInput + totalCacheRead;

  return {
    updatedAt: new Date().toISOString(),
    conversations,
    selectedConversation,
    overview: {
      totalConversations: all.length,
      totalRequests,
      totalInput,
      totalCacheRead,
      totalOutput,
      avgCacheHitRate: totalAllIn > 0 ? totalCacheRead / totalAllIn : 0,
      totalCostUsd,
      totalCacheDrops,
      models,
      daily,
    },
  };
}

async function readAppHtml() {
  const htmlPath =
    process.env.CONTEXT_MONITOR_HTML || path.join(__dirname, 'app.html');
  return fs.readFile(htmlPath, 'utf8');
}

const server = new McpServer({
  name: 'context-monitor',
  version: '1.0.0',
});

server.registerResource(
  'context-monitor-ui',
  APP_URI,
  {
    title: 'Context Monitor UI',
    description: 'Local read-only context window and token usage dashboard',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: await readAppHtml(),
      },
    ],
  })
);

server.registerTool(
  'open_context_monitor',
  {
    title: 'Context Monitor',
    description:
      'Open the local read-only Context & Cache Monitor dashboard (side pane or sidebar).',
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe('Optional conversation ID to focus initially'),
      tab: z
        .enum(['session', 'overview', 'daily'])
        .optional()
        .describe('Initial tab: session, overview, or daily'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Context Monitor' },
          { type: 'global', title: 'Context Monitor' },
        ],
      },
    },
  },
  async (args = {}) => {
    const data = await buildDashboardData(args?.conversationId);
    const sel = data.selectedConversation;
    const summaryText = sel
      ? `Context Monitor opened. Latest conversation "${sel.title}" (${sel.model}): ${sel.latestContext.toLocaleString()} context tokens (${(sel.latestCacheHitRate * 100).toFixed(1)}% cache hit), ${sel.turnCount} model turns.`
      : 'Context Monitor opened. No local transcript logs found yet.';

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: {
        initialTab: args?.tab || 'session',
        ...data,
      },
    };
  }
);

server.registerTool(
  'get_dashboard_data',
  {
    title: 'Get Dashboard Data',
    description: 'Fetch refreshed local context and usage metrics (app-only).',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args = {}) => {
    const data = await buildDashboardData(args?.conversationId);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: data,
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
