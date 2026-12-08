// 鱼泡AI求职助手 v2.1 - Background Service Worker
// 负责：AI 加减分筛选 (aiFiltering)、AI 招呼语生成 (aiGreeting)、飞书多维表格自动建表与批量同步、桌面通知及跨标签页聊天协作

const PENDING_CHAT_KEY = 'yp_pending_chat_task';
const FEISHU_BASE = 'https://open.feishu.cn/open-apis';
const feishuTokenCache = new Map(); // key: appId -> { token, expireAt }

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['yp_applied_map'], (res) => {
    if (!res.yp_applied_map) {
      chrome.storage.local.set({ yp_applied_map: {} });
    }
  });
});

function buildChatCompletionsUrl(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (u.endsWith('/chat/completions')) return u;
  return `${u}/chat/completions`;
}

function stripThink(rawText) {
  return String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

function extractJsonObject(rawText) {
  const cleaned = stripThink(rawText);
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const objMatch = candidate.match(/\{[\s\S]*\}/);
  if (!objMatch) return null;
  try {
    return JSON.parse(objMatch[0]);
  } catch (_) {
    return null;
  }
}

async function callOpenAICompatible({ baseUrl, apiKey, model, messages, temperature = 0.25, disableThinking = true, externalSignal = null }) {
  const endpoint = buildChatCompletionsUrl(baseUrl);
  if (!endpoint) throw new Error('API Base URL 不能为空');
  if (!model) throw new Error('模型名称不能为空');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && String(apiKey).trim()) {
    headers['Authorization'] = `Bearer ${String(apiKey).trim()}`;
  }

  const isZhipu = /bigmodel\.cn/i.test(endpoint);
  const sendRequest = async (mode) => {
    const body = {
      model: String(model).trim(),
      messages,
      temperature
    };
    if (mode === 'disable_thinking') {
      body.thinking = { type: 'disabled' };
    } else if (mode === 'low_effort') {
      body.reasoning_effort = 'low';
    }
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort('USER_CANCELLED');
    if (externalSignal) {
      if (externalSignal.aborted) throw new Error('请求已取消');
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort('TIMEOUT'), 120000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(body)
      });
      const text = await resp.text();
      return { ok: resp.ok, status: resp.status, text };
    } catch (err) {
      if (controller.signal.aborted) {
        if (controller.signal.reason === 'USER_CANCELLED') {
          throw new Error('任务已手动停止，请求已取消');
        }
        throw new Error('AI 请求超时（超过 120 秒无响应，建议换更快模型或检查模型名/Key）');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  let res = await sendRequest(isZhipu && disableThinking ? 'disable_thinking' : 'plain');
  // 若该模型不支持 thinking.disabled（返回 400），自动依次降级为 reasoning_effort=low -> 纯请求
  if (!res.ok && res.status === 400 && isZhipu && disableThinking) {
    res = await sendRequest('low_effort');
  }
  if (!res.ok && res.status === 400 && isZhipu && disableThinking) {
    res = await sendRequest('plain');
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 180)}`);
  }
  let data;
  try {
    data = JSON.parse(res.text);
  } catch (_) {
    throw new Error(`返回非 JSON: ${res.text.slice(0, 160)}`);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('模型返回内容为空');
  return String(content);
}

// ==================== 长连接 Port 处理 AI 请求（防止 MV3 Service Worker 30s 休眠） ====================
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'yp-ai-port') return;
  const abortCtrl = new AbortController();
  let heartbeat = null;
  let closed = false;

  const cleanup = () => {
    closed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  port.onDisconnect.addListener(() => {
    cleanup();
    abortCtrl.abort();
  });

  port.onMessage.addListener(async (msg) => {
    if (!msg || !msg.type) return;
    const t0 = Date.now();
    // 每 8 秒发送一次心跳，保证 Service Worker 持续活跃且让前端显示实时等待秒数
    heartbeat = setInterval(() => {
      if (closed) return;
      try {
        port.postMessage({ type: 'HEARTBEAT', elapsedSec: Math.round((Date.now() - t0) / 1000) });
      } catch (_) {
        cleanup();
      }
    }, 8000);

    const safePost = (payload) => {
      cleanup();
      try {
        port.postMessage(payload);
      } catch (_) {}
    };

    try {
      if (msg.type === 'AI_TEST_CONNECTION') {
        const content = await callOpenAICompatible({
          baseUrl: msg.baseUrl,
          apiKey: msg.apiKey,
          model: msg.model,
          disableThinking: msg.disableThinking !== false,
          externalSignal: abortCtrl.signal,
          messages: [
            { role: 'system', content: '你是连接测试助手，请只回复 OK。' },
            { role: 'user', content: 'ping' }
          ],
          temperature: 0
        });
        safePost({
          type: 'RESULT',
          ok: true,
          reply: stripThink(content).slice(0, 60),
          elapsedSec: ((Date.now() - t0) / 1000).toFixed(1)
        });
      } else if (msg.type === 'AI_FILTER_JOB') {
        const raw = await callOpenAICompatible({
          baseUrl: msg.baseUrl,
          apiKey: msg.apiKey,
          model: msg.model,
          disableThinking: msg.disableThinking !== false,
          externalSignal: abortCtrl.signal,
          messages: msg.messages,
          temperature: 0.2
        });
        const parsed = extractJsonObject(raw);
        if (!parsed || (!Array.isArray(parsed.positive) && !Array.isArray(parsed.negative))) {
          safePost({
            type: 'RESULT',
            ok: false,
            error: `AI 返回非标准加减分 JSON: ${stripThink(raw).slice(0, 140)}`
          });
          return;
        }
        const positive = Array.isArray(parsed.positive) ? parsed.positive : [];
        const negative = Array.isArray(parsed.negative) ? parsed.negative : [];
        const posSum = positive.reduce((acc, it) => acc + Math.abs(Number(it?.score) || 0), 0);
        const negSum = negative.reduce((acc, it) => acc + Math.abs(Number(it?.score) || 0), 0);
        safePost({
          type: 'RESULT',
          ok: true,
          totalScore: posSum - negSum,
          posSum,
          negSum,
          positive,
          negative,
          elapsedSec: ((Date.now() - t0) / 1000).toFixed(1)
        });
      } else if (msg.type === 'AI_GENERATE_GREETING') {
        const raw = await callOpenAICompatible({
          baseUrl: msg.baseUrl,
          apiKey: msg.apiKey,
          model: msg.model,
          disableThinking: msg.disableThinking !== false,
          externalSignal: abortCtrl.signal,
          messages: msg.messages,
          temperature: 0.55
        });
        const greeting = stripThink(raw)
          .replace(/^```[\s\S]*?\n|```$/g, '')
          .replace(/^["'“”]+|["'“”]+$/g, '')
          .replace(/[*>#`]/g, '')
          .trim()
          .slice(0, 290);
        if (!greeting) {
          safePost({ type: 'RESULT', ok: false, error: 'AI 生成招呼语为空' });
          return;
        }
        safePost({
          type: 'RESULT',
          ok: true,
          greeting,
          elapsedSec: ((Date.now() - t0) / 1000).toFixed(1)
        });
      }
    } catch (err) {
      safePost({ type: 'RESULT', ok: false, error: err?.message || String(err) });
    }
  });
});

