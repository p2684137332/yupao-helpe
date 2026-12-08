// 鱼泡AI求职助手 v2.0 - Background Service Worker
// 负责：AI 加减分筛选 (aiFiltering)、AI 招呼语生成 (aiGreeting)、桌面通知及跨标签页聊天协作

const PENDING_CHAT_KEY = 'yp_pending_chat_task';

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

async function callOpenAICompatible({ baseUrl, apiKey, model, messages, temperature = 0.25 }) {
  const endpoint = buildChatCompletionsUrl(baseUrl);
  if (!endpoint) throw new Error('API Base URL 不能为空');
  if (!model) throw new Error('模型名称不能为空');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && String(apiKey).trim()) {
    headers['Authorization'] = `Bearer ${String(apiKey).trim()}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: String(model).trim(),
        messages,
        temperature
      })
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 180)}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error(`返回非 JSON: ${text.slice(0, 160)}`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('模型返回内容为空');
    return String(content);
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'AI_TEST_CONNECTION') {
    callOpenAICompatible({
      baseUrl: msg.baseUrl,
      apiKey: msg.apiKey,
      model: msg.model,
      messages: [
        { role: 'system', content: '你是连接测试助手，请只回复 OK。' },
        { role: 'user', content: 'ping' }
      ],
      temperature: 0
    })
      .then((content) => sendResponse({ ok: true, reply: stripThink(content).slice(0, 60) }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // AI 加减分筛选：返回 { positive: [{reason, score}], negative: [{reason, score}] }
  if (msg.type === 'AI_FILTER_JOB') {
    callOpenAICompatible({
      baseUrl: msg.baseUrl,
      apiKey: msg.apiKey,
      model: msg.model,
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
          negative
        });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // AI 纯文本打招呼语生成
  if (msg.type === 'AI_GENERATE_GREETING') {
    callOpenAICompatible({
      baseUrl: msg.baseUrl,
      apiKey: msg.apiKey,
      model: msg.model,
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
        sendResponse({ ok: true, greeting });
      })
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
