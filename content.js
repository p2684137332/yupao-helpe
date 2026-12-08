// 鱼泡AI求职助手 v2.0 - 核心 Content Script
// 支持：多维度规则过滤、JSON配置导入导出、同公司/同HR去重、7天缓存、加减分制 aiFiltering 与 aiGreeting

(() => {
  if (window.__YP_AUTO_APPLY_LOADED__) return;
  window.__YP_AUTO_APPLY_LOADED__ = true;

  const EXT_VERSION = chrome.runtime.getManifest?.().version || '2.1.4';

  const STORAGE_KEYS = {
    CONFIG: 'yp_ai_helper_config_v2',
    APPLIED: 'yp_applied_map',
    COMPANY_MAP: 'yp_company_applied_map',
    HR_MAP: 'yp_hr_applied_map',
    CACHE_MAP: 'yp_scan_cache_map',
    FEISHU_QUEUE: 'yp_feishu_queue_v1',
    FEISHU_SYNCED: 'yp_feishu_synced_v1',
    PENDING_CHAT: 'yp_pending_chat_task',
    PANEL_POS: 'yp_panel_pos_v1'
  };

  const FEISHU_PERMISSIONS_JSON = JSON.stringify(
    {
      scopes: {
        tenant: [
          'bitable:app',
          'base:table:create',
          'base:table:read',
          'base:record:create',
          'base:record:retrieve',
          'base:record:update',
          'wiki:wiki:readonly'
        ],
        user: []
      }
    },
    null,
    2
  );

  const DEFAULT_AI_FILTERING_PROMPT = [
    {
      role: 'system',
      content: `## 角色
求职评委

最终只返回下面格式的纯JSON字符串，不要有任何其他字符，严禁使用markdown代码块包裹：

interface aiFilteringItem {
  reason: string; // 扣分或加分的理由
  score: number; // 分数变化 正整数 不需要+-正负符号
}

interface aiFiltering {
  negative: aiFilteringItem[]; // 扣分项
  positive: aiFilteringItem[]; // 加分项
}

## 求职者画像（请替换为你的真实背景）
3年相关岗位工作经验，本科，期望全职社招岗位。擅长核心业务落地与常用工具链，期望薪资合理、团队规范。

## 评分标准（可按个人诉求修改）

### 加分项（positive）
1. 岗位核心方向对口：加 15 分
2. 经验与学历要求匹配：加 10 分
3. 技能栈高度契合（命中2项及以上核心技能）：加 10 分
4. 薪资或福利良好（双休/五险一金齐全等）：加 5 分

### 扣分项（negative）
1. 岗位方向明显不符：扣 50 分
2. 经验或学历门槛明显过高：扣 40 分
3. 外包/驻场/兼职/培训招生/仅招实习生：扣 35 分
4. 薪资明显低于预期：扣 35 分`
    },
    {
      role: 'user',
      content: `## 待处理的岗位信息:
  <岗位信息>
  岗位名:{{ jobData.jobName }}   薪资: {{ jobData.salary }}
  学历要求: {{ jobData.degreeName }}    工作经验要求: {{ jobData.experienceName }}
  福利列表: {{ jobData.welfareList }}
  技能要求: {{ jobData.skills }}
  岗位标签:{{ jobData.jobLabels }}
    <岗位描述>
    {{ jobData.jobDescription }}
    <岗位描述/>
  </岗位信息>`
    }
  ];

  const DEFAULT_AI_GREETING_PROMPT = [
    {
      role: 'system',
      content: `你是求职者本人，正在鱼泡直聘上直接给 HR 发第一条打招呼消息。
必须严格遵守以下规则：
1. 只能直接输出发给 HR 的那一小段纯文本招呼语本身。
2. 严禁输出任何开场解释、说明、备注、多个版本、占位符（如[X]）或任何 Markdown 符号（严禁出现 *、>、#、\`、-）。
3. 只能根据 user 中提供的【我的简历】内容来写，严禁虚构简历里没有的技能。
4. 挑出简历里和岗位最匹配的 2-3 点来写，语气自然像真人聊天，80-130 字，结尾礼貌问一句是否方便发简历。`
    },
    {
      role: 'user',
      content: `【我的简历】（请替换为你的真实简历摘要）
- 基本情况：X年相关工作经验，本科学历，目前可随时到岗。
- 核心经验：请填写你的主要项目成果、负责模块与业务领域。
- 核心技能：请填写你熟练掌握的技术栈、工具或专业能力。

【待处理的岗位信息】
岗位名：{{ jobData.jobName }}
薪资：{{ jobData.salary }}
学历要求：{{ jobData.degreeName }}
技能要求：{{ jobData.skills }}
岗位标签：{{ jobData.jobLabels }}
岗位描述：
{{ jobData.jobDescription }}`
    }
  ];

  // 通用开源默认配置
  const DEFAULT_CONFIG = {
    actionMode: 'both', // 'resume' | 'chat' | 'both'
    dryRun: true, // 默认开启试跑预览，避免未配置前误投
    resumeNameKeyword: '', // 多份附件简历弹窗时优先匹配的关键词
    autoCloseChatTab: true,

    // ===== 筛选规则 =====
    company: {
      enable: true,
      include: false,
      value: ['人才服务', '人力', '劳务', '派遣']
    },
    jobTitle: {
      enable: true,
      include: false,
      value: ['实习', '兼职', '电销', '电话销售', '地推', '总监', '架构师']
    },
    jobContent: {
      enable: true,
      include: false,
      value: ['外包', '外派', '驻场', '培训招生']
    },
    hrPosition: {
      enable: false,
      include: true,
      value: []
    },
    jobAddress: {
      enable: false,
      include: true,
      value: []
    },
    salaryRange: {
      enable: false,
      value: [8, 25, false] // [minK, maxK, strict]
    },
    deliveryLimit: { value: 50 },
    activityFilter: { value: true },
    friendStatus: { value: true },
    sameCompanyFilter: { value: true, expire: 604800000 }, // 7天内同公司去重
    sameHrFilter: { value: true, expire: 0 }, // 永久同HR去重
    useCache: { value: true, expire: 604800000 }, // 7天内扫描结果缓存
    notification: { value: true },
    customGreeting: { enable: false, value: '' },
    delayDeliveryStarts: 3,
    delayDeliveryInterval: 8,
    delayDeliveryPageNext: 6,

    // 通勤测距（免地图 Key，基于鱼泡原生经纬度）
    homeCoord: '',
    maxDistanceKm: 0,

    // ===== AI 模型连接与双 AI 模块（默认关闭，填入 API Key 后开启） =====
    aiBaseUrl: 'https://api.deepseek.com/v1',
    aiApiKey: '',
    aiModel: 'deepseek-chat',
    aiDisableThinking: true,
    aiFiltering: {
      enable: false,
      score: 10,
      prompt: DEFAULT_AI_FILTERING_PROMPT
    },
    aiGreeting: {
      enable: false,
      prompt: DEFAULT_AI_GREETING_PROMPT
    },

    // ===== 飞书多维表格同步配置（密钥仅存本机浏览器） =====
    feishu: {
      enable: false,
      appId: '',
      appSecret: '',
      appToken: '',
      tableId: '',
      tableName: '鱼泡AI求职记录',
      onlyApplied: false,
      batchSize: 5
    }
  };

  const AI_PRESETS = {
    zhipu_coding: { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', model: 'glm-5.3-flash' },
    zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-72B-Instruct' },
    kimi: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' }
  };

  const CITY_PRESET_COORDS = {
    '': '',
    beijing: '39.9042,116.4074',
    shanghai: '31.2304,121.4737',
    guangzhou: '23.1291,113.2644',
    shenzhen: '22.5431,114.0579',
    hangzhou: '30.2741,120.1551',
    chengdu: '30.5728,104.0668',
    wuhan: '30.5928,114.3055',
    nanjing: '32.0603,118.7969'
  };

  const RISK_KEYWORDS = [
    '安全验证', '拖动滑块', '滑动拼图', '请完成验证', '人机验证',
    '操作过于频繁', '操作太频繁', '已达上限', '今日沟通次数',
    '沟通已达上限', '投递已达上限', '账号异常', '请先登录', '登录失效'
  ];

  const state = {
    config: structuredClone(DEFAULT_CONFIG),
    appliedMap: {},
    companyMap: {},
    hrMap: {},
    cacheMap: {},
    feishuQueue: [],
    feishuSyncedMap: {},
    feishuSyncing: false,
    activeAIPort: null,
    running: false,
    paused: false,
    stopRequested: false,
    collapsed: false,
    stats: { scanned: 0, applied: 0, skipped: 0, failed: 0 },
    logs: [],
    chatTaskResolver: null,
    ui: null
  };

  // ==================== 基础工具函数 ====================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function randomInt(min, max) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function nowTimeStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function splitWords(raw) {
    if (Array.isArray(raw)) return raw.map((s) => String(s || '').trim()).filter(Boolean);
    return String(raw || '')
      .split(/[,，\n;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function joinWords(arr) {
    return Array.isArray(arr) ? arr.join(',') : String(arr || '');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isChatPage() {
    return /^\/chat(\/|$)/.test(window.location.pathname);
  }

  function isListPage() {
    const main = document.querySelector('main');
    if (!main) return false;
    const leftCol = main.querySelector(':scope > div:first-child');
    const rightCol = main.querySelector(':scope > div:nth-child(2)');
    if (!leftCol || !rightCol) return false;
    return Boolean(leftCol.querySelector('[data-index]'));
  }

  function parseJobIdFromHref(href) {
    if (!href) return '';
    const m = String(href).match(/\/zhaogong\/(\d+)(?:\/|\.html|$)/);
    return m ? m[1] : '';
  }

  function parseCoord(str) {
    const parts = String(str || '')
      .split(/[,，\s]+/)
      .map((s) => parseFloat(s.trim()))
      .filter((n) => Number.isFinite(n));
    if (parts.length < 2) return null;
    let [a, b] = parts;
    if (a > 60 && b <= 60) [a, b] = [b, a];
    return { lat: a, lng: b };
  }

  function calcDistanceKm(lat1, lng1, lat2, lng2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return Number((2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));
  }

  // 解析鱼泡薪资 -> { minK, maxK, negotiable }
  function parseSalary(text) {
    const t = String(text || '').replace(/\s+/g, '');
    if (!t || /面议|薪资面议/.test(t)) return { minK: 0, maxK: 0, negotiable: true };

    const rangeMatch = t.match(
      /(\d+(?:\.\d+)?)\s*(万|千|k|K)?\s*[-~至]\s*(\d+(?:\.\d+)?)\s*(万|千|k|K|元)?(?:\/(月|天|日|时|小时|年))?/
    );
    if (rangeMatch) {
      const n1 = parseFloat(rangeMatch[1]);
      const u1 = rangeMatch[2] || '';
      const n2 = parseFloat(rangeMatch[3]);
      const u2 = rangeMatch[4] || '';
      const period = rangeMatch[5] || '月';
      const toK = (val, unit, fb) => {
        const u = (unit || fb || '').toLowerCase();
        if (u === '万') return val * 10;
        if (u === '千' || u === 'k') return val;
        if (u === '元' || val >= 100) return val / 1000;
        return val;
      };
      let minK = toK(n1, u1, u2);
      let maxK = toK(n2, u2, u1);
      if (period === '天' || period === '日') {
        minK *= 21.75;
        maxK *= 21.75;
      } else if (period === '时' || period === '小时') {
        minK *= 174;
        maxK *= 174;
      } else if (period === '年') {
        minK /= 12;
        maxK /= 12;
      }
      return { minK: Number(minK.toFixed(1)), maxK: Number(maxK.toFixed(1)), negotiable: false };
    }

    const singleMatch = t.match(/(\d+(?:\.\d+)?)\s*(万|千|k|K|元)(?:\/(月|天|日|时|小时|年))?/);
    if (singleMatch) {
      let val = parseFloat(singleMatch[1]);
      const unit = singleMatch[2].toLowerCase();
      const period = singleMatch[3] || '月';
      if (unit === '万') val *= 10;
      else if (unit === '元' || val >= 100) val /= 1000;
      if (period === '天' || period === '日') val *= 21.75;
      else if (period === '时' || period === '小时') val *= 174;
      else if (period === '年') val /= 12;
      const k = Number(val.toFixed(1));
      return { minK: k, maxK: k, negotiable: false };
    }
    return { minK: 0, maxK: 0, negotiable: true };
  }

  // 检查是否命中“低活跃”特征（activityFilter）
  function isInactiveHr(activityText, hasOnlineDot) {
    if (hasOnlineDot) return false;
    const t = String(activityText || '').trim();
    if (!t) return false; // 鱼泡部分岗位不展示活跃状态，默认不误杀
    if (/在线|刚刚|分钟前|小时前|今日|今天|昨日|昨天|[1-7]天前|[1-7]日内|本周/.test(t)) return false;
    if (/月前|半月|本月|30日|半年|年前|不活跃/.test(t)) return true;
    return false;
  }

  // 模板变量渲染：{{ jobData.xxx }}（自动截断超长 JD 节省 Token）
  function renderPromptMessages(promptList, jobData) {
    return (Array.isArray(promptList) ? promptList : []).map((m) => ({
      role: m.role || 'user',
      content: String(m.content || '').replace(/\{\{\s*jobData\.([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
        const val = jobData[key];
        if (Array.isArray(val)) return val.join(', ');
        const str = val == null ? '' : String(val);
        return key === 'jobDescription' ? str.slice(0, 1500) : str;
      })
    }));
  }

  // 合并导入 JSON 配置
  function mergeImportedConfigJson(rawObj) {
    if (!rawObj || typeof rawObj !== 'object') throw new Error('配置必须为 JSON 对象');
    const c = state.config;

    const copyFilter = (key) => {
      if (rawObj[key] && typeof rawObj[key] === 'object') {
        c[key] = {
          enable: Boolean(rawObj[key].enable),
          include: Boolean(rawObj[key].include),
          value: splitWords(rawObj[key].value)
        };
      }
    };
    ['company', 'jobTitle', 'jobContent', 'hrPosition', 'jobAddress'].forEach(copyFilter);

    if (rawObj.salaryRange && typeof rawObj.salaryRange === 'object') {
      const v = Array.isArray(rawObj.salaryRange.value) ? rawObj.salaryRange.value : [7, 25, false];
      c.salaryRange = {
        enable: Boolean(rawObj.salaryRange.enable),
        value: [Number(v[0]) || 0, Number(v[1]) || 0, Boolean(v[2])]
      };
    }
    if (rawObj.deliveryLimit && typeof rawObj.deliveryLimit.value === 'number') {
      c.deliveryLimit = { value: Math.max(1, rawObj.deliveryLimit.value) };
    }
    if (rawObj.activityFilter) c.activityFilter = { value: Boolean(rawObj.activityFilter.value) };
    if (rawObj.friendStatus) c.friendStatus = { value: Boolean(rawObj.friendStatus.value) };
    if (rawObj.notification) c.notification = { value: Boolean(rawObj.notification.value) };
    if (rawObj.sameCompanyFilter) {
      c.sameCompanyFilter = {
        value: Boolean(rawObj.sameCompanyFilter.value),
        expire: Number(rawObj.sameCompanyFilter.expire) || 0
      };
    }
    if (rawObj.sameHrFilter) {
      c.sameHrFilter = {
        value: Boolean(rawObj.sameHrFilter.value),
        expire: Number(rawObj.sameHrFilter.expire) || 0
      };
    }
    if (rawObj.useCache) {
      c.useCache = {
        value: Boolean(rawObj.useCache.value),
        expire: Number(rawObj.useCache.expire) || 0
      };
    }
    if (rawObj.customGreeting) {
      c.customGreeting = {
        enable: Boolean(rawObj.customGreeting.enable),
        value: String(rawObj.customGreeting.value || '')
      };
    }
    if (typeof rawObj.delayDeliveryStarts === 'number') c.delayDeliveryStarts = Math.max(0, rawObj.delayDeliveryStarts);
    if (typeof rawObj.delayDeliveryInterval === 'number') c.delayDeliveryInterval = Math.max(2, rawObj.delayDeliveryInterval);
    if (typeof rawObj.delayDeliveryPageNext === 'number') c.delayDeliveryPageNext = Math.max(2, rawObj.delayDeliveryPageNext);

    if (rawObj.aiFiltering && typeof rawObj.aiFiltering === 'object') {
      c.aiFiltering = {
        enable: Boolean(rawObj.aiFiltering.enable),
        score: Number.isFinite(Number(rawObj.aiFiltering.score)) ? Number(rawObj.aiFiltering.score) : 10,
        prompt: Array.isArray(rawObj.aiFiltering.prompt) && rawObj.aiFiltering.prompt.length > 0
          ? rawObj.aiFiltering.prompt
          : c.aiFiltering.prompt
      };
    }
    if (rawObj.aiGreeting && typeof rawObj.aiGreeting === 'object') {
      c.aiGreeting = {
        enable: Boolean(rawObj.aiGreeting.enable),
        prompt: Array.isArray(rawObj.aiGreeting.prompt) && rawObj.aiGreeting.prompt.length > 0
          ? rawObj.aiGreeting.prompt
          : c.aiGreeting.prompt
      };
    }
    // 兼容本插件自身的扩展字段
    if (typeof rawObj.aiBaseUrl === 'string') c.aiBaseUrl = rawObj.aiBaseUrl;
    if (typeof rawObj.aiApiKey === 'string') c.aiApiKey = rawObj.aiApiKey;
    if (typeof rawObj.aiModel === 'string') c.aiModel = rawObj.aiModel;
    if (typeof rawObj.homeCoord === 'string') c.homeCoord = rawObj.homeCoord;
    if (typeof rawObj.maxDistanceKm === 'number') c.maxDistanceKm = rawObj.maxDistanceKm;
    if (rawObj.feishu && typeof rawObj.feishu === 'object') {
      c.feishu = {
        ...c.feishu,
        enable: Boolean(rawObj.feishu.enable),
        appId: typeof rawObj.feishu.appId === 'string' ? rawObj.feishu.appId : c.feishu.appId,
        appSecret: typeof rawObj.feishu.appSecret === 'string' ? rawObj.feishu.appSecret : c.feishu.appSecret,
        appToken: typeof rawObj.feishu.appToken === 'string' ? rawObj.feishu.appToken : c.feishu.appToken,
        tableId: typeof rawObj.feishu.tableId === 'string' ? rawObj.feishu.tableId : c.feishu.tableId,
        tableName: typeof rawObj.feishu.tableName === 'string' && rawObj.feishu.tableName ? rawObj.feishu.tableName : c.feishu.tableName,
        onlyApplied: Boolean(rawObj.feishu.onlyApplied),
        batchSize: Math.max(1, Math.min(50, Number(rawObj.feishu.batchSize) || 5))
      };
    }
  }

  // ==================== 存储读写 ====================
  function loadStorage() {
    return new Promise((resolve) => {
      chrome.storage.local.get(null, (res) => {
        let loaded = res[STORAGE_KEYS.CONFIG];
        let migrated = false;
        // 若当前配置不存在或尚未填 API Key，自动从任意旧版本 yp_*config* 存储 Key 迁移恢复
        const legacyKeys = Object.keys(res || {}).filter(
          (k) => k !== STORAGE_KEYS.CONFIG && /^yp_.*config/i.test(k) && res[k] && typeof res[k] === 'object'
        );
        for (const oldKey of legacyKeys) {
          const oldCfg = res[oldKey];
          if (!loaded) {
            loaded = oldCfg;
            migrated = true;
            break;
          }
          if (!loaded.aiApiKey && oldCfg.aiApiKey) {
            loaded = {
              ...oldCfg,
              ...loaded,
              aiBaseUrl: loaded.aiBaseUrl || oldCfg.aiBaseUrl,
              aiApiKey: oldCfg.aiApiKey,
              aiModel: loaded.aiModel || oldCfg.aiModel
            };
            migrated = true;
            break;
          }
        }
        if (loaded) {
          state.config = {
            ...structuredClone(DEFAULT_CONFIG),
            ...loaded,
            aiFiltering: { ...structuredClone(DEFAULT_CONFIG.aiFiltering), ...(loaded.aiFiltering || {}) },
            aiGreeting: { ...structuredClone(DEFAULT_CONFIG.aiGreeting), ...(loaded.aiGreeting || {}) },
            feishu: { ...structuredClone(DEFAULT_CONFIG.feishu), ...(loaded.feishu || {}) }
          };
          if (migrated) {
            chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: state.config });
          }
        }
        state.appliedMap = res[STORAGE_KEYS.APPLIED] || {};
        state.companyMap = res[STORAGE_KEYS.COMPANY_MAP] || {};
        state.hrMap = res[STORAGE_KEYS.HR_MAP] || {};
        state.cacheMap = res[STORAGE_KEYS.CACHE_MAP] || {};
        state.feishuQueue = Array.isArray(res[STORAGE_KEYS.FEISHU_QUEUE]) ? res[STORAGE_KEYS.FEISHU_QUEUE] : [];
        state.feishuSyncedMap = res[STORAGE_KEYS.FEISHU_SYNCED] || {};
        resolve();
      });
    });
  }

  function formatDateTimeNow() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function updateFeishuQueueUI() {
    if (!state.ui?.feishuSyncNowBtn) return;
    state.ui.feishuSyncNowBtn.textContent = `立即同步 (${state.feishuQueue.length})`;
  }

  function saveFeishuState() {
    chrome.storage.local.set({
      [STORAGE_KEYS.FEISHU_QUEUE]: state.feishuQueue,
      [STORAGE_KEYS.FEISHU_SYNCED]: state.feishuSyncedMap
    });
    updateFeishuQueueUI();
  }

  function enqueueFeishuRecord(detailInfo, meta = {}) {
    const f = state.config.feishu;
    if (!f?.enable) return;
    const status = meta.resultStatus || '已投递';
    if (f.onlyApplied && status !== '已投递') return;

    const jobId = String(detailInfo.jobId || '').trim();
    const dedupKey = `${jobId || detailInfo.jobName}::${status}`;
    if (state.feishuSyncedMap[dedupKey]) return;
    if (state.feishuQueue.some((it) => it._dedupKey === dedupKey)) return;

    const expEdu = [detailInfo.experienceName, detailInfo.degreeName]
      .filter((s) => s && s !== '未标明')
      .join(' / ');
    const hrInfo = [detailInfo.hrName, detailInfo.hrPosition].filter(Boolean).join(' · ');

    state.feishuQueue.push({
      _dedupKey: dedupKey,
      jobId,
      jobName: detailInfo.jobName || '',
      companyName: detailInfo.companyName || '',
      salary: detailInfo.salary || '',
      address: detailInfo.address || '',
      expEdu,
      hrInfo,
      resultStatus: status,
      action: meta.action || '',
      aiScore: typeof meta.aiScore === 'number' ? meta.aiScore : null,
      reason: meta.reason || '',
      aiGreeting: meta.aiGreeting || '',
      time: formatDateTimeNow(),
      url: jobId ? `https://www.yupao.com/zhaogong/${jobId}.html` : ''
    });
    saveFeishuState();

    const batchSize = Math.max(1, Number(f.batchSize) || 5);
    if (state.feishuQueue.length >= batchSize) {
      flushFeishuQueue(`满${batchSize}条自动同步`);
    }
  }

  async function flushFeishuQueue(triggerReason = '手动同步') {
    const f = state.config.feishu;
    if (!f?.enable || state.feishuSyncing || state.feishuQueue.length === 0) return;
    if (!f.appId || !f.appSecret || !f.appToken || !f.tableId) {
      addLog('warn', `飞书同步跳过（${triggerReason}）：请先在「飞书」页补全配置并创建模板表`);
      return;
    }

    state.feishuSyncing = true;
    const batch = state.feishuQueue.slice();
    try {
      const resp = await new Promise((resolve) => {
        chrome.runtime.sendMessage(
          {
            type: 'FEISHU_SYNC_RECORDS',
            appId: f.appId,
            appSecret: f.appSecret,
            appToken: f.appToken,
            tableId: f.tableId,
            records: batch
          },
          (r) => {
            if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
            else resolve(r || { ok: false, error: '后台无响应' });
          }
        );
      });

      if (!resp.ok) {
        addLog('warn', `飞书同步失败（${triggerReason}，待传队列已保留）：${resp.error}`);
        if (state.ui?.feishuStatus) {
          state.ui.feishuStatus.style.color = '#dc2626';
          state.ui.feishuStatus.textContent = `同步失败：${resp.error}`;
        }
        return;
      }

      const doneKeys = new Set(batch.map((b) => b._dedupKey));
      const now = Date.now();
      for (const key of doneKeys) state.feishuSyncedMap[key] = now;
      state.feishuQueue = state.feishuQueue.filter((it) => !doneKeys.has(it._dedupKey));
      saveFeishuState();

      addLog('success', `飞书多维表格同步成功（${triggerReason}）：写入 ${resp.synced} 条`);
      if (state.ui?.feishuStatus) {
        state.ui.feishuStatus.style.color = '#059669';
        state.ui.feishuStatus.textContent = `最近同步：${nowTimeStr()} 成功写入 ${resp.synced} 条`;
      }
    } finally {
      state.feishuSyncing = false;
      updateFeishuQueueUI();
    }
  }

  function saveConfig() {
    chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: state.config });
  }

  function recordApplied(detailInfo, action) {
    const now = Date.now();
    if (detailInfo.jobId) {
      state.appliedMap[detailInfo.jobId] = {
        jobId: detailInfo.jobId,
        title: detailInfo.jobName || '',
        company: detailInfo.companyName || '',
        salary: detailInfo.salary || '',
        hrName: detailInfo.hrName || '',
        action: action || '',
        url: `https://www.yupao.com/zhaogong/${detailInfo.jobId}.html`,
        time: new Date(now).toLocaleString('zh-CN', { hour12: false }),
        ts: now
      };
    }
    if (detailInfo.companyName) {
      state.companyMap[detailInfo.companyName.trim()] = now;
    }
    if (detailInfo.hrName) {
      const hrKey = `${(detailInfo.companyName || '').trim()}::${detailInfo.hrName.trim()}`;
      state.hrMap[hrKey] = now;
    }
    chrome.storage.local.set({
      [STORAGE_KEYS.APPLIED]: state.appliedMap,
      [STORAGE_KEYS.COMPANY_MAP]: state.companyMap,
      [STORAGE_KEYS.HR_MAP]: state.hrMap
    });
    renderHistory();
  }

  function recordCache(jobId, reason) {
    if (!jobId) return;
    state.cacheMap[jobId] = { ts: Date.now(), reason: String(reason || '') };
    chrome.storage.local.set({ [STORAGE_KEYS.CACHE_MAP]: state.cacheMap });
  }

  function isWithinExpire(ts, expireMs) {
    if (!ts) return false;
    if (!expireMs || expireMs <= 0) return true; // expire=0 表示永久生效
    return Date.now() - ts < expireMs;
  }

  // ==================== DOM 读取（零硬编码混淆类名） ====================
  function getListCards() {
    const main = document.querySelector('main');
    if (!main) return [];
    const leftCol = main.querySelector(':scope > div:first-child');
    if (!leftCol) return [];
    const list = leftCol.querySelectorAll('.ant-spin-container [data-index]');
    if (list.length > 0) return Array.from(list);
    return Array.from(leftCol.querySelectorAll('[data-index]'));
  }

  function getDetailPane() {
    const main = document.querySelector('main');
    if (!main) return null;
    return main.querySelector(':scope > div:nth-child(2)');
  }

  function extractCardInfo(cardEl) {
    const jobLink = cardEl.querySelector('a[href*="/zhaogong/"]');
    const companyLink = cardEl.querySelector('a[href*="/qiye/"]');
    const href = jobLink ? jobLink.getAttribute('href') : '';
    const jobId = parseJobIdFromHref(href);

    let title = '';
    let salary = '';
    const cardTags = [];

    if (jobLink) {
      const spans = Array.from(jobLink.querySelectorAll('span, div'));
      for (const el of spans) {
        if (el.children.length === 0) {
          const txt = (el.textContent || '').trim();
          if (!salary && /\d+(?:\.\d+)?(?:\s*[-~至]\s*\d+(?:\.\d+)?)?\s*(?:万|千|元|k|K)|面议/.test(txt)) {
            salary = txt;
          } else if (el.tagName === 'SPAN' && txt && txt.length <= 18 && !txt.includes('万') && !txt.includes('千')) {
            cardTags.push(txt);
          }
        }
      }
      const firstLine = jobLink.querySelector('div > div:first-child');
      if (firstLine) {
        const raw = (firstLine.innerText || '').trim();
        title = salary ? raw.replace(salary, '').trim() : raw.split('\n')[0].trim();
      }
      if (!title) title = (jobLink.innerText || '').split('\n')[0].trim();
    }

    const company = companyLink ? (companyLink.textContent || '').trim() : '';

    let hasOnlineDot = false;
    if (companyLink && companyLink.parentElement) {
      for (const s of Array.from(companyLink.parentElement.children)) {
        if (s === companyLink) continue;
        const rect = s.getBoundingClientRect();
        if (rect.width >= 4 && rect.width <= 12 && rect.height >= 4 && rect.height <= 12) {
          const bg = window.getComputedStyle(s).backgroundColor || '';
          if (/rgb\(\s*\d+,\s*(1[4-9]\d|2\d\d),/.test(bg)) {
            hasOnlineDot = true;
            break;
          }
        }
      }
    }

    return { cardEl, index: cardEl.getAttribute('data-index') || '', jobId, href, title, salary, company, cardTags, hasOnlineDot };
  }

  function safeClickCard(cardEl) {
    cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const companyLink = cardEl.querySelector('a[href*="/qiye/"]');
    if (companyLink && companyLink.parentElement) {
      const safeRow = companyLink.parentElement;
      const nonLinks = Array.from(safeRow.children).filter(
        (el) => el.tagName !== 'A' && !el.querySelector('a') && isVisible(el)
      );
      const target = nonLinks.reverse().find((el) => (el.textContent || '').trim().length > 0);
      if (target) {
        target.click();
        return;
      }
      safeRow.click();
      return;
    }
    const innerDiv = cardEl.querySelector(':scope > div > div') || cardEl.querySelector(':scope > div') || cardEl;
    innerDiv.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  }

  function getDetailJobId(detailPane) {
    if (!detailPane) return '';
    const moreLink = detailPane.querySelector('a[href^="/zhaogong/"][href$=".html"]');
    if (moreLink) {
      const id = parseJobIdFromHref(moreLink.getAttribute('href'));
      if (id) return id;
    }
    const addrLink = detailPane.querySelector('a[href^="/y/"]');
    if (addrLink) {
      const m = (addrLink.getAttribute('href') || '').match(/\/y\/(\d+)\.html/);
      if (m) return m[1];
    }
    return '';
  }

  async function waitForDetailSync(targetJobId, targetTitle, timeoutMs = 4500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const detailPane = getDetailPane();
      if (detailPane) {
        const curId = getDetailJobId(detailPane);
        if (targetJobId && curId === targetJobId) {
          await sleep(220);
          return detailPane;
        }
        const h1 = (detailPane.querySelector('h1')?.textContent || '').trim();
        if (!curId && targetTitle && h1 && (h1.includes(targetTitle) || targetTitle.includes(h1))) {
          await sleep(250);
          return detailPane;
        }
      }
      await sleep(160);
    }
    return null;
  }

  function findDetailActionButtons(detailPane) {
    const result = { sendResumeBtn: null, freeChatBtn: null, continueChatBtn: null, alreadySent: false };
    if (!detailPane) return result;
    const h1 = detailPane.querySelector('h1');
    const searchScope = h1?.parentElement?.parentElement || detailPane;

    const pickIn = (list) => {
      for (const el of list) {
        if (!isVisible(el)) continue;
        const txt = (el.textContent || '').trim();
        if (!txt || txt.length > 10 || el.children.length > 1) continue;
        if (!result.sendResumeBtn && (txt === '发送简历' || txt === '投递简历')) result.sendResumeBtn = el;
        else if (!result.freeChatBtn && (txt === '免费聊' || txt === '立即沟通')) result.freeChatBtn = el;
        else if (!result.continueChatBtn && txt === '继续聊') result.continueChatBtn = el;
        else if (txt === '已投递' || txt === '已发送') result.alreadySent = true;
      }
    };

    pickIn(Array.from(searchScope.querySelectorAll('div, span, button, a')));
    if (!result.sendResumeBtn && !result.freeChatBtn && !result.continueChatBtn) {
      const paneTop = detailPane.getBoundingClientRect().top;
      const upperEls = Array.from(detailPane.querySelectorAll('div, span, button, a')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.top - paneTop < 260;
      });
      pickIn(upperEls);
    }
    return result;
  }

  // 提取标准化 jobData 岗位字段
  function extractDetailInfo(detailPane, cardInfo) {
    const h1 = detailPane.querySelector('h1');
    const jobName = (h1?.textContent || '').trim() || cardInfo.title;

    let salary = cardInfo.salary;
    if (h1 && h1.parentElement) {
      for (const s of Array.from(h1.parentElement.querySelectorAll('span, div'))) {
        if (s === h1 || s.contains(h1)) continue;
        const txt = (s.textContent || '').trim();
        if (txt && txt.length <= 24 && /\d+(?:\.\d+)?.*(?:万|千|元|k|K)|面议/.test(txt)) {
          salary = txt;
          break;
        }
      }
    }

    const companyEl = detailPane.querySelector('a[href*="/qiye/"]');
    const companyName = (companyEl?.textContent || '').trim() || cardInfo.company;

    // 截断底部 SEO 推荐区
    let fullText = (detailPane.innerText || '').trim();
    for (const marker of ['热门职位推荐', '相同职位推荐', '相似职位推荐', '查看更多信息', '相关推荐']) {
      const idx = fullText.indexOf(marker);
      if (idx > 60) fullText = fullText.slice(0, idx);
    }

    // 收集标签（学历 / 经验 / 技能）
    const labelSet = new Set(cardInfo.cardTags.filter((t) => t !== jobName));
    const paneTop = detailPane.getBoundingClientRect().top;
    for (const sp of Array.from(detailPane.querySelectorAll('span'))) {
      if (sp.children.length > 0) continue;
      const r = sp.getBoundingClientRect();
      if (r.height === 0 || r.top - paneTop > 420) continue;
      const txt = (sp.textContent || '').trim();
      if (txt.length >= 2 && txt.length <= 16 && !/^(发送简历|免费聊|继续聊|拨打电话|投诉|不合适)$/.test(txt) && txt !== salary && txt !== jobName) {
        labelSet.add(txt);
      }
    }
    const jobLabels = Array.from(labelSet);

    const degreeName =
      jobLabels.find((t) => /^(不限|学历不限|高中|中专|大专|本科|硕士|博士)/.test(t)) ||
      (fullText.match(/(全日制本科|本科及以上|本科|大专及以上|大专|硕士|学历不限)/)?.[1] || '未标明');

    const experienceName =
      jobLabels.find((t) => /(\d+-\d+年|\d+年以上|经验不限|不限经验|应届|在校)/.test(t)) ||
      (fullText.match(/(\d+-\d+年|\d+年以上|经验不限|应届生)/)?.[1] || '未标明');

    const welfareKeywords = ['五险一金', '六险一金', '双休', '周末双休', '单双休', '大小周', '年终奖', '带薪年假', '弹性工作', '餐补', '交通补助', '房补', '包吃', '包住', '加班补助', '节日福利', '定期体检'];
    const welfareList = welfareKeywords.filter((w) => fullText.includes(w));

    // 提取招聘者姓名、职位、活跃度
    let activityText = '';
    let hrName = '';
    let hrPosition = '';
    const leafNodes = Array.from(detailPane.querySelectorAll('div, span, p'));
    for (const el of leafNodes) {
      if (el.children.length > 2) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 48) continue;
      if (!activityText && /分钟前|小时前|刚刚|今日回复|今日活跃|昨日|日内|本周|本月|月前|在线/.test(txt)) {
        activityText = txt;
      }
      if (!hrName && /^[\u4e00-\u9fa5A-Za-z]{1,6}(先生|女士|小姐|老师|经理|主管)$/.test(txt)) {
        hrName = txt;
      }
      if (!hrPosition && /^(人事|招聘|HR|HRBP|技术|测试|研发|项目|产品|运营|行政|总|法人|创始人|CEO|CTO).{0,10}(经理|主管|专员|总监|负责人|HR|官|长|代表)?$/i.test(txt) && txt !== hrName) {
        hrPosition = txt;
      }
    }

    // 地址与鱼泡原生经纬度
    const addrLink = detailPane.querySelector('a[href^="/y/"]');
    const address = (addrLink?.textContent || '').trim();
    const mapNode = detailPane.querySelector('[data-latitude][data-longitude]');
    const lat = mapNode ? parseFloat(mapNode.getAttribute('data-latitude')) : NaN;
    const lng = mapNode ? parseFloat(mapNode.getAttribute('data-longitude')) : NaN;
    let distanceKm = null;
    const home = parseCoord(state.config.homeCoord);
    if (home && Number.isFinite(lat) && Number.isFinite(lng)) {
      distanceKm = calcDistanceKm(home.lat, home.lng, lat, lng);
    }

    return {
      jobId: getDetailJobId(detailPane) || cardInfo.jobId,
      jobName,
      salary,
      salaryParsed: parseSalary(salary),
      companyName,
      degreeName,
      experienceName,
      welfareList: welfareList.join('、') || '未明确标注',
      skills: jobLabels.filter((t) => t !== degreeName && t !== experienceName).join('、') || '无',
      jobLabels: jobLabels.join('、') || '无',
      jobDescription: fullText,
      hrName,
      hrPosition,
      address,
      distanceKm,
      activityText,
      hasOnlineDot: cardInfo.hasOnlineDot,
      buttons: findDetailActionButtons(detailPane)
    };
  }

  function detectRiskOrLimit() {
    const nodes = Array.from(
      document.querySelectorAll('.ant-message, .ant-modal, [role="dialog"], [class*="captcha"], [class*="verify"]')
    );
    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const txt = (node.innerText || '').trim();
      if (!txt) continue;
      for (const kw of RISK_KEYWORDS) {
        if (txt.includes(kw)) return { hit: true, reason: kw, snippet: txt.slice(0, 80) };
      }
    }
    return { hit: false };
  }

  // ==================== 规则筛选引擎 ====================
  function matchKeywordRule(rule, text, label) {
    if (!rule || !rule.enable) return { pass: true };
    const words = splitWords(rule.value);
    if (words.length === 0) return { pass: true };
    const lower = String(text || '').toLowerCase();
    const hitWord = words.find((w) => lower.includes(w.toLowerCase()));
    if (rule.include) {
      return hitWord ? { pass: true } : { pass: false, reason: `${label}未含必选词` };
    }
    return hitWord ? { pass: false, reason: `${label}排除(${hitWord})` } : { pass: true };
  }

  function evaluateHardRules(d) {
    const cfg = state.config;

    // 1. 历史已投去重
    if (d.jobId && state.appliedMap[d.jobId]) {
      return { pass: false, reason: '本地已投过', cacheable: false };
    }

    // 2. 7天缓存去重（useCache）
    if (cfg.useCache?.value && d.jobId && state.cacheMap[d.jobId]) {
      const cached = state.cacheMap[d.jobId];
      if (isWithinExpire(cached.ts, cfg.useCache.expire)) {
        return { pass: false, reason: `缓存跳过(${cached.reason.slice(0, 12)})`, cacheable: false };
      }
    }

    // 3. 同公司去重（sameCompanyFilter）
    if (cfg.sameCompanyFilter?.value && d.companyName) {
      const ts = state.companyMap[d.companyName.trim()];
      if (isWithinExpire(ts, cfg.sameCompanyFilter.expire)) {
        return { pass: false, reason: '同公司7天内已投', cacheable: false };
      }
    }

    // 4. 同 HR 去重（sameHrFilter）
    if (cfg.sameHrFilter?.value && d.hrName) {
      const hrKey = `${(d.companyName || '').trim()}::${d.hrName.trim()}`;
      const ts = state.hrMap[hrKey];
      if (isWithinExpire(ts, cfg.sameHrFilter.expire)) {
        return { pass: false, reason: `同HR(${d.hrName})已投`, cacheable: false };
      }
    }

    // 5. 已沟通状态过滤（friendStatus）
    if (cfg.friendStatus?.value && d.buttons.continueChatBtn) {
      return { pass: false, reason: '已沟通过(继续聊)', cacheable: false };
    }

    // 6. 公司、岗位名、职位描述、HR职位、工作地址过滤
    const checks = [
      matchKeywordRule(cfg.company, d.companyName, '公司'),
      matchKeywordRule(cfg.jobTitle, d.jobName, '岗位名'),
      matchKeywordRule(cfg.jobContent, d.jobDescription, 'JD'),
      matchKeywordRule(cfg.hrPosition, d.hrPosition, 'HR职位'),
      matchKeywordRule(cfg.jobAddress, `${d.address}\n${d.jobDescription}`, '地址')
    ];
    for (const r of checks) {
      if (!r.pass) return { pass: false, reason: r.reason, cacheable: true };
    }

    // 7. 薪资区间（salaryRange: [minK, maxK, strict]）
    if (cfg.salaryRange?.enable && !d.salaryParsed.negotiable) {
      const [minReq, maxReq, strict] = cfg.salaryRange.value || [0, 0, false];
      const { minK, maxK } = d.salaryParsed;
      if (strict) {
        if (minReq > 0 && minK < minReq) return { pass: false, reason: `起薪低(${d.salary})`, cacheable: true };
        if (maxReq > 0 && maxK > maxReq) return { pass: false, reason: `顶薪超(${d.salary})`, cacheable: true };
      } else {
        // 区间有交集：岗位上限 < 要求下限 或 岗位下限 > 要求上限 则不匹配
        if (minReq > 0 && maxK > 0 && maxK < minReq) {
          return { pass: false, reason: `薪资偏低(${d.salary})`, cacheable: true };
        }
        if (maxReq > 0 && minK > 0 && minK > maxReq) {
          return { pass: false, reason: `薪资偏高(${d.salary})`, cacheable: true };
        }
      }
    }

    // 8. 活跃度过滤
    if (cfg.activityFilter?.value && isInactiveHr(d.activityText, d.hasOnlineDot)) {
      return { pass: false, reason: `不活跃(${d.activityText})`, cacheable: false };
    }

    // 9. 通勤直线距离过滤
    const maxDist = Number(cfg.maxDistanceKm) || 0;
    if (maxDist > 0 && d.distanceKm !== null && d.distanceKm > maxDist) {
      return { pass: false, reason: `距${d.distanceKm}km超限`, cacheable: true };
    }

    return { pass: true };
  }

  // ==================== AI 调用（长连接 Port + 心跳保活，杜绝 MV3 30s 休眠挂死） ====================
  function requestAIThroughPort(payload, onHeartbeat) {
    return new Promise((resolve) => {
      let settled = false;
      let port = null;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (state.activeAIPort === port) state.activeAIPort = null;
        try {
          port?.disconnect();
        } catch (_) {}
        resolve(res);
      };

      const hardTimer = setTimeout(() => {
        done({ ok: false, error: 'AI 等待超时（>125秒），已自动跳过' });
      }, 125000);

      try {
        port = chrome.runtime.connect({ name: 'yp-ai-port' });
        state.activeAIPort = port;
      } catch (err) {
        done({ ok: false, error: `无法连接扩展后台（请刷新网页重试）：${err?.message || err}` });
        return;
      }

      port.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === 'HEARTBEAT') {
          if (typeof onHeartbeat === 'function') onHeartbeat(msg.elapsedSec);
        } else if (msg.type === 'RESULT') {
          done(msg);
        }
      });

      port.onDisconnect.addListener(() => {
        if (!settled) {
          const errMsg = chrome.runtime.lastError?.message || '后台连接被中断（可能是扩展已刷新或手动停止）';
          done({ ok: false, error: errMsg });
        }
      });

      try {
        port.postMessage(payload);
      } catch (err) {
        done({ ok: false, error: `发送 AI 请求失败：${err?.message || err}` });
      }
    });
  }

  function callAIFilter(detailInfo, onHeartbeat) {
    const messages = renderPromptMessages(state.config.aiFiltering.prompt, detailInfo);
    return requestAIThroughPort(
      {
        type: 'AI_FILTER_JOB',
        baseUrl: state.config.aiBaseUrl,
        apiKey: state.config.aiApiKey,
        model: state.config.aiModel,
        disableThinking: state.config.aiDisableThinking !== false,
        messages
      },
      onHeartbeat
    );
  }

  function callAIGreeting(detailInfo, onHeartbeat) {
    const messages = renderPromptMessages(state.config.aiGreeting.prompt, detailInfo);
    return requestAIThroughPort(
      {
        type: 'AI_GENERATE_GREETING',
        baseUrl: state.config.aiBaseUrl,
        apiKey: state.config.aiApiKey,
        model: state.config.aiModel,
        disableThinking: state.config.aiDisableThinking !== false,
        messages
      },
      onHeartbeat
    );
  }

  function sendNotification(title, message) {
    if (!state.config.notification?.value) return;
    chrome.runtime.sendMessage({ type: 'NOTIFY', title, message });
  }

  // ==================== 投递与弹窗/聊天交互 ====================
  function findVisibleModal() {
    const modals = Array.from(document.querySelectorAll('.ant-modal, [role="dialog"]')).filter(isVisible);
    return modals.length > 0 ? modals[modals.length - 1] : null;
  }

  async function handleResumeModalIfAny() {
    let modal = null;
    for (let i = 0; i < 8; i++) {
      modal = findVisibleModal();
      if (modal) break;
      await sleep(180);
    }
    if (!modal) return { hadModal: false, ok: true };

    const modalText = (modal.innerText || '').trim();
    for (const kw of RISK_KEYWORDS) {
      if (modalText.includes(kw)) return { hadModal: true, ok: false, risk: kw };
    }

    const kw = (state.config.resumeNameKeyword || '').trim().toLowerCase();
    if (kw) {
      const items = Array.from(modal.querySelectorAll('li, label, div, span, p')).filter((el) => {
        if (!isVisible(el)) return false;
        const t = (el.textContent || '').trim();
        return t.length > 0 && t.length < 80 && t.toLowerCase().includes(kw) && /pdf|简历|doc/i.test(t);
      });
      if (items.length > 0) {
        items[0].click();
        await sleep(300);
      }
    }

    const btns = Array.from(modal.querySelectorAll('button, div, span')).filter((el) => {
      if (!isVisible(el)) return false;
      const t = (el.textContent || '').trim();
      if (!t || t.length > 10 || /取消|关闭|暂不/.test(t)) return false;
      return /^(确认发送|立即发送|发送简历|确认投递|立即投递|确定|发送)$/.test(t);
    });
    if (btns.length > 0) {
      btns[btns.length - 1].click();
      await sleep(800);
      return { hadModal: true, ok: true };
    }
    return { hadModal: true, ok: false, reason: '弹出未知弹窗，未找到确认发送按钮' };
  }

  // 拦截 AI 拒答/模板占位符提示，绝不误发给 HR
  function isInvalidAiGreeting(text) {
    const t = String(text || '').trim();
    if (!t || t.length < 8) return true;
    return /(模板占位符|请把您的真实简历|请提供.*简历|无法据此写出|没有实际的工作经验|请替换为你)/.test(t);
  }

  // 检测鱼泡聊天框右下角字数统计（如 "0/300"）是否大于 0，或发送按钮是否已亮起
  function isFishEditorReadyToSend(sendBtn) {
    if (!sendBtn) return false;
    const footer = sendBtn.closest('.fb-chat-footer') || sendBtn.parentElement;
    const counterText = (footer?.innerText || '').match(/(\d+)\s*\/\s*300/);
    if (counterText) {
      return Number(counterText[1]) > 0 && !sendBtn.disabled;
    }
    return !sendBtn.disabled && !sendBtn.classList.contains('disabled');
  }

  async function typeAndSendInFishEditor(text) {
    if (isInvalidAiGreeting(text)) {
      return { ok: false, detail: '检测到简历仍为占位符或AI拒答内容，已拦截未发送！请先在「记录」页导入你的真实简历配置' };
    }

    const editor = document.querySelector('div.fb-editor[data-fish-editor="true"][contenteditable="true"]');
    const sendBtn = document.querySelector('.fb-chat-footer button.btn-send');
    if (!editor || !sendBtn) return { ok: false, detail: '未找到聊天输入框或发送按钮' };

    const focusAtEnd = () => {
      editor.focus();
      const targetNode = editor.querySelector('p[data-fish-node="element"]') || editor;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(targetNode);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
    };

    const clearEditor = async () => {
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('delete', false, null);
      await sleep(100);
    };

    const prevMsgCount = document.querySelectorAll('.chat-record-body .msg-wrap').length;
    await clearEditor();

    // 方式 1：ClipboardEvent('paste') —— FishEditor/Slate 原生粘贴通道
    try {
      focusAtEnd();
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      await sleep(320);
    } catch (_) {}

    // 方式 2：InputEvent('beforeinput', insertFromPaste) —— Slate 现代浏览器主通道
    if (!isFishEditorReadyToSend(sendBtn)) {
      try {
        await clearEditor();
        focusAtEnd();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        editor.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertFromPaste',
            data: text,
            dataTransfer: dt
          })
        );
        await sleep(300);
      } catch (_) {}
    }

    // 方式 3：InputEvent('beforeinput', insertText)
    if (!isFishEditorReadyToSend(sendBtn)) {
      try {
        await clearEditor();
        focusAtEnd();
        editor.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text
          })
        );
        await sleep(280);
      } catch (_) {}
    }

    // 方式 4：execCommand('insertText') + input
    if (!isFishEditorReadyToSend(sendBtn)) {
      await clearEditor();
      focusAtEnd();
      document.execCommand('insertText', false, text);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      await sleep(280);
    }

    if (!isFishEditorReadyToSend(sendBtn)) {
      return { ok: false, detail: '文字未能激活 FishEditor 字数状态(仍为0/300)，已停止点击发送' };
    }

    // 优先点击「发送」按钮，若未清空则用 Enter 键兜底发送
    sendBtn.click();
    await sleep(650);

    const stillHasText = isFishEditorReadyToSend(sendBtn);
    if (stillHasText) {
      editor.focus();
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })
      );
      await sleep(650);
    }

    const nowMsgCount = document.querySelectorAll('.chat-record-body .msg-wrap').length;
    const cleared = !isFishEditorReadyToSend(sendBtn);
    if (nowMsgCount > prevMsgCount || cleared) {
      return { ok: true, detail: 'AI 定制招呼语已确认发送' };
    }
    return { ok: false, detail: '已点击发送但未检测到消息上屏，请检查聊天窗口' };
  }

  // 通过后台 chrome.scripting (MAIN world + allFrames) 穿透 iframe 与隔离世界写入并发送 AI 招呼语
  async function sendGreetingViaMainWorld(text) {
    if (isInvalidAiGreeting(text)) {
      return { ok: false, detail: '检测到简历仍为占位符或AI拒答内容，已拦截未发送！请先在「记录」页导入你的真实简历配置' };
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const resp = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'MAIN_WORLD_SEND_GREETING', text }, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, detail: chrome.runtime.lastError.message });
          else resolve(r || { ok: false, detail: '后台无响应' });
        });
      });
      if (resp.found !== false) {
        return resp;
      }
      await sleep(350);
    }
    return { ok: false, found: false, detail: '等待 3 秒仍未检测到页内消息抽屉输入框' };
  }

  async function closeInlineChatDrawerIfOpen() {
    if (isChatPage()) return;
    await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'MAIN_WORLD_CLOSE_DRAWER' }, () => resolve());
    });
    await sleep(450);
  }

  function waitForChatTaskCallback(timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.chatTaskResolver = null;
        resolve(false);
      }, timeoutMs);
      state.chatTaskResolver = (msg) => {
        clearTimeout(timer);
        state.chatTaskResolver = null;
        if (msg?.detail) addLog(msg.ok ? 'success' : 'warn', `聊天页协作：${msg.detail}`);
        resolve(true);
      };
    });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'CHAT_TASK_RESULT' && typeof state.chatTaskResolver === 'function') {
      state.chatTaskResolver(msg);
    }
  });

  async function executeApplyOnDetail(detailPane, detailInfo, aiGreetingText = '') {
    const mode = state.config.actionMode;
    const { sendResumeBtn, freeChatBtn, continueChatBtn, alreadySent } = detailInfo.buttons;

    if (mode === 'resume' && !sendResumeBtn) {
      if (alreadySent || continueChatBtn) return { status: 'skip', reason: '已投递/已沟通' };
      return { status: 'fail', reason: '未找到「发送简历」按钮' };
    }
    if (mode === 'chat' && !freeChatBtn) {
      if (continueChatBtn) return { status: 'skip', reason: '已沟通过(继续聊)' };
      return { status: 'fail', reason: '未找到「免费聊」按钮' };
    }
    if (mode === 'both' && !sendResumeBtn && !freeChatBtn) {
      if (continueChatBtn || alreadySent) return { status: 'skip', reason: '已投递/已沟通' };
      return { status: 'fail', reason: '未找到投递或沟通按钮' };
    }

    if (state.config.dryRun) {
      return { status: 'dryrun', reason: '试跑命中' };
    }

    const performed = [];
    // 若开启了 AI 打招呼且模式包含免费聊，先点免费聊发个性化开场白或先发简历再聊
    if ((mode === 'resume' || mode === 'both') && sendResumeBtn) {
      sendResumeBtn.click();
      const modalRes = await handleResumeModalIfAny();
      if (modalRes.risk) return { status: 'risk', reason: `触发限制：${modalRes.risk}` };
      if (!modalRes.ok) return { status: 'fail', reason: modalRes.reason || '发送简历弹窗处理失败' };
      await sleep(700);
      const riskAfter = detectRiskOrLimit();
      if (riskAfter.hit) return { status: 'risk', reason: `触发限制：${riskAfter.reason}` };
      performed.push('发送简历');
    }

    if (mode === 'chat' || mode === 'both') {
      const latestBtns = findDetailActionButtons(detailPane);
      // 某些岗位点完“发送简历”会自动变成“继续聊”；若仍需要发 AI 招呼语，可在免费聊存在时点击
      const chatTrigger = latestBtns.freeChatBtn || (aiGreetingText ? latestBtns.continueChatBtn : null);
      if (chatTrigger) {
        const finalGreeting = (
          aiGreetingText || (state.config.customGreeting?.enable ? state.config.customGreeting.value : '')
        ).trim();

        if (finalGreeting) {
          await new Promise((resolve) => {
            chrome.runtime.sendMessage(
              {
                type: 'SET_PENDING_CHAT',
                jobId: detailInfo.jobId,
                jobTitle: detailInfo.jobName,
                greeting: finalGreeting,
                autoCloseChatTab: state.config.autoCloseChatTab
              },
              () => resolve()
            );
          });
        }

        chatTrigger.click();
        await sleep(1200);

        const riskAfterChat = detectRiskOrLimit();
        if (riskAfterChat.hit) {
          chrome.runtime.sendMessage({ type: 'CLEAR_PENDING_CHAT' });
          return { status: 'risk', reason: `触发限制：${riskAfterChat.reason}` };
        }

        if (finalGreeting) {
          // 优先通过 MAIN world + allFrames 穿透页内消息抽屉（兼容直接 DOM 与 iframe 嵌套）
          const sendRes = await sendGreetingViaMainWorld(finalGreeting);
          if (sendRes.found !== false) {
            chrome.runtime.sendMessage({ type: 'CLEAR_PENDING_CHAT' });
            addLog(sendRes.ok ? 'success' : 'warn', `消息抽屉：${sendRes.detail}`);
            await closeInlineChatDrawerIfOpen();
          } else {
            // 若是新开了 /chat/ 标签页，等待新标签页回调
            await waitForChatTaskCallback(6500);
          }
        } else {
          // 即使不发自定义招呼语，如果点击免费聊弹出了页内消息抽屉，也顺手收起避免挡住列表
          await sleep(600);
          await closeInlineChatDrawerIfOpen();
        }
        performed.push(finalGreeting ? 'AI打招呼' : '免费聊');
      } else if (performed.length === 0 && latestBtns.continueChatBtn) {
        return { status: 'skip', reason: '已沟通过(继续聊)' };
      }
    }

    return { status: 'applied', action: performed.join('+') || mode };
  }

  // ==================== 卡片视觉角标 & 主循环 ====================
  function setCardBadge(cardEl, type, text) {
    if (!cardEl) return;
    if (window.getComputedStyle(cardEl).position === 'static') cardEl.style.position = 'relative';
    let badge = cardEl.querySelector(':scope > .yp-card-badge');
    if (!badge) {
      badge = document.createElement('div');
      cardEl.appendChild(badge);
    }
    badge.className = `yp-card-badge ${type}`;
    badge.textContent = text;
  }

  function clearActiveCardHighlight() {
    document.querySelectorAll('.yp-card-active').forEach((el) => el.classList.remove('yp-card-active'));
  }

  async function waitWhilePaused() {
    while (state.paused && !state.stopRequested) await sleep(300);
  }

  async function scrollToLoadMore(prevCount) {
    addLog('info', `当前列表(${prevCount}条)已扫描完，滚动加载下一页...`);
    for (let attempt = 1; attempt <= 2; attempt++) {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
      const waitMs = Math.max(3000, Math.min(10000, (state.config.delayDeliveryPageNext || 6) * 1000));
      const start = Date.now();
      while (Date.now() - start < waitMs) {
        if (state.stopRequested) return false;
        await sleep(350);
        const nowCount = getListCards().length;
        if (nowCount > prevCount) {
          addLog('info', `新加载 ${nowCount - prevCount} 条，共 ${nowCount} 条`);
          return true;
        }
      }
    }
    return false;
  }

  async function startAutomation() {
    if (state.running) return;
    if (!isListPage()) {
      showAlert('warn', '请先打开鱼泡直聘的“岗位搜索页”或“职位列表页”（左侧列表 + 右侧详情）后再点开始。');
      return;
    }

    readConfigFromUI();
    saveConfig();
    hideAlert();

    // 若开启了 AI 但未填 API Key（非本地 Ollama），先提醒用户
    const needAI = Boolean(state.config.aiFiltering?.enable || state.config.aiGreeting?.enable);
    const isLocalUrl = /^http:\/\/(127\.0\.0\.1|localhost)/i.test(state.config.aiBaseUrl || '');
    if (needAI && !state.config.aiApiKey && !isLocalUrl) {
      showAlert('warn', '你已开启 AI 筛选或 AI 打招呼，但「AI设置」里尚未填写 API Key。请先填写 API Key（或关闭 AI 开关仅用硬规则运行）。');
      return;
    }

    state.running = true;
    state.paused = false;
    state.stopRequested = false;
    state.stats = { scanned: 0, applied: 0, skipped: 0, failed: 0 };
    updateUIStatus();

    const maxLimit = Number(state.config.deliveryLimit?.value) || 90;
    const startSec = Number(state.config.delayDeliveryStarts) || 0;
    addLog(
      'info',
      `启动 | ${state.config.dryRun ? '【试跑预览】' : '【真实投递】'} | AI筛选:${state.config.aiFiltering.enable ? `开(≥${state.config.aiFiltering.score}分)` : '关'} | AI招呼:${state.config.aiGreeting.enable ? '开' : '关'} | 上限:${maxLimit}`
    );

    if (startSec > 0 && !state.config.dryRun) {
      addLog('info', `启动缓冲 ${startSec} 秒...`);
      await sleep(startSec * 1000);
    }

    const visitedKeys = new Set();
    let cursor = 0;

    try {
      while (!state.stopRequested) {
        await waitWhilePaused();
        if (state.stopRequested) break;

        if (state.stats.applied >= maxLimit) {
          addLog('success', `已达到投递上限（${maxLimit} 个），任务完成！`);
          sendNotification('鱼泡AI求职助手 - 已达上限', `本轮共完成 ${state.stats.applied} 个岗位。`);
          break;
        }

        const cards = getListCards();
        if (cursor >= cards.length) {
          const loaded = await scrollToLoadMore(cards.length);
          if (!loaded) {
            addLog('info', '已到达列表底部，无更多岗位，任务结束。');
            sendNotification('鱼泡AI求职助手 - 任务结束', `已扫描到底部，完成 ${state.stats.applied} 个，跳过 ${state.stats.skipped} 个。`);
            break;
          }
          continue;
        }

        const cardEl = cards[cursor++];
        const cardInfo = extractCardInfo(cardEl);
        const visitKey = cardInfo.jobId || `idx_${cardInfo.index}_${cardInfo.title}`;
        if (visitedKeys.has(visitKey)) continue;
        visitedKeys.add(visitKey);

        state.stats.scanned++;
        updateStatsUI();

        if (!cardInfo.jobId) {
          state.stats.skipped++;
          setCardBadge(cardEl, 'skip', '非岗位卡');
          updateStatsUI();
          continue;
        }

        // 快速预判本地已投/7天缓存，免点击
        if (state.appliedMap[cardInfo.jobId]) {
          state.stats.skipped++;
          setCardBadge(cardEl, 'done', '已投(历史)');
          updateStatsUI();
          continue;
        }
        if (state.config.useCache?.value && state.cacheMap[cardInfo.jobId]) {
          const c = state.cacheMap[cardInfo.jobId];
          if (isWithinExpire(c.ts, state.config.useCache.expire)) {
            state.stats.skipped++;
            setCardBadge(cardEl, 'skip', `缓存:${c.reason.slice(0, 8)}`);
            updateStatsUI();
            continue;
          }
        }

        clearActiveCardHighlight();
        cardEl.classList.add('yp-card-active');
        setCardBadge(cardEl, 'working', '读取详情...');

        safeClickCard(cardEl);
        let detailPane = await waitForDetailSync(cardInfo.jobId, cardInfo.title, 4200);
        if (!detailPane) {
          safeClickCard(cardEl);
          detailPane = await waitForDetailSync(cardInfo.jobId, cardInfo.title, 3500);
        }
        if (!detailPane) {
          state.stats.failed++;
          setCardBadge(cardEl, 'skip', '切换失败');
          addLog('warn', `右侧详情同步超时：${cardInfo.title || cardInfo.jobId}，已跳过避免误投`);
          updateStatsUI();
          continue;
        }

        await waitWhilePaused();
        if (state.stopRequested) break;

        const preRisk = detectRiskOrLimit();
        if (preRisk.hit) {
          pauseForRisk(preRisk.reason);
          await waitWhilePaused();
          if (state.stopRequested) break;
        }

        const detailInfo = extractDetailInfo(detailPane, cardInfo);

        // 第一关：硬规则过滤（本地即时、零 Token 消耗）
        const hardCheck = evaluateHardRules(detailInfo);
        if (!hardCheck.pass) {
          state.stats.skipped++;
          setCardBadge(cardEl, 'skip', hardCheck.reason.slice(0, 12));
          addLog('skip', `规则跳过 [${detailInfo.jobName} | ${detailInfo.salary} | ${detailInfo.companyName}] -> ${hardCheck.reason}`);
          enqueueFeishuRecord(detailInfo, { resultStatus: '规则跳过', reason: hardCheck.reason });
          if (hardCheck.cacheable && state.config.useCache?.value && !state.config.dryRun) {
            recordCache(detailInfo.jobId, hardCheck.reason);
          }
          updateStatsUI();
          await sleep(randomInt(400, 850));
          continue;
        }

        // 第二关：加减分制 AI 筛选（aiFiltering）
        let aiScoreTag = '';
        let aiTotalScore = null;
        let aiSummaryReason = '';
        if (state.config.aiFiltering?.enable) {
          setCardBadge(cardEl, 'working', 'AI评委打分...');
          addLog('info', `正在 AI 筛选 [${detailInfo.jobName} | ${detailInfo.salary} | ${detailInfo.companyName}] (模型: ${state.config.aiModel})...`);
          const aiRes = await callAIFilter(detailInfo, (sec) => {
            setCardBadge(cardEl, 'working', `AI打分 ${sec}s...`);
            if (sec === 16 || sec === 32 || sec === 64) {
              addLog('info', `  └ AI 仍在响应中（已等待 ${sec}s）...`);
            }
          });
          if (state.stopRequested) break;
          if (!aiRes.ok) {
            addLog('warn', `AI筛选失败（已跳过防误投）：${aiRes.error}`);
            state.stats.failed++;
            setCardBadge(cardEl, 'skip', 'AI异常');
            updateStatsUI();
            continue;
          }
          const threshold = Number(state.config.aiFiltering.score) ?? 10;
          const posDesc = aiRes.positive.map((p) => `+${p.score}${p.reason}`).join('；');
          const negDesc = aiRes.negative.map((n) => `-${n.score}${n.reason}`).join('；');
          aiTotalScore = aiRes.totalScore;
          aiSummaryReason = `加分:[${posDesc || '无'}] 扣分:[${negDesc || '无'}]`;
          aiScoreTag = `AI:${aiRes.totalScore >= 0 ? '+' : ''}${aiRes.totalScore}分`;

          if (aiRes.totalScore < threshold) {
            state.stats.skipped++;
            setCardBadge(cardEl, 'skip', `${aiScoreTag}淘汰`);
            addLog(
              'skip',
              `AI淘汰 [${detailInfo.jobName} | ${detailInfo.salary} | ${detailInfo.companyName}] (${aiRes.elapsedSec || '?'}s) -> 总分 ${aiRes.totalScore}(<${threshold}) | ${aiSummaryReason}`
            );
            enqueueFeishuRecord(detailInfo, {
              resultStatus: 'AI淘汰',
              aiScore: aiTotalScore,
              reason: `总分${aiTotalScore}(<${threshold}) ${aiSummaryReason}`
            });
            if (state.config.useCache?.value && !state.config.dryRun) {
              recordCache(detailInfo.jobId, `${aiScoreTag}淘汰`);
            }
            updateStatsUI();
            await sleep(randomInt(450, 900));
            continue;
          }
          addLog(
            'info',
            `AI通过 [${detailInfo.jobName}] (${aiRes.elapsedSec || '?'}s) -> 总分 ${aiRes.totalScore}(≥${threshold}) | ${aiSummaryReason}`
          );
        }

        // 第三关：AI 定制招呼语（aiGreeting）
        let aiGreetingText = '';
        const needChatAction = state.config.actionMode === 'chat' || state.config.actionMode === 'both';
        if (state.config.aiGreeting?.enable && needChatAction) {
          setCardBadge(cardEl, 'working', 'AI写招呼语...');
          addLog('info', `正在 AI 生成招呼语 [${detailInfo.jobName}]...`);
          const greetRes = await callAIGreeting(detailInfo, (sec) => {
            setCardBadge(cardEl, 'working', `写招呼语 ${sec}s...`);
          });
          if (state.stopRequested) break;
          if (greetRes.ok) {
            if (isInvalidAiGreeting(greetRes.greeting)) {
              addLog('warn', '  └ 拦截 AI 招呼语：检测到简历仍是占位符，请先在「记录」页导入真实简历配置！');
            } else {
              aiGreetingText = greetRes.greeting;
              addLog('info', `  └ AI招呼语 (${greetRes.elapsedSec || '?'}s)：${aiGreetingText}`);
            }
          } else {
            addLog('warn', `AI生成招呼语失败（将用默认流程）：${greetRes.error}`);
          }
        }

        // 执行投递
        const res = await executeApplyOnDetail(detailPane, detailInfo, aiGreetingText);
        if (res.status === 'risk') {
          pauseForRisk(res.reason);
          cursor--;
          visitedKeys.delete(visitKey);
          await waitWhilePaused();
          continue;
        }

        const distTag = detailInfo.distanceKm !== null ? ` · 约${detailInfo.distanceKm}km` : '';
        if (res.status === 'skip') {
          state.stats.skipped++;
          setCardBadge(cardEl, 'skip', res.reason.slice(0, 12));
          addLog('skip', `跳过 [${detailInfo.jobName}] -> ${res.reason}`);
          enqueueFeishuRecord(detailInfo, { resultStatus: '规则跳过', aiScore: aiTotalScore, reason: res.reason });
        } else if (res.status === 'dryrun') {
          state.stats.applied++;
          setCardBadge(cardEl, 'dryrun', aiScoreTag ? `试跑 ${aiScoreTag}` : '试跑命中');
          addLog(
            'success',
            `[试跑命中] ${detailInfo.jobName} | ${detailInfo.salary} | ${detailInfo.companyName}${distTag} ${aiScoreTag}`
          );
          enqueueFeishuRecord(detailInfo, {
            resultStatus: '试跑命中',
            action: '试跑预览',
            aiScore: aiTotalScore,
            reason: aiSummaryReason || '规则匹配通过',
            aiGreeting: aiGreetingText
          });
        } else if (res.status === 'applied') {
          state.stats.applied++;
          setCardBadge(cardEl, 'done', aiScoreTag ? `✓ ${aiScoreTag}` : `✓ ${res.action}`);
          recordApplied(detailInfo, `${res.action}${aiScoreTag ? ` ${aiScoreTag}` : ''}`);
          addLog(
            'success',
            `投递成功 [${res.action}] ${detailInfo.jobName} | ${detailInfo.salary} | ${detailInfo.companyName}${distTag} ${aiScoreTag}`
          );
          enqueueFeishuRecord(detailInfo, {
            resultStatus: '已投递',
            action: res.action,
            aiScore: aiTotalScore,
            reason: aiSummaryReason || '投递成功',
            aiGreeting: aiGreetingText
          });
        } else {
          state.stats.failed++;
          setCardBadge(cardEl, 'skip', '投递失败');
          addLog('error', `失败 [${detailInfo.jobName}] -> ${res.reason}`);
          enqueueFeishuRecord(detailInfo, {
            resultStatus: '投递失败',
            aiScore: aiTotalScore,
            reason: res.reason
          });
        }

        updateStatsUI();

        // 防风控随机间隔（以 delayDeliveryInterval 为基准 ±20% 抖动）
        if (!state.stopRequested && state.stats.applied < maxLimit) {
          const baseSec = Math.max(2, Number(state.config.delayDeliveryInterval) || 8);
          const delayMs = state.config.dryRun
            ? randomInt(700, 1400)
            : randomInt(Math.round(baseSec * 800), Math.round(baseSec * 1250));
          addLog('info', `等待 ${(delayMs / 1000).toFixed(1)} 秒后继续...`);
          let elapsed = 0;
          while (elapsed < delayMs && !state.stopRequested) {
            await sleep(250);
            elapsed += 250;
            if (state.paused) await waitWhilePaused();
          }
        }
      }
    } catch (err) {
      addLog('error', `运行异常：${err?.message || String(err)}`);
    } finally {
      clearActiveCardHighlight();
      state.running = false;
      state.paused = false;
      state.stopRequested = false;
      updateUIStatus();
      addLog(
        'info',
        `任务结束 | 扫描:${state.stats.scanned} 投递/命中:${state.stats.applied} 跳过:${state.stats.skipped} 失败:${state.stats.failed}`
      );
      await flushFeishuQueue('停止/结束自动同步');
    }
  }

  function pauseForRisk(reason) {
    state.paused = true;
    updateUIStatus();
    showAlert('warn', `检测到平台限制/验证（${reason}），已自动暂停！处理后点击“继续”。`);
    addLog('warn', `安全暂停：${reason}`);
    sendNotification('鱼泡AI求职助手 - 需要人工介入', `检测到 ${reason}，已自动暂停投递。`);
    flushFeishuQueue('风控暂停自动同步');
  }

  function togglePause() {
    if (!state.running) return;
    state.paused = !state.paused;
    if (!state.paused) hideAlert();
    updateUIStatus();
    addLog('info', state.paused ? '已暂停任务' : '已恢复继续');
    if (state.paused) {
      flushFeishuQueue('暂停自动同步');
    }
  }

  function stopAutomation() {
    if (!state.running) return;
    state.stopRequested = true;
    state.paused = false;
    if (state.activeAIPort) {
      try {
        state.activeAIPort.disconnect();
      } catch (_) {}
      state.activeAIPort = null;
    }
    updateUIStatus();
    addLog('warn', '正在停止任务...');
  }

  // ==================== /chat/ 页面自动发招呼语协作 ====================
  async function runChatPageHelper() {
    chrome.storage.local.get([STORAGE_KEYS.PENDING_CHAT], async (res) => {
      const task = res[STORAGE_KEYS.PENDING_CHAT];
      if (!task || !task.greeting) return;
      if (Date.now() - task.createdAt > 30000) {
        chrome.runtime.sendMessage({ type: 'CLEAR_PENDING_CHAT' });
        return;
      }

      const banner = document.createElement('div');
      banner.id = 'yp-chat-banner';
      banner.textContent = `鱼泡AI求职助手：正在为「${task.jobTitle || '目标岗位'}」发送 AI 招呼语...`;
      document.body.appendChild(banner);

      let ready = false;
      for (let i = 0; i < 25; i++) {
        const editor = document.querySelector('div.fb-editor[data-fish-editor="true"]');
        const btn = document.querySelector('.fb-chat-footer button.btn-send');
        if (editor && btn && isVisible(editor)) {
          ready = true;
          break;
        }
        await sleep(300);
      }

      if (!ready) {
        banner.textContent = '鱼泡AI求职助手：未检测到聊天输入框，已跳过。';
        chrome.runtime.sendMessage({ type: 'CHAT_GREETING_DONE', ok: false, detail: '聊天页未加载出输入框' });
        setTimeout(() => banner.remove(), 3000);
        return;
      }

      await sleep(500);
      const sendRes = await sendGreetingViaMainWorld(task.greeting);
      banner.textContent = sendRes.ok ? '鱼泡AI求职助手：AI 招呼语发送成功！' : `鱼泡AI求职助手：${sendRes.detail}`;
      chrome.runtime.sendMessage({ type: 'CHAT_GREETING_DONE', ok: sendRes.ok, detail: sendRes.detail });
      setTimeout(() => banner.remove(), 2500);
    });
  }

  // ==================== UI 辅助与渲染 ====================
  function addLog(level, msg) {
    state.logs.push({ time: nowTimeStr(), level, msg });
    if (state.logs.length > 250) state.logs.shift();
    if (!state.ui?.logBox) return;
    const line = document.createElement('div');
    line.className = `yp-log-line yp-log-${level}`;
    line.innerHTML = `<span class="yp-log-time">[${nowTimeStr()}]</span>${escapeHtml(msg)}`;
    state.ui.logBox.appendChild(line);
    state.ui.logBox.scrollTop = state.ui.logBox.scrollHeight;
  }

  function showAlert(type, text) {
    if (!state.ui?.alertBox) return;
    state.ui.alertBox.className = `yp-alert show yp-alert-${type}`;
    state.ui.alertBox.textContent = text;
  }

  function hideAlert() {
    if (!state.ui?.alertBox) return;
    state.ui.alertBox.className = 'yp-alert';
    state.ui.alertBox.textContent = '';
  }

  function updateStatsUI() {
    if (!state.ui) return;
    state.ui.statScanned.textContent = String(state.stats.scanned);
    state.ui.statApplied.textContent = String(state.stats.applied);
    state.ui.statSkipped.textContent = String(state.stats.skipped);
    state.ui.statFailed.textContent = String(state.stats.failed);
    state.ui.fabSub.textContent = state.running ? `已投${state.stats.applied}` : 'AI助手';
  }

  function updateUIStatus() {
    if (!state.ui) return;
    const { startBtn, pauseBtn, stopBtn, logoDot, fab } = state.ui;
    if (state.running) {
      startBtn.disabled = true;
      pauseBtn.disabled = false;
      stopBtn.disabled = false;
      pauseBtn.textContent = state.paused ? '继续' : '暂停';
      logoDot.className = `yp-logo-dot ${state.paused ? 'paused' : 'running'}`;
      fab.classList.add('is-running');
    } else {
      startBtn.disabled = false;
      pauseBtn.disabled = true;
      stopBtn.disabled = true;
      pauseBtn.textContent = '暂停';
      logoDot.className = 'yp-logo-dot';
      fab.classList.remove('is-running');
    }
    updateStatsUI();
  }

  function renderHistory() {
    if (!state.ui?.historyList) return;
    const entries = Object.values(state.appliedMap || {}).reverse();
    state.ui.historyCount.textContent = `已投 ${entries.length} 条 · 缓存 ${Object.keys(state.cacheMap || {}).length} 条`;
    if (entries.length === 0) {
      state.ui.historyList.innerHTML =
        '<div class="yp-history-item" style="color:#94a3b8;text-align:center;">暂无投递记录</div>';
      return;
    }
    state.ui.historyList.innerHTML = entries
      .slice(0, 100)
      .map(
        (item) => `
        <div class="yp-history-item">
          <div class="yp-history-top">
            <a href="${escapeHtml(item.url)}" target="_blank">${escapeHtml(item.title || item.jobId)}</a>
            <span style="color:#059669;flex-shrink:0;">${escapeHtml(item.salary || '')}</span>
          </div>
          <div class="yp-history-sub">${escapeHtml(item.company || '未知公司')}${item.hrName ? ` · ${escapeHtml(item.hrName)}` : ''} · ${escapeHtml(item.action || '已投')} · ${escapeHtml(item.time || '')}</div>
        </div>`
      )
      .join('');
  }

  function exportHistoryCSV() {
    const entries = Object.values(state.appliedMap || {});
    if (entries.length === 0) return addLog('warn', '当前没有可导出的投递记录');
    const headers = ['岗位ID', '岗位名称', '薪资', '公司名称', '招聘人', '投递方式与评分', '投递时间', '详情链接'];
    const esc = (v) => `"${String(v || '').replace(/"/g, '""')}"`;
    const rows = [
      headers.join(','),
      ...entries.map((it) => [it.jobId, it.title, it.salary, it.company, it.hrName, it.action, it.time, it.url].map(esc).join(','))
    ];
    const blob = new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `鱼泡AI求职助手_投递记录_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    addLog('success', `已导出 ${entries.length} 条投递记录 CSV`);
  }

  function applyConfigToUI() {
    const c = state.config;
    const u = state.ui;
    if (!u) return;
    u.dryRun.checked = Boolean(c.dryRun);
    u.actionMode.value = c.actionMode || 'both';
    u.deliveryLimit.value = c.deliveryLimit?.value ?? 90;
    u.delayInterval.value = c.delayDeliveryInterval ?? 8;
    u.salaryEnable.checked = Boolean(c.salaryRange?.enable);
    u.salaryMin.value = c.salaryRange?.value?.[0] ?? 7;
    u.salaryMax.value = c.salaryRange?.value?.[1] ?? 25;
    u.salaryStrict.checked = Boolean(c.salaryRange?.value?.[2]);

    u.companyEnable.checked = Boolean(c.company?.enable);
    u.companyMode.value = c.company?.include ? 'include' : 'exclude';
    u.companyValue.value = joinWords(c.company?.value);

    u.jobTitleEnable.checked = Boolean(c.jobTitle?.enable);
    u.jobTitleMode.value = c.jobTitle?.include ? 'include' : 'exclude';
    u.jobTitleValue.value = joinWords(c.jobTitle?.value);

    u.jobContentEnable.checked = Boolean(c.jobContent?.enable);
    u.jobContentMode.value = c.jobContent?.include ? 'include' : 'exclude';
    u.jobContentValue.value = joinWords(c.jobContent?.value);

    u.jobAddressEnable.checked = Boolean(c.jobAddress?.enable);
    u.jobAddressValue.value = joinWords(c.jobAddress?.value);
    u.homeCoord.value = c.homeCoord || '';
    u.maxDistanceKm.value = c.maxDistanceKm || 0;

    u.friendStatus.checked = Boolean(c.friendStatus?.value);
    u.activityFilter.checked = Boolean(c.activityFilter?.value);
    u.sameCompanyFilter.checked = Boolean(c.sameCompanyFilter?.value);
    u.sameHrFilter.checked = Boolean(c.sameHrFilter?.value);
    u.useCache.checked = Boolean(c.useCache?.value);
    u.notification.checked = Boolean(c.notification?.value);
    u.resumeNameKeyword.value = c.resumeNameKeyword || '';
    u.autoCloseChatTab.checked = Boolean(c.autoCloseChatTab);

    // AI 设置
    u.aiBaseUrl.value = c.aiBaseUrl || '';
    u.aiApiKey.value = c.aiApiKey || '';
    u.aiModel.value = c.aiModel || '';
    const matchedPreset = Object.entries(AI_PRESETS).find(
      ([, p]) => p.baseUrl.replace(/\/+$/, '') === String(c.aiBaseUrl || '').trim().replace(/\/+$/, '')
    );
    u.aiPreset.value = matchedPreset ? matchedPreset[0] : '';
    u.aiDisableThinking.checked = c.aiDisableThinking !== false;
    u.aiFilterEnable.checked = Boolean(c.aiFiltering?.enable);
    u.aiFilterScore.value = c.aiFiltering?.score ?? 10;
    u.aiFilterPromptSys.value = c.aiFiltering?.prompt?.find((p) => p.role === 'system')?.content || '';
    u.aiGreetingEnable.checked = Boolean(c.aiGreeting?.enable);
    u.aiGreetingPromptUser.value = c.aiGreeting?.prompt?.find((p) => p.role === 'user')?.content || '';

    // 飞书多维表格设置
    const f = c.feishu || DEFAULT_CONFIG.feishu;
    u.feishuEnable.checked = Boolean(f.enable);
    u.feishuAppId.value = f.appId || '';
    u.feishuAppSecret.value = f.appSecret || '';
    u.feishuAppToken.value = f.appToken || '';
    u.feishuTableId.value = f.tableId || '';
    u.feishuOnlyApplied.checked = Boolean(f.onlyApplied);
    updateFeishuQueueUI();
  }

  function readConfigFromUI() {
    const u = state.ui;
    const c = state.config;
    if (!u) return;

    c.dryRun = u.dryRun.checked;
    c.actionMode = u.actionMode.value;
    c.deliveryLimit = { value: Math.max(1, Math.min(500, Number(u.deliveryLimit.value) || 90)) };
    c.delayDeliveryInterval = Math.max(2, Number(u.delayInterval.value) || 8);
    c.salaryRange = {
      enable: u.salaryEnable.checked,
      value: [Math.max(0, Number(u.salaryMin.value) || 0), Math.max(0, Number(u.salaryMax.value) || 0), u.salaryStrict.checked]
    };
    c.company = {
      enable: u.companyEnable.checked,
      include: u.companyMode.value === 'include',
      value: splitWords(u.companyValue.value)
    };
    c.jobTitle = {
      enable: u.jobTitleEnable.checked,
      include: u.jobTitleMode.value === 'include',
      value: splitWords(u.jobTitleValue.value)
    };
    c.jobContent = {
      enable: u.jobContentEnable.checked,
      include: u.jobContentMode.value === 'include',
      value: splitWords(u.jobContentValue.value)
    };
    c.jobAddress = {
      enable: u.jobAddressEnable.checked,
      include: true,
      value: splitWords(u.jobAddressValue.value)
    };
    c.homeCoord = u.homeCoord.value.trim();
    c.maxDistanceKm = Math.max(0, Number(u.maxDistanceKm.value) || 0);
    c.friendStatus = { value: u.friendStatus.checked };
    c.activityFilter = { value: u.activityFilter.checked };
    c.sameCompanyFilter = { value: u.sameCompanyFilter.checked, expire: c.sameCompanyFilter?.expire ?? 604800000 };
    c.sameHrFilter = { value: u.sameHrFilter.checked, expire: c.sameHrFilter?.expire ?? 0 };
    c.useCache = { value: u.useCache.checked, expire: c.useCache?.expire ?? 604800000 };
    c.notification = { value: u.notification.checked };
    c.resumeNameKeyword = u.resumeNameKeyword.value.trim();
    c.autoCloseChatTab = u.autoCloseChatTab.checked;

    c.aiBaseUrl = u.aiBaseUrl.value.trim();
    c.aiApiKey = u.aiApiKey.value.trim();
    c.aiModel = u.aiModel.value.trim();
    c.aiDisableThinking = u.aiDisableThinking.checked;
    c.aiFiltering.enable = u.aiFilterEnable.checked;
    c.aiFiltering.score = Number.isFinite(Number(u.aiFilterScore.value)) ? Number(u.aiFilterScore.value) : 10;
    const fSys = c.aiFiltering.prompt.find((p) => p.role === 'system');
    if (fSys && u.aiFilterPromptSys.value.trim()) fSys.content = u.aiFilterPromptSys.value;

    c.aiGreeting.enable = u.aiGreetingEnable.checked;
    const gUser = c.aiGreeting.prompt.find((p) => p.role === 'user');
    if (gUser && u.aiGreetingPromptUser.value.trim()) gUser.content = u.aiGreetingPromptUser.value;

    // 飞书多维表格设置
    c.feishu = {
      ...(c.feishu || DEFAULT_CONFIG.feishu),
      enable: u.feishuEnable.checked,
      appId: u.feishuAppId.value.trim(),
      appSecret: u.feishuAppSecret.value.trim(),
      appToken: u.feishuAppToken.value.trim(),
      tableId: u.feishuTableId.value.trim(),
      onlyApplied: u.feishuOnlyApplied.checked
    };
  }

  function makeDraggable(rootEl, handleEl) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origRight = 18;
    let origTop = 76;

    handleEl.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = rootEl.getBoundingClientRect();
      origRight = Math.max(8, window.innerWidth - rect.right);
      origTop = Math.max(8, rect.top);
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      rootEl.style.right = `${Math.max(8, Math.min(window.innerWidth - 80, origRight - dx))}px`;
      rootEl.style.top = `${Math.max(8, Math.min(window.innerHeight - 60, origTop + dy))}px`;
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      chrome.storage.local.set({ [STORAGE_KEYS.PANEL_POS]: { top: rootEl.style.top, right: rootEl.style.right } });
    });
  }

  function mountPanel() {
    if (document.getElementById('yp-auto-root')) return;

    const root = document.createElement('div');
    root.id = 'yp-auto-root';
    root.innerHTML = `
      <div class="yp-fab" id="yp-fab" style="display:none;" title="展开鱼泡AI求职助手">
        <div class="yp-fab-title">鱼泡</div>
        <div class="yp-fab-sub" id="yp-fab-sub">AI助手</div>
      </div>
      <div class="yp-panel" id="yp-panel">
        <div class="yp-header" id="yp-drag-handle">
          <div class="yp-header-left">
            <span class="yp-logo-dot" id="yp-logo-dot"></span>
            <span class="yp-title">鱼泡AI求职助手</span>
            <span class="yp-badge-ver">v${EXT_VERSION}</span>
          </div>
          <div class="yp-header-actions">
            <button class="yp-icon-btn" id="yp-collapse-btn" title="收起为悬浮球">—</button>
          </div>
        </div>

        <div class="yp-stats">
          <div class="yp-stat-item">
            <div class="yp-stat-num" id="yp-stat-scanned">0</div>
            <div class="yp-stat-label">已扫描</div>
          </div>
          <div class="yp-stat-item">
            <div class="yp-stat-num success" id="yp-stat-applied">0</div>
            <div class="yp-stat-label">已投/命中</div>
          </div>
          <div class="yp-stat-item">
            <div class="yp-stat-num skip" id="yp-stat-skipped">0</div>
            <div class="yp-stat-label">已跳过</div>
          </div>
          <div class="yp-stat-item">
            <div class="yp-stat-num fail" id="yp-stat-failed">0</div>
            <div class="yp-stat-label">失败</div>
          </div>
        </div>

        <div class="yp-controls">
          <button class="yp-btn yp-btn-primary" id="yp-start-btn">▶ 开始投递</button>
          <button class="yp-btn yp-btn-warn" id="yp-pause-btn" disabled>暂停</button>
          <button class="yp-btn yp-btn-danger" id="yp-stop-btn" disabled>停止</button>
        </div>

        <div class="yp-tabs">
          <div class="yp-tab active" data-tab="config">筛选</div>
          <div class="yp-tab" data-tab="ai">AI</div>
          <div class="yp-tab" data-tab="feishu">飞书</div>
          <div class="yp-tab" data-tab="logs">日志</div>
          <div class="yp-tab" data-tab="history">记录</div>
        </div>

        <div class="yp-body">
          <div class="yp-alert" id="yp-alert-box"></div>

          <!-- 筛选规则页 -->
          <div class="yp-tab-pane active" data-pane="config">
            <div class="yp-dryrun-box">
              <label class="yp-check-row">
                <input type="checkbox" id="yp-dryrun" />
                <span>仅试跑筛选（不真点投递，先看打分与命中）</span>
              </label>
            </div>

            <div class="yp-field-row">
              <div class="yp-field">
                <label class="yp-label">投递动作</label>
                <select class="yp-select" id="yp-action-mode">
                  <option value="both">发送简历 + 免费聊(推荐)</option>
                  <option value="resume">仅点「发送简历」</option>
                  <option value="chat">仅点「免费聊」</option>
                </select>
              </div>
              <div class="yp-field">
                <label class="yp-label">上限/间隔(秒)</label>
                <div style="display:flex;gap:4px;">
                  <input class="yp-input" type="number" id="yp-delivery-limit" min="1" max="500" title="单次上限" />
                  <input class="yp-input" type="number" id="yp-delay-interval" min="2" max="120" title="投递间隔(秒)" />
                </div>
              </div>
            </div>

            <div class="yp-field">
              <label class="yp-label">
                <span><input type="checkbox" id="yp-salary-enable" style="vertical-align:middle;margin-right:4px;" />薪资区间(K/月)</span>
                <label style="font-weight:400;font-size:11px;color:#64748b;cursor:pointer;">
                  <input type="checkbox" id="yp-salary-strict" style="vertical-align:middle;" /> 严格模式
                </label>
              </label>
              <div style="display:flex;gap:6px;align-items:center;">
                <input class="yp-input" type="number" id="yp-salary-min" min="0" placeholder="最低K" />
                <span>~</span>
                <input class="yp-input" type="number" id="yp-salary-max" min="0" placeholder="最高K" />
              </div>
            </div>

            <div class="yp-field">
              <label class="yp-label">
                <span><input type="checkbox" id="yp-company-enable" style="vertical-align:middle;margin-right:4px;" />公司过滤</span>
                <select id="yp-company-mode" style="font-size:11px;border:1px solid #cbd5e1;border-radius:4px;">
                  <option value="exclude">排除以下词</option>
                  <option value="include">仅包含以下词</option>
                </select>
              </label>
              <textarea class="yp-textarea" id="yp-company-val" style="min-height:44px;"></textarea>
            </div>

            <div class="yp-field">
              <label class="yp-label">
                <span><input type="checkbox" id="yp-title-enable" style="vertical-align:middle;margin-right:4px;" />岗位名过滤</span>
                <select id="yp-title-mode" style="font-size:11px;border:1px solid #cbd5e1;border-radius:4px;">
                  <option value="exclude">排除以下词</option>
                  <option value="include">仅包含以下词</option>
                </select>
              </label>
              <textarea class="yp-textarea" id="yp-title-val" style="min-height:54px;"></textarea>
            </div>

            <div class="yp-field">
              <label class="yp-label">
                <span><input type="checkbox" id="yp-content-enable" style="vertical-align:middle;margin-right:4px;" />职位描述(JD)过滤</span>
                <select id="yp-content-mode" style="font-size:11px;border:1px solid #cbd5e1;border-radius:4px;">
                  <option value="exclude">排除以下词</option>
                  <option value="include">仅包含以下词</option>
                </select>
              </label>
              <input class="yp-input" type="text" id="yp-content-val" />
            </div>

            <div class="yp-field">
              <label class="yp-label">
                <span><input type="checkbox" id="yp-addr-enable" style="vertical-align:middle;margin-right:4px;" />区域白名单</span>
                <span class="yp-hint">例：朝阳,海淀,浦东,天河</span>
              </label>
              <input class="yp-input" type="text" id="yp-addr-val" placeholder="逗号分隔，勾选启用" />
            </div>

            <div class="yp-field-row">
              <div class="yp-field">
                <label class="yp-label">城市坐标(测距)</label>
                <select class="yp-select" id="yp-area-preset">
                  <option value="">常用城市中心快捷填充</option>
                  <option value="beijing">北京</option>
                  <option value="shanghai">上海</option>
                  <option value="guangzhou">广州</option>
                  <option value="shenzhen">深圳</option>
                  <option value="hangzhou">杭州</option>
                  <option value="chengdu">成都</option>
                  <option value="wuhan">武汉</option>
                  <option value="nanjing">南京</option>
                </select>
              </div>
              <div class="yp-field">
                <label class="yp-label">最大距离(km)</label>
                <input class="yp-input" type="number" id="yp-max-dist" min="0" placeholder="0=不限" />
              </div>
            </div>
            <div class="yp-field">
              <input class="yp-input" type="text" id="yp-home-coord" placeholder="经纬度 lat,lng（留空不测距）" />
            </div>

            <div class="yp-field">
              <label class="yp-label">多附件简历匹配词 <span class="yp-hint">弹窗选简历用</span></label>
              <input class="yp-input" type="text" id="yp-resume-kw" placeholder="例：测试（留空默认首份）" />
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 8px;">
              <label class="yp-check-row"><input type="checkbox" id="yp-friend-status" /><span>跳过已沟通</span></label>
              <label class="yp-check-row"><input type="checkbox" id="yp-activity-filter" /><span>过滤不活跃HR</span></label>
              <label class="yp-check-row"><input type="checkbox" id="yp-same-company" /><span>同公司7天去重</span></label>
              <label class="yp-check-row"><input type="checkbox" id="yp-same-hr" /><span>同HR永久去重</span></label>
              <label class="yp-check-row"><input type="checkbox" id="yp-use-cache" /><span>7天扫描缓存</span></label>
              <label class="yp-check-row"><input type="checkbox" id="yp-notification" /><span>完成桌面通知</span></label>
            </div>
            <label class="yp-check-row"><input type="checkbox" id="yp-auto-close-chat" /><span>AI发完招呼语自动关闭新开聊天页</span></label>

            <div style="display:flex;align-items:center;gap:8px;margin-top:8px;">
              <button type="button" class="yp-btn yp-btn-primary" id="yp-filter-save-btn" style="height:30px;font-size:12px;flex:none;padding:0 14px;">保存筛选配置</button>
              <span id="yp-filter-save-status" style="font-size:11.5px;color:#64748b;"></span>
            </div>
          </div>

          <!-- AI设置页 -->
          <div class="yp-tab-pane" data-pane="ai">
            <div class="yp-field-row">
              <div class="yp-field">
                <label class="yp-label">模型预设</label>
                <select class="yp-select" id="yp-ai-preset">
                  <option value="">选择服务商...</option>
                  <option value="zhipu_coding">智谱 GLM Coding Plan</option>
                  <option value="zhipu">智谱 GLM (免费 glm-4-flash)</option>
                  <option value="deepseek">DeepSeek</option>
                  <option value="siliconflow">硅基流动 SiliconFlow</option>
                  <option value="kimi">Kimi (Moonshot)</option>
                  <option value="qwen">通义千问 DashScope</option>
                  <option value="openai">OpenAI</option>
                  <option value="ollama">本地 Ollama</option>
                </select>
              </div>
              <div class="yp-field">
                <label class="yp-label">模型名称</label>
                <input class="yp-input" type="text" id="yp-ai-model" placeholder="deepseek-chat" />
              </div>
            </div>

            <div class="yp-field">
              <label class="yp-label">API Base URL <span class="yp-hint">OpenAI兼容接口</span></label>
              <input class="yp-input" type="text" id="yp-ai-base-url" placeholder="https://api.deepseek.com/v1" />
            </div>

            <div class="yp-field">
              <label class="yp-label">API Key <span class="yp-hint">仅保存在本机浏览器</span></label>
              <input class="yp-input" type="password" id="yp-ai-api-key" placeholder="sk-..." />
            </div>

            <label class="yp-check-row">
              <input type="checkbox" id="yp-ai-disable-thinking" />
              <span>关闭深度思考加速（智谱 GLM 推荐，可提速 3~5 倍）</span>
            </label>

            <div style="display:flex;align-items:center;gap:6px;margin-bottom:10px;flex-wrap:wrap;">
              <button type="button" class="yp-btn yp-btn-primary" id="yp-ai-save-btn" style="height:28px;font-size:12px;flex:none;padding:0 12px;">保存 AI 配置</button>
              <button type="button" class="yp-btn yp-btn-ghost" id="yp-ai-test-btn">测试 AI 连通性</button>
              <span id="yp-ai-test-status" style="font-size:11.5px;color:#64748b;"></span>
            </div>

            <div class="yp-dryrun-box" style="background:#eff6ff;border-color:#bfdbfe;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <label class="yp-check-row" style="color:#1e40af;">
                  <input type="checkbox" id="yp-ai-filter-enable" />
                  <span>AI 加减分智能筛选</span>
                </label>
                <div style="display:flex;align-items:center;gap:4px;font-size:12px;color:#1e40af;">
                  <span>≥</span>
                  <input class="yp-input" type="number" id="yp-ai-filter-score" style="width:56px;padding:3px 6px;" />
                  <span>分</span>
                </div>
              </div>
            </div>

            <div class="yp-field">
              <label class="yp-label">AI筛选评分规则 Prompt <span class="yp-hint">支持自定义加减分项</span></label>
              <textarea class="yp-textarea" id="yp-ai-filter-prompt" style="min-height:74px;font-size:11.5px;"></textarea>
            </div>

            <label class="yp-check-row" style="font-weight:600;color:#0f172a;">
              <input type="checkbox" id="yp-ai-greeting-enable" />
              <span>AI 定制打招呼语（自动按简历+JD生成80-130字纯文本）</span>
            </label>

            <div class="yp-field">
              <label class="yp-label">AI打招呼简历模板 Prompt <span class="yp-hint">支持 {{ jobData.* }}</span></label>
              <textarea class="yp-textarea" id="yp-ai-greeting-prompt" style="min-height:74px;font-size:11.5px;"></textarea>
            </div>
          </div>

          <!-- 飞书多维表格同步设置页 -->
          <div class="yp-tab-pane" data-pane="feishu">
            <label class="yp-check-row" style="font-weight:700;color:#0f172a;margin-bottom:8px;">
              <input type="checkbox" id="yp-feishu-enable" />
              <span>启用飞书多维表格同步</span>
            </label>

            <div class="yp-feishu-tip">
              <div class="yp-feishu-tip-title">请使用自动创建的模板表</div>
              <div>请填写已有多维表格的 App Token（或直接粘贴表格链接），点击「自动创建模板表」。其他 Table ID 因字段不一致可能报错，请勿修改模板字段名和类型。</div>
              <div class="yp-feishu-links">
                <a class="yp-pill-btn" href="https://open.feishu.cn/app" target="_blank" rel="noreferrer">创建应用</a>
                <a class="yp-pill-btn" href="https://open.feishu.cn/document/server-docs/docs/bitable-v1/bitable-overview" target="_blank" rel="noreferrer">AppToken获取文档</a>
                <button type="button" class="yp-pill-btn" id="yp-feishu-copy-perm-btn">复制批量开通权限</button>
              </div>
            </div>

            <div class="yp-field">
              <label class="yp-label">App ID</label>
              <input class="yp-input" type="text" id="yp-feishu-app-id" placeholder="cli_xxxxxxxxxxxxxxxx" />
            </div>

            <div class="yp-field">
              <label class="yp-label">App Secret</label>
              <input class="yp-input" type="password" id="yp-feishu-app-secret" placeholder="飞书应用 App Secret" />
            </div>

            <div class="yp-field">
              <label class="yp-label">App Token <span class="yp-hint">支持直接粘贴多维表/知识库链接</span></label>
              <input class="yp-input" type="text" id="yp-feishu-app-token" placeholder="如 bascnxxxxxxxxxxxx 或 https://xxx.feishu.cn/base/..." />
            </div>

            <div class="yp-field">
              <label class="yp-label">Table ID <span class="yp-hint">点右侧自动生成模板表</span></label>
              <div style="display:flex;gap:6px;">
                <input class="yp-input" type="text" id="yp-feishu-table-id" placeholder="tblxxxxxxxxxxxx" style="flex:1;" />
                <button type="button" class="yp-btn yp-btn-ghost" id="yp-feishu-create-tbl-btn" style="height:31px;white-space:nowrap;">自动创建</button>
              </div>
            </div>

            <label class="yp-check-row">
              <input type="checkbox" id="yp-feishu-only-applied" />
              <span>仅同步「已投递」岗位（不勾选则同步全部AI筛选结果）</span>
            </label>

            <div class="yp-feishu-note">
              访问 Token 由扩展后台自动获取及刷新，无需填写。应用需开通多维表格读写权限，并拥有目标文档编辑权限（右上角更多 → 添加文档应用）。启用后每处理 5 个岗位、暂停或停止时自动同步。密钥仅保存在本地浏览器，请勿分享。
            </div>

            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="yp-btn yp-btn-primary" id="yp-feishu-save-btn" style="height:30px;font-size:12px;">保存飞书配置</button>
              <button type="button" class="yp-btn yp-btn-ghost" id="yp-feishu-test-btn" style="height:30px;">测试连接</button>
              <button type="button" class="yp-btn yp-btn-ghost" id="yp-feishu-sync-now-btn" style="height:30px;">立即同步 (0)</button>
            </div>
            <div id="yp-feishu-status" style="font-size:11.5px;color:#64748b;margin-top:6px;"></div>
          </div>

          <!-- 日志页 -->
          <div class="yp-tab-pane" data-pane="logs">
            <div class="yp-log-toolbar">
              <span style="font-size:12px;color:#64748b;">实时执行日志（含AI加减分明细）</span>
              <button class="yp-btn yp-btn-ghost" id="yp-clear-logs-btn">清空日志</button>
            </div>
            <div class="yp-log-box" id="yp-log-box"></div>
          </div>

          <!-- 记录与配置导入导出 -->
          <div class="yp-tab-pane" data-pane="history">
            <div class="yp-field" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px;">
              <div style="font-weight:600;font-size:12px;color:#334155;margin-bottom:6px;">配置 JSON 导入 / 导出</div>
              <textarea class="yp-textarea" id="yp-json-box" style="min-height:54px;font-family:Consolas,monospace;font-size:11px;" placeholder="可直接点击「选文件导入」选择 .json 文件，或把 JSON 粘贴到此处点「粘贴导入」..."></textarea>
              <input type="file" id="yp-json-file-input" accept=".json,application/json" style="display:none;" />
              <div style="display:flex;gap:5px;margin-top:6px;flex-wrap:wrap;">
                <button type="button" class="yp-btn yp-btn-primary" id="yp-import-file-btn" style="height:28px;font-size:12px;flex:none;padding:0 10px;">选文件导入</button>
                <button type="button" class="yp-btn yp-btn-ghost" id="yp-import-json-btn">粘贴导入</button>
                <button type="button" class="yp-btn yp-btn-ghost" id="yp-export-json-btn">下载JSON</button>
                <button type="button" class="yp-btn yp-btn-ghost" id="yp-reset-cfg-btn">恢复默认</button>
              </div>
            </div>

            <div class="yp-log-toolbar">
              <span id="yp-history-count" style="font-size:11.5px;color:#64748b;">已投 0 条</span>
              <div style="display:flex;gap:5px;">
                <button class="yp-btn yp-btn-ghost" id="yp-export-csv-btn">导出CSV</button>
                <button class="yp-btn yp-btn-ghost" id="yp-clear-cache-btn">清缓存</button>
                <button class="yp-btn yp-btn-ghost" id="yp-clear-history-btn">清历史</button>
              </div>
            </div>
            <div class="yp-history-list" id="yp-history-list" style="max-height:168px;"></div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(root);

    const $ = (id) => root.querySelector(`#${id}`);
    state.ui = {
      root,
      fab: $('yp-fab'),
      fabSub: $('yp-fab-sub'),
      panel: $('yp-panel'),
      logoDot: $('yp-logo-dot'),
      alertBox: $('yp-alert-box'),
      statScanned: $('yp-stat-scanned'),
      statApplied: $('yp-stat-applied'),
      statSkipped: $('yp-stat-skipped'),
      statFailed: $('yp-stat-failed'),
      startBtn: $('yp-start-btn'),
      pauseBtn: $('yp-pause-btn'),
      stopBtn: $('yp-stop-btn'),
      dryRun: $('yp-dryrun'),
      actionMode: $('yp-action-mode'),
      deliveryLimit: $('yp-delivery-limit'),
      delayInterval: $('yp-delay-interval'),
      salaryEnable: $('yp-salary-enable'),
      salaryMin: $('yp-salary-min'),
      salaryMax: $('yp-salary-max'),
      salaryStrict: $('yp-salary-strict'),
      companyEnable: $('yp-company-enable'),
      companyMode: $('yp-company-mode'),
      companyValue: $('yp-company-val'),
      jobTitleEnable: $('yp-title-enable'),
      jobTitleMode: $('yp-title-mode'),
      jobTitleValue: $('yp-title-val'),
      jobContentEnable: $('yp-content-enable'),
      jobContentMode: $('yp-content-mode'),
      jobContentValue: $('yp-content-val'),
      jobAddressEnable: $('yp-addr-enable'),
      jobAddressValue: $('yp-addr-val'),
      areaPreset: $('yp-area-preset'),
      homeCoord: $('yp-home-coord'),
      maxDistanceKm: $('yp-max-dist'),
      resumeNameKeyword: $('yp-resume-kw'),
      friendStatus: $('yp-friend-status'),
      activityFilter: $('yp-activity-filter'),
      sameCompanyFilter: $('yp-same-company'),
      sameHrFilter: $('yp-same-hr'),
      useCache: $('yp-use-cache'),
      notification: $('yp-notification'),
      autoCloseChatTab: $('yp-auto-close-chat'),
      filterSaveBtn: $('yp-filter-save-btn'),
      filterSaveStatus: $('yp-filter-save-status'),
      aiPreset: $('yp-ai-preset'),
      aiModel: $('yp-ai-model'),
      aiBaseUrl: $('yp-ai-base-url'),
      aiApiKey: $('yp-ai-api-key'),
      aiDisableThinking: $('yp-ai-disable-thinking'),
      aiSaveBtn: $('yp-ai-save-btn'),
      aiTestBtn: $('yp-ai-test-btn'),
      aiTestStatus: $('yp-ai-test-status'),
      aiFilterEnable: $('yp-ai-filter-enable'),
      aiFilterScore: $('yp-ai-filter-score'),
      aiFilterPromptSys: $('yp-ai-filter-prompt'),
      aiGreetingEnable: $('yp-ai-greeting-enable'),
      aiGreetingPromptUser: $('yp-ai-greeting-prompt'),
      feishuEnable: $('yp-feishu-enable'),
      feishuAppId: $('yp-feishu-app-id'),
      feishuAppSecret: $('yp-feishu-app-secret'),
      feishuAppToken: $('yp-feishu-app-token'),
      feishuTableId: $('yp-feishu-table-id'),
      feishuOnlyApplied: $('yp-feishu-only-applied'),
      feishuCreateTblBtn: $('yp-feishu-create-tbl-btn'),
      feishuSaveBtn: $('yp-feishu-save-btn'),
      feishuTestBtn: $('yp-feishu-test-btn'),
      feishuSyncNowBtn: $('yp-feishu-sync-now-btn'),
      feishuStatus: $('yp-feishu-status'),
      jsonBox: $('yp-json-box'),
      logBox: $('yp-log-box'),
      historyList: $('yp-history-list'),
      historyCount: $('yp-history-count')
    };

    chrome.storage.local.get([STORAGE_KEYS.PANEL_POS], (res) => {
      const pos = res[STORAGE_KEYS.PANEL_POS];
      if (pos?.top && pos?.right) {
        root.style.top = pos.top;
        root.style.right = pos.right;
      }
    });

    makeDraggable(root, $('yp-drag-handle'));

    $('yp-collapse-btn').addEventListener('click', () => {
      state.collapsed = true;
      state.ui.panel.style.display = 'none';
      state.ui.fab.style.display = 'flex';
    });
    state.ui.fab.addEventListener('click', () => {
      state.collapsed = false;
      state.ui.fab.style.display = 'none';
      state.ui.panel.style.display = 'flex';
    });

    root.querySelectorAll('.yp-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const name = tab.getAttribute('data-tab');
        root.querySelectorAll('.yp-tab').forEach((t) => t.classList.toggle('active', t === tab));
        root.querySelectorAll('.yp-tab-pane').forEach((p) =>
          p.classList.toggle('active', p.getAttribute('data-pane') === name)
        );
      });
    });

    state.ui.startBtn.addEventListener('click', () => startAutomation());
    state.ui.pauseBtn.addEventListener('click', () => togglePause());
    state.ui.stopBtn.addEventListener('click', () => stopAutomation());

    $('yp-clear-logs-btn').addEventListener('click', () => {
      state.logs = [];
      state.ui.logBox.innerHTML = '';
    });
    $('yp-export-csv-btn').addEventListener('click', () => exportHistoryCSV());

    $('yp-clear-cache-btn').addEventListener('click', () => {
      state.cacheMap = {};
      chrome.storage.local.set({ [STORAGE_KEYS.CACHE_MAP]: {} });
      renderHistory();
      addLog('warn', '已清空 7 天扫描缓存');
    });

    $('yp-clear-history-btn').addEventListener('click', () => {
      if (!window.confirm('确定清空已投历史、同公司与同HR去重记录吗？')) return;
      state.appliedMap = {};
      state.companyMap = {};
      state.hrMap = {};
      chrome.storage.local.set({
        [STORAGE_KEYS.APPLIED]: {},
        [STORAGE_KEYS.COMPANY_MAP]: {},
        [STORAGE_KEYS.HR_MAP]: {}
      });
      renderHistory();
      addLog('warn', '已清空本地历史与同公司/同HR去重记录');
    });

    // 导入/导出 JSON 配置（支持选择本地 .json 文件或文本框粘贴）
    const applyImportedJsonText = (rawText, sourceLabel) => {
      try {
        const clean = String(rawText || '').replace(/^\uFEFF/, '').trim();
        if (!clean) throw new Error('内容为空');
        const raw = JSON.parse(clean);
        mergeImportedConfigJson(raw);
        saveConfig();
        applyConfigToUI();
        showAlert('info', `已通过${sourceLabel}成功导入配置（筛选规则、薪资、去重与 AI Prompt 已同步）！`);
        addLog('success', `成功导入 JSON 配置（${sourceLabel}）`);
      } catch (e) {
        showAlert('warn', `JSON 解析失败：${e.message}`);
      }
    };

    const jsonFileInput = $('yp-json-file-input');
    $('yp-import-file-btn').addEventListener('click', () => {
      jsonFileInput.value = '';
      jsonFileInput.click();
    });

    jsonFileInput.addEventListener('change', () => {
      const file = jsonFileInput.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const content = String(reader.result || '');
        state.ui.jsonBox.value = content;
        applyImportedJsonText(content, `文件 ${file.name}`);
      };
      reader.onerror = () => {
        showAlert('warn', '读取所选 JSON 文件失败');
      };
      reader.readAsText(file, 'utf-8');
    });

    $('yp-import-json-btn').addEventListener('click', () => {
      applyImportedJsonText(state.ui.jsonBox.value, '文本框粘贴');
    });

    $('yp-export-json-btn').addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      const jsonStr = JSON.stringify(state.config, null, 2);
      state.ui.jsonBox.value = jsonStr;
      navigator.clipboard?.writeText(jsonStr).catch(() => {});
      const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `yupao-ai-config_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showAlert('info', '已下载配置文件 JSON，并同时复制到剪贴板。');
    });

    $('yp-reset-cfg-btn').addEventListener('click', () => {
      if (!window.confirm('确定恢复为默认配置吗？（会保留你已填的 AI Key 与飞书密钥）')) return;
      const keepKey = state.config.aiApiKey;
      const keepUrl = state.config.aiBaseUrl;
      const keepModel = state.config.aiModel;
      const keepFeishu = structuredClone(state.config.feishu || DEFAULT_CONFIG.feishu);
      state.config = structuredClone(DEFAULT_CONFIG);
      state.config.aiApiKey = keepKey;
      state.config.aiBaseUrl = keepUrl;
      state.config.aiModel = keepModel;
      state.config.feishu = keepFeishu;
      saveConfig();
      applyConfigToUI();
      addLog('info', '已恢复默认配置');
    });

    // 飞书多维表格操作事件
    $('yp-feishu-copy-perm-btn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(FEISHU_PERMISSIONS_JSON);
        state.ui.feishuStatus.style.color = '#059669';
        state.ui.feishuStatus.textContent = '已复制批量开通权限 JSON！在飞书开放平台 → 权限管理 → 批量导入即可。';
      } catch (_) {
        state.ui.feishuStatus.style.color = '#d97706';
        state.ui.feishuStatus.textContent = '复制失败，请检查浏览器剪贴板权限。';
      }
    });

    state.ui.feishuSaveBtn.addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      state.ui.feishuStatus.style.color = '#059669';
      state.ui.feishuStatus.textContent = '飞书配置已保存到本机浏览器。';
      addLog('info', '已保存飞书多维表格配置');
    });

    state.ui.feishuTestBtn.addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      const f = state.config.feishu;
      state.ui.feishuStatus.style.color = '#64748b';
      state.ui.feishuStatus.textContent = '正在获取访问 Token 并测试连接...';
      state.ui.feishuTestBtn.disabled = true;
      chrome.runtime.sendMessage(
        {
          type: 'FEISHU_TEST_CONNECTION',
          appId: f.appId,
          appSecret: f.appSecret,
          appToken: f.appToken
        },
        (resp) => {
          state.ui.feishuTestBtn.disabled = false;
          if (chrome.runtime.lastError || !resp?.ok) {
            state.ui.feishuStatus.style.color = '#dc2626';
            state.ui.feishuStatus.textContent = `连接失败：${chrome.runtime.lastError?.message || resp?.error || '未知错误'}`;
          } else {
            if (resp.resolvedAppToken && resp.resolvedAppToken !== f.appToken) {
              state.config.feishu.appToken = resp.resolvedAppToken;
              state.ui.feishuAppToken.value = resp.resolvedAppToken;
              saveConfig();
            }
            state.ui.feishuStatus.style.color = '#059669';
            state.ui.feishuStatus.textContent = resp.resolvedAppToken
              ? `连接成功！已识别 App Token: ${resp.resolvedAppToken}`
              : '连接成功！应用凭证有效（Token 自动刷新）。';
          }
        }
      );
    });

    state.ui.feishuCreateTblBtn.addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      const f = state.config.feishu;
      state.ui.feishuStatus.style.color = '#64748b';
      state.ui.feishuStatus.textContent = '正在多维表格中自动创建模板表...';
      state.ui.feishuCreateTblBtn.disabled = true;
      chrome.runtime.sendMessage(
        {
          type: 'FEISHU_CREATE_TEMPLATE_TABLE',
          appId: f.appId,
          appSecret: f.appSecret,
          appToken: f.appToken,
          tableName: f.tableName || '鱼泡AI求职记录'
        },
        (resp) => {
          state.ui.feishuCreateTblBtn.disabled = false;
          if (chrome.runtime.lastError || !resp?.ok) {
            state.ui.feishuStatus.style.color = '#dc2626';
            state.ui.feishuStatus.textContent = `创建失败：${chrome.runtime.lastError?.message || resp?.error || '未知错误'}`;
          } else {
            state.config.feishu.appToken = resp.appToken || f.appToken;
            state.config.feishu.tableId = resp.tableId;
            state.ui.feishuAppToken.value = state.config.feishu.appToken;
            state.ui.feishuTableId.value = resp.tableId;
            saveConfig();
            state.ui.feishuStatus.style.color = '#059669';
            state.ui.feishuStatus.textContent = resp.reused
              ? `已关联已有模板表「${resp.tableName}」(Table ID: ${resp.tableId})`
              : `模板表「${resp.tableName}」创建成功！已自动填入 Table ID: ${resp.tableId}`;
            addLog('success', `飞书模板表就绪：${resp.tableName} (${resp.tableId})`);
          }
        }
      );
    });

    state.ui.feishuSyncNowBtn.addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      if (state.feishuQueue.length === 0) {
        state.ui.feishuStatus.style.color = '#64748b';
        state.ui.feishuStatus.textContent = '当前没有待同步的岗位记录。';
        return;
      }
      flushFeishuQueue('手动立即同步');
    });

    state.ui.areaPreset.addEventListener('change', () => {
      const coord = CITY_PRESET_COORDS[state.ui.areaPreset.value] || '';
      if (coord) {
        state.ui.homeCoord.value = coord;
        readConfigFromUI();
        saveConfig();
      }
    });

    state.ui.aiPreset.addEventListener('change', () => {
      const preset = AI_PRESETS[state.ui.aiPreset.value];
      if (preset) {
        state.ui.aiBaseUrl.value = preset.baseUrl;
        state.ui.aiModel.value = preset.model;
        readConfigFromUI();
        saveConfig();
      }
    });

    state.ui.filterSaveBtn.addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      state.ui.filterSaveStatus.style.color = '#059669';
      state.ui.filterSaveStatus.textContent = `已保存 (${nowTimeStr()})`;
      addLog('info', '已保存筛选规则配置');
    });

    state.ui.aiSaveBtn.addEventListener('click', () => {
      readConfigFromUI();
      saveConfig();
      state.ui.aiTestStatus.style.color = '#059669';
      state.ui.aiTestStatus.textContent = 'AI 配置已保存！';
      addLog('info', `已保存 AI 配置（模型：${state.config.aiModel || '未填'}）`);
    });

    state.ui.aiTestBtn.addEventListener('click', async () => {
      readConfigFromUI();
      saveConfig();
      state.ui.aiTestStatus.style.color = '#64748b';
      state.ui.aiTestStatus.textContent = '测试中...';
      state.ui.aiTestBtn.disabled = true;
      const resp = await requestAIThroughPort(
        {
          type: 'AI_TEST_CONNECTION',
          baseUrl: state.config.aiBaseUrl,
          apiKey: state.config.aiApiKey,
          model: state.config.aiModel,
          disableThinking: state.config.aiDisableThinking !== false
        },
        (sec) => {
          state.ui.aiTestStatus.textContent = `等待响应中 (${sec}s)...`;
        }
      );
      state.ui.aiTestBtn.disabled = false;
      if (!resp?.ok) {
        state.ui.aiTestStatus.style.color = '#dc2626';
        state.ui.aiTestStatus.textContent = `失败：${resp?.error || '未知错误'}`;
      } else {
        state.ui.aiTestStatus.style.color = '#059669';
        state.ui.aiTestStatus.textContent = `连接成功 (${resp.reply} · ${resp.elapsedSec || '?'}s)`;
      }
    });

    // 所有输入变更实时保存（同时监听 input 防抖 + change 立即保存，防止粘贴后未失焦直接刷新丢失）
    let inputSaveTimer = null;
    const scheduleAutoSave = () => {
      clearTimeout(inputSaveTimer);
      inputSaveTimer = setTimeout(() => {
        readConfigFromUI();
        saveConfig();
        if (state.ui?.filterSaveStatus) {
          state.ui.filterSaveStatus.style.color = '#059669';
          state.ui.filterSaveStatus.textContent = `已自动保存 (${nowTimeStr()})`;
        }
      }, 260);
    };
    root.querySelectorAll('input, select, textarea').forEach((el) => {
      if (el.id === 'yp-json-box' || el.id === 'yp-json-file-input' || el.id === 'yp-area-preset' || el.id === 'yp-ai-preset') return;
      el.addEventListener('input', scheduleAutoSave);
      el.addEventListener('change', () => {
        clearTimeout(inputSaveTimer);
        readConfigFromUI();
        saveConfig();
      });
    });

    applyConfigToUI();
    renderHistory();
    updateUIStatus();
    addLog('info', `鱼泡AI求职助手 v${EXT_VERSION} 已就绪。支持多维规则筛选、AI打分与招呼语、以及飞书多维表格自动同步；建议先勾选“仅试跑筛选”测试！`);
  }

  // ==================== 启动入口 ====================
  async function init() {
    await loadStorage();

    if (isChatPage()) {
      runChatPageHelper();
      return;
    }

    mountPanel();
    if (!isListPage()) {
      setTimeout(() => {
        if (!isListPage() && state.ui && !state.running) {
          state.collapsed = true;
          state.ui.panel.style.display = 'none';
          state.ui.fab.style.display = 'flex';
        }
      }, 1600);
    }

    let lastHref = window.location.href;
    setInterval(() => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        if (isChatPage()) {
          if (state.ui?.root) state.ui.root.style.display = 'none';
          runChatPageHelper();
        } else {
          if (state.ui?.root) state.ui.root.style.display = 'block';
        }
      }
    }, 1000);
  }

  init();
})();