// ==================== 飞书多维表格开放平台 API ====================
async function feishuFetch(endpoint, token, options = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {})
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const resp = await fetch(`${FEISHU_BASE}${endpoint}`, {
      ...options,
      headers,
      signal: controller.signal
    });
    const text = await resp.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error(`飞书返回非 JSON (HTTP ${resp.status}): ${text.slice(0, 140)}`);
    }
    if (!resp.ok || data.code !== 0) {
      throw new Error(`飞书API失败 (code=${data.code}): ${data.msg || text.slice(0, 160)}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function getFeishuTenantToken(appId, appSecret, forceRefresh = false) {
  const id = String(appId || '').trim();
  const secret = String(appSecret || '').trim();
  if (!id || !secret) throw new Error('请先填写飞书 App ID 和 App Secret');

  const cacheKey = `${id}:${secret.slice(0, 6)}`;
  const cached = feishuTokenCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() < cached.expireAt) {
    return cached.token;
  }

  const res = await feishuFetch('/auth/v3/tenant_access_token/internal', null, {
    method: 'POST',
    body: JSON.stringify({ app_id: id, app_secret: secret })
  });
  const token = res.tenant_access_token;
  if (!token) throw new Error('未获取到 tenant_access_token');
  const ttlSec = Math.max(300, (Number(res.expire) || 7200) - 300);
  feishuTokenCache.set(cacheKey, { token, expireAt: Date.now() + ttlSec * 1000 });
  return token;
}

// 支持直接填 App Token，或粘贴飞书多维表格 URL / 知识库 Wiki 多维表格 URL
async function resolveFeishuAppToken(rawInput, token) {
  const raw = String(rawInput || '').trim();
  if (!raw) throw new Error('请先填写多维表格 App Token（或粘贴多维表格链接）');

  const baseMatch = raw.match(/\/base\/([A-Za-z0-9]+)/);
  if (baseMatch) return baseMatch[1];

  const wikiMatch = raw.match(/\/wiki\/([A-Za-z0-9]+)/);
  if (wikiMatch) {
    const nodeRes = await feishuFetch(`/wiki/v2/spaces/get_node?token=${encodeURIComponent(wikiMatch[1])}`, token);
    const objToken = nodeRes.data?.node?.obj_token;
    const objType = nodeRes.data?.node?.obj_type;
    if (!objToken || objType !== 'bitable') {
      throw new Error('该知识库链接不是多维表格节点，请确认链接或直接填写 App Token');
    }
    return objToken;
  }

  // 去掉可能附带的 query 参数
  return raw.split(/[?#]/)[0].trim();
}

const FEISHU_TEMPLATE_FIELDS = [
  { field_name: '岗位名称', type: 1 },
  { field_name: '公司名称', type: 1 },
  { field_name: '薪资', type: 1 },
  { field_name: '工作地点', type: 1 },
  { field_name: '经验学历', type: 1 },
  { field_name: '招聘人', type: 1 },
  {
    field_name: '处理结果',
    type: 3,
    property: {
      options: [
        { name: '已投递' },
        { name: '试跑命中' },
        { name: 'AI淘汰' },
        { name: '规则跳过' },
        { name: '投递失败' }
      ]
    }
  },
  { field_name: '投递动作', type: 1 },
  { field_name: 'AI评分', type: 2 },
  { field_name: '评估/跳过原因', type: 1 },
  { field_name: 'AI招呼语', type: 1 },
  { field_name: '处理时间', type: 1 },
  { field_name: '岗位链接', type: 15 },
  { field_name: '岗位ID', type: 1 }
];

async function createFeishuTemplateTable({ appId, appSecret, appToken, tableName }) {
  const token = await getFeishuTenantToken(appId, appSecret);
  const resolvedAppToken = await resolveFeishuAppToken(appToken, token);
  const name = String(tableName || '鱼泡AI求职记录').trim();

  // 先尝试检查是否存在同名模板表（若未开读取权限 99991672 则直接新建）
  try {
    const listRes = await feishuFetch(
      `/bitable/v1/apps/${encodeURIComponent(resolvedAppToken)}/tables?page_size=100`,
      token
    );
    const existing = (listRes.data?.items || []).find((t) => t.name === name);
    if (existing?.table_id) {
      return {
        appToken: resolvedAppToken,
        tableId: existing.table_id,
        tableName: existing.name,
        reused: true
      };
    }
  } catch (e) {
    if (!String(e.message).includes('99991672')) {
      throw e;
    }
  }

  const createRes = await feishuFetch(`/bitable/v1/apps/${encodeURIComponent(resolvedAppToken)}/tables`, token, {
    method: 'POST',
    body: JSON.stringify({
      table: {
        name,
        default_view_name: '全部求职记录',
        fields: FEISHU_TEMPLATE_FIELDS
      }
    })
  });
  const tableId = createRes.data?.table_id;
  if (!tableId) throw new Error('建表成功但未返回 table_id');
  return { appToken: resolvedAppToken, tableId, tableName: name, reused: false };
}

function toFeishuRecordFields(item) {
  const fields = {
    '岗位名称': String(item.jobName || ''),
    '公司名称': String(item.companyName || ''),
    '薪资': String(item.salary || ''),
    '工作地点': String(item.address || ''),
    '经验学历': String(item.expEdu || ''),
    '招聘人': String(item.hrInfo || ''),
    '处理结果': String(item.resultStatus || '已投递'),
    '投递动作': String(item.action || ''),
    '评估/跳过原因': String(item.reason || ''),
    'AI招呼语': String(item.aiGreeting || ''),
    '处理时间': String(item.time || ''),
    '岗位ID': String(item.jobId || '')
  };
  if (typeof item.aiScore === 'number' && Number.isFinite(item.aiScore)) {
    fields['AI评分'] = item.aiScore;
  }
  if (item.url && /^https?:\/\//i.test(item.url)) {
    fields['岗位链接'] = { text: '查看岗位', link: item.url };
  }
  return fields;
}

async function syncRecordsToFeishu({ appId, appSecret, appToken, tableId, records }) {
  if (!Array.isArray(records) || records.length === 0) {
    return { synced: 0 };
  }
  const tid = String(tableId || '').trim();
  if (!tid) throw new Error('请先填写 Table ID 或点击「自动创建模板表」');

  const token = await getFeishuTenantToken(appId, appSecret);
  const resolvedAppToken = await resolveFeishuAppToken(appToken, token);

  let synced = 0;
  const chunkSize = 100;
  for (let i = 0; i < records.length; i += chunkSize) {
    const slice = records.slice(i, i + chunkSize).map((item) => ({ fields: toFeishuRecordFields(item) }));
    await feishuFetch(
      `/bitable/v1/apps/${encodeURIComponent(resolvedAppToken)}/tables/${encodeURIComponent(tid)}/records/batch_create`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ records: slice })
      }
    );
    synced += slice.length;
  }
  return { synced, appToken: resolvedAppToken };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'AI_TEST_CONNECTION') {
    const t0 = Date.now();
    callOpenAICompatible({
      baseUrl: msg.baseUrl,
      apiKey: msg.apiKey,
      model: msg.model,
      disableThinking: msg.disableThinking !== false,
      messages: [
        { role: 'system', content: '你是连接测试助手，请只回复 OK。' },
        { role: 'user', content: 'ping' }
      ],
      temperature: 0
    })
      .then((content) =>
        sendResponse({ ok: true, reply: stripThink(content).slice(0, 60), elapsedSec: ((Date.now() - t0) / 1000).toFixed(1) })
      )
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // AI 加减分筛选：返回 { positive: [{reason, score}], negative: [{reason, score}] }
  if (msg.type === 'AI_FILTER_JOB') {
    const t0 = Date.now();
    callOpenAICompatible({
      baseUrl: msg.baseUrl,
      apiKey: msg.apiKey,
      model: msg.model,
      disableThinking: msg.disableThinking !== false,
      messages: msg.messages,
      temperature: 0.2
    })
      .then((raw) => {
        const parsed = extractJsonObject(raw);
        if (!parsed || (!Array.isArray(parsed.positive) && !Array.isArray(parsed.negative))) {
          sendResponse({ ok: false, error: `AI 返回非标准加减分 JSON: ${stripThink(raw).slice(0, 140)}` });
          return;
        }
        const positive = Array.isArray(parsed.positive) ? parsed.positive : [];
        const negative = Array.isArray(parsed.negative) ? parsed.negative : [];
        const posSum = positive.reduce((acc, it) => acc + Math.abs(Number(it?.score) || 0), 0);
        const negSum = negative.reduce((acc, it) => acc + Math.abs(Number(it?.score) || 0), 0);
        const totalScore = posSum - negSum;
        sendResponse({
          ok: true,
          totalScore,
          posSum,
          negSum,
          positive,
          negative,
          elapsedSec: ((Date.now() - t0) / 1000).toFixed(1)
        });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // AI 纯文本打招呼语生成
  if (msg.type === 'AI_GENERATE_GREETING') {
    const t0 = Date.now();
    callOpenAICompatible({
      baseUrl: msg.baseUrl,
      apiKey: msg.apiKey,
      model: msg.model,
      disableThinking: msg.disableThinking !== false,
      messages: msg.messages,
      temperature: 0.55
    })
      .then((raw) => {
        const greeting = stripThink(raw)
          .replace(/^```[\s\S]*?\n|```$/g, '')
          .replace(/^["'“”]+|["'“”]+$/g, '')
          .replace(/[*>#`]/g, '')
          .trim()
          .slice(0, 290);
        if (!greeting) {
          sendResponse({ ok: false, error: 'AI 生成招呼语为空' });
          return;
        }
        sendResponse({ ok: true, greeting, elapsedSec: ((Date.now() - t0) / 1000).toFixed(1) });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'FEISHU_TEST_CONNECTION') {
    (async () => {
      const token = await getFeishuTenantToken(msg.appId, msg.appSecret, true);
      let resolvedAppToken = '';
      if (msg.appToken && String(msg.appToken).trim()) {
        resolvedAppToken = await resolveFeishuAppToken(msg.appToken, token);
      }
      return { ok: true, resolvedAppToken };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'FEISHU_CREATE_TEMPLATE_TABLE') {
    createFeishuTemplateTable({
      appId: msg.appId,
      appSecret: msg.appSecret,
      appToken: msg.appToken,
      tableName: msg.tableName
    })
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'FEISHU_SYNC_RECORDS') {
    syncRecordsToFeishu({
      appId: msg.appId,
      appSecret: msg.appSecret,
      appToken: msg.appToken,
      tableId: msg.tableId,
      records: msg.records
    })
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'NOTIFY') {
    try {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: msg.title || '鱼泡AI求职助手',
        message: msg.message || ''
      });
    } catch (_) {
      // 忽略通知权限异常
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'SET_PENDING_CHAT') {
    const task = {
      jobId: msg.jobId || '',
      jobTitle: msg.jobTitle || '',
      greeting: msg.greeting || '',
      autoCloseChatTab: Boolean(msg.autoCloseChatTab),
      sourceTabId: sender?.tab?.id || null,
      createdAt: Date.now()
    };
    chrome.storage.local.set({ [PENDING_CHAT_KEY]: task }, () => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'CLEAR_PENDING_CHAT') {
    chrome.storage.local.remove(PENDING_CHAT_KEY, () => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'CHAT_GREETING_DONE') {
    const chatTabId = sender?.tab?.id;
    chrome.storage.local.get([PENDING_CHAT_KEY], (res) => {
      const task = res[PENDING_CHAT_KEY];
      chrome.storage.local.remove(PENDING_CHAT_KEY);

      if (task && task.sourceTabId) {
        chrome.tabs.sendMessage(
          task.sourceTabId,
          {
            type: 'CHAT_TASK_RESULT',
            ok: Boolean(msg.ok),
            detail: msg.detail || '',
            jobId: task.jobId
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      }

      if (task && task.autoCloseChatTab && chatTabId && chatTabId !== task.sourceTabId) {
        setTimeout(() => {
          chrome.tabs.remove(chatTabId, () => {
            void chrome.runtime.lastError;
          });
        }, 1200);
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'OPEN_YUPAO_TAB') {
    const url = msg.url || 'https://www.yupao.com/';
    chrome.tabs.create({ url }, (tab) => {
      sendResponse({ ok: true, tabId: tab?.id });
    });
    return true;
  }
});

chrome.tabs.onCreated.addListener(() => {
  chrome.storage.local.get([PENDING_CHAT_KEY], (res) => {
    const task = res[PENDING_CHAT_KEY];
    if (task && Date.now() - task.createdAt > 30000) {
      chrome.storage.local.remove(PENDING_CHAT_KEY);
    }
  });
});
