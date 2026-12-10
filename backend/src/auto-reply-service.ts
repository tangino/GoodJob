/**
 * 自动回复 Bot（WhatsApp 首响代班）。
 *
 * 目标：客户来消息，业务员在忙 / 在睡 / 在飞机上时，Bot 先顶上回一条；
 * 但**不许瞎编、不许乱报价、不许拿模板假装 AI 写过**。
 *
 * 取舍：
 * - 模型不通 → 整次停下（status=stopped），不发送任何模板文本，并进入 3 分钟冷却；
 * - 价格 / 折扣 / 合同 / 投诉 / 索赔 → 一律不自动发，落成「待人工」草稿；
 * - 活跃时段、每日上限、单客间隔、客户语言、回复长度，全部有闸；
 * - 每条回复都留审计（触发消息、模型、耗时、状态、原因），界面上能逐条看到为什么回 / 为什么不回。
 *
 * 与 whatsapp-plugin 的 auto-chat-service 是两套：那套跑在插件服务（:3100）上，
 * 用的不是本 CRM 的客户库与知识库；这里直接吃 store.customers / whatsappMessages / knowledgeAssets。
 */
import { randomBytes } from "node:crypto";
import { callAiModelResilient, extractJsonObject } from "./ai-model-runtime.js";
import { readJsonSetting, writeJsonSetting } from "./json-settings.js";
import { getKbTrainingRepository } from "./kb-training/kb-training-repository.js";
import { getStore } from "./store.js";
import { whatsappWebManager } from "./whatsapp-service.js";
import type { AiModelConfig, Customer, SessionUser, WhatsAppMessage } from "./types.js";

export interface AutoReplySettings {
  /** 总开关：关着就一条都不回，也不生成草稿 */
  enabled: boolean;
  /** draft = 只生成草稿等人工点发送；auto = 通过守卫后直接发 */
  mode: "draft" | "auto";
  /** 收到消息后等多久再回（秒）：留给业务员插话的窗口 */
  delaySeconds: number;
  activeHoursStart: number;
  activeHoursEnd: number;
  timezone: string;
  /** 每个账号每天最多自动发多少条 */
  dailyLimit: number;
  /** 同一客户两次自动回复的最小间隔（分钟） */
  minIntervalMinutes: number;
  /** 命中这些词不自动回，转人工 */
  escalateKeywords: string[];
  /** 价格 / 折扣 / 合同类询问也转人工 */
  escalatePrice: boolean;
  /** 单条回复字符上限 */
  maxChars: number;
  /** 落款，空则不加 */
  signature: string;
  /** 指定模型（id / name / model 串），空 = 按「AI 模型配置」顺序挑 */
  model: string;
}

export type AutoReplyStatus = "sent" | "draft" | "skipped" | "stopped" | "failed";

export interface AutoReplyEntry {
  id: string;
  customerId: string;
  customerName: string;
  /** 触发这次回复的客户消息 id（去重用） */
  inboundMessageId: string;
  inboundText: string;
  replyText: string;
  status: AutoReplyStatus;
  /** 跳过 / 停下 / 待人工的原因，成功发送时为空 */
  reason: string;
  model: string;
  confidence: number;
  latencyMs: number;
  /** 发送后的 WhatsApp 消息 id */
  waMessageId: string;
  at: string;
}

export const AUTO_REPLY_DEFAULTS: AutoReplySettings = {
  enabled: false,
  mode: "draft",
  delaySeconds: 120,
  activeHoursStart: 8,
  activeHoursEnd: 22,
  timezone: "Asia/Shanghai",
  dailyLimit: 40,
  minIntervalMinutes: 30,
  escalateKeywords: ["投诉", "退款", "索赔", "律师", "取消订单", "refund", "claim", "lawsuit", "chargeback", "cancel order"],
  escalatePrice: true,
  maxChars: 480,
  signature: "",
  model: ""
};

export const AUTO_REPLY_LOG_LIMIT = 60;

const settingsKey = (userId: string) => `auto.reply.settings:${userId}`;
const logKey = (userId: string) => `auto.reply.log:${userId}`;

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export async function loadAutoReplySettings(userId: string): Promise<AutoReplySettings> {
  const saved = await readJsonSetting<Partial<AutoReplySettings>>(settingsKey(userId), {});
  return {
    ...AUTO_REPLY_DEFAULTS,
    ...saved,
    // 手改 / 老数据可能给出越界值，统一夹紧，避免出现「每天 9999 条」
    delaySeconds: clamp(Number(saved.delaySeconds ?? AUTO_REPLY_DEFAULTS.delaySeconds), 0, 3600),
    activeHoursStart: clamp(Number(saved.activeHoursStart ?? AUTO_REPLY_DEFAULTS.activeHoursStart), 0, 23),
    activeHoursEnd: clamp(Number(saved.activeHoursEnd ?? AUTO_REPLY_DEFAULTS.activeHoursEnd), 0, 23),
    dailyLimit: clamp(Number(saved.dailyLimit ?? AUTO_REPLY_DEFAULTS.dailyLimit), 1, 500),
    minIntervalMinutes: clamp(Number(saved.minIntervalMinutes ?? AUTO_REPLY_DEFAULTS.minIntervalMinutes), 0, 1440),
    maxChars: clamp(Number(saved.maxChars ?? AUTO_REPLY_DEFAULTS.maxChars), 80, 2000),
    mode: saved.mode === "auto" ? "auto" : "draft",
    enabled: Boolean(saved.enabled),
    escalateKeywords: Array.isArray(saved.escalateKeywords)
      ? saved.escalateKeywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 40)
      : AUTO_REPLY_DEFAULTS.escalateKeywords,
    escalatePrice: saved.escalatePrice === undefined ? AUTO_REPLY_DEFAULTS.escalatePrice : Boolean(saved.escalatePrice),
    signature: String(saved.signature || "").slice(0, 120),
    model: String(saved.model || "")
  };
}

export async function saveAutoReplySettings(userId: string, patch: Partial<AutoReplySettings>): Promise<AutoReplySettings> {
  await writeJsonSetting(settingsKey(userId), { ...(await readJsonSetting<Partial<AutoReplySettings>>(settingsKey(userId), {})), ...patch });
  return loadAutoReplySettings(userId);
}

export async function listAutoReplyEntries(userId: string, limit = AUTO_REPLY_LOG_LIMIT): Promise<AutoReplyEntry[]> {
  const rows = await readJsonSetting<AutoReplyEntry[]>(logKey(userId), []);
  return rows.slice(0, limit);
}

async function appendEntry(userId: string, entry: AutoReplyEntry): Promise<AutoReplyEntry> {
  const rows = await readJsonSetting<AutoReplyEntry[]>(logKey(userId), []);
  // 同一条客户消息只留一条记录：巡检、重连、刷新页面都不会刷屏
  const rest = entry.inboundMessageId ? rows.filter((r) => r.inboundMessageId !== entry.inboundMessageId) : rows;
  await writeJsonSetting(logKey(userId), [entry, ...rest].slice(0, AUTO_REPLY_LOG_LIMIT));
  return entry;
}

async function patchEntry(userId: string, entryId: string, patch: Partial<AutoReplyEntry>): Promise<AutoReplyEntry | null> {
  const rows = await readJsonSetting<AutoReplyEntry[]>(logKey(userId), []);
  let hit: AutoReplyEntry | null = null;
  const next = rows.map((row) => {
    if (row.id !== entryId) return row;
    hit = { ...row, ...patch };
    return hit;
  });
  await writeJsonSetting(logKey(userId), next);
  return hit;
}

/**
 * 客户可见性判断。
 *
 * 不用全局 canSeeOwner：它对"带 iamPermissions 但没注入 iamDataScope"的用户一律返回 false，
 * 而本模块的路由只挂了 requireAuth（没有按权限码注入数据范围），
 * 结果管理员点自己的客户也会被判定成"无权访问"。这里按角色重写一份，语义与 canSeeOwner 对齐。
 */
export function canAccessCustomer(user: SessionUser, customer: Customer): boolean {
  if (user.iamDataScope) {
    return customer.teamId === user.teamId && (user.iamDataScope.tenantWide || user.iamDataScope.ownerIds.includes(customer.ownerId));
  }
  if (user.role === "super_admin") return true;
  if (user.role === "admin" || user.role === "manager") return customer.teamId === user.teamId;
  return customer.ownerId === user.id;
}

/**
 * 消息时间基准。
 *
 * 消息的 createdAt 由数据库写入，本机实测 MySQL 的 `UTC_TIMESTAMP()` 比真实时间落后 8 小时
 * （系统时区 CST，写入值却按 UTC 减了 8 小时）。原先巡检和「等回复的客户」用 `Date.now()` 去减
 * createdAt，于是「客户 1 分钟前刚发来」被算成「8 小时前」，全部判过期：
 * 待回复列表永远空、重启后的补漏巡检永不生效。
 *
 * 所以新鲜度一律按「相对最新一条消息」的时间差算。只有当整库最新消息都在 24 小时以前
 * （长期停机或数据很旧）才退回真实时钟，避免系统一启动就把几个月前的老会话当新消息回掉。
 */
export function messageClock(msgs: Array<{ createdAt?: string }>): { nowMs: number } {
  let newest = 0;
  for (const m of msgs) {
    const t = Date.parse(m.createdAt || "");
    if (Number.isFinite(t) && t > newest) newest = t;
  }
  const jsNow = Date.now();
  const usable = newest > 0 && Math.abs(jsNow - newest) <= 24 * 3600 * 1000;
  return { nowMs: usable ? newest : jsNow };
}

/* ------------------------------------------------------------------ 通道 */

interface WaBindingLite {
  mode: string;
  status: string;
  clientId: string;
}

const loadBinding = (userId: string) =>
  readJsonSetting<WaBindingLite>(`whatsapp.gg.binding:${userId}`, { mode: "unbound", status: "unbound", clientId: "" });

/** 当前账号的 WhatsApp Web 通道是否真能发消息 */
export async function autoReplyChannel(userId: string): Promise<{ ready: boolean; detail: string }> {
  const binding = await loadBinding(userId);
  if (binding.mode !== "web-scan" || !binding.clientId) return { ready: false, detail: "没有扫码绑定 WhatsApp Web" };
  const live = whatsappWebManager.getClientStatus(binding.clientId);
  if (live !== "connected") return { ready: false, detail: `WhatsApp 当前状态：${live || "未连接"}` };
  return { ready: true, detail: "WhatsApp Web 已连接" };
}

/* ------------------------------------------------------------------ 模型 */

function modelCandidates(userId: string, preferred: string): AiModelConfig[] {
  const usable = getStore().aiModelConfigs.filter((c) => c.ownerId === userId && c.enabled && c.apiKey);
  const picked = preferred ? usable.find((c) => c.id === preferred || c.name === preferred || c.model === preferred) : undefined;
  const ordered = picked ? [picked, ...usable.filter((c) => c !== picked)] : [...usable];
  return ordered.sort((a, b) => Number(b.useEmailDraft) - Number(a.useEmailDraft));
}

/** 智能不可用的冷却期：连续失败后别再打通道，但界面要能看到为什么停 */
const cooldownUntil = new Map<string, number>();
const COOLDOWN_MS = 3 * 60 * 1000;

export function autoReplyIntelligence(userId: string): { ready: boolean; detail: string; coolingDownMs: number } {
  const coolingDownMs = Math.max(0, (cooldownUntil.get(userId) || 0) - Date.now());
  const candidates = modelCandidates(userId, "");
  if (!candidates.length) return { ready: false, detail: "没有启用中的 AI 模型（缺 apiKey 或全部禁用）", coolingDownMs };
  if (coolingDownMs > 0) {
    return { ready: false, detail: `模型刚失败过，冷却中（${Math.ceil(coolingDownMs / 1000)} 秒后再试）`, coolingDownMs };
  }
  return { ready: true, detail: `可用模型：${candidates[0].name || candidates[0].model}`, coolingDownMs: 0 };
}

/* ------------------------------------------------------------------ 知识库 */

interface KbHit {
  title: string;
  snippet: string;
  score: number;
}

/** 毫秒级检索：标题 / 标签 / 摘要命中关键词即可，够给模型当「可引用的事实」。 */
function matchKnowledge(query: string, limit = 3): KbHit[] {
  const store = getStore();
  const tokens = Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[\s,.;:!?/\\()[\]{}"'，。；：！？、]+/)
        .filter((w) => w.length >= 2)
    )
  ).slice(0, 24);
  if (!tokens.length) return [];
  return (store.knowledgeAssets || [])
    .map((asset) => {
      const rec = asset as unknown as Record<string, unknown>;
      const body = String(rec.summary || rec.content || rec.body || rec.notes || rec.salesUsageGuide || rec.productAdvantages || "");
      const hay = `${asset.title || ""} ${(asset.tags || []).join(" ")} ${String(rec.productModel || "")} ${body}`.toLowerCase();
      let score = 0;
      for (const token of tokens) if (hay.includes(token)) score += token.length >= 4 ? 3 : 1;
      return { title: String(asset.title || "知识库资料"), snippet: body.replace(/\s+/g, " ").slice(0, 220), score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * 训练库检索（只取 published 条目）。
 *
 * `matchKnowledge` 搜的是 store.knowledgeAssets，而「LONGTEC 全产品知识库」那 400+ 条训练成果
 * 存在 kb_training_candidates 里 —— 两张表不是一回事。不接这里，模型永远看不到产品参数，
 * 只能回客户一句「我没有确认的规格」，等于白训练。
 *
 * 按用户启用清单拉取并缓存 5 分钟：一条客户消息不值得为此连打三次库。
 */
const KB_FACT_CACHE = new Map<string, { at: number; facts: Array<{ q: string; a: string; tags: string }> }>();
const KB_FACT_TTL = 5 * 60_000;

async function trainedFacts(user: SessionUser): Promise<Array<{ q: string; a: string; tags: string }>> {
  const cached = KB_FACT_CACHE.get(user.id);
  if (cached && Date.now() - cached.at < KB_FACT_TTL) return cached.facts;
  const repository = getKbTrainingRepository();
  if (!repository) return cached?.facts || [];
  const facts: Array<{ q: string; a: string; tags: string }> = [];
  try {
    const kbIds = await repository.listEnabledKnowledgeBaseIds(user.id);
    for (const kbId of kbIds) {
      const rows = await repository.listPublishedCandidatesByKnowledgeBase(user.teamId, kbId, 500);
      for (const row of rows) {
        if (row.kind === "forbidden") continue;
        if (!row.answer) continue;
        facts.push({ q: row.question || "", a: row.answer, tags: (row.tags || []).join(" ") });
      }
    }
  } catch (error) {
    console.warn("[auto-reply] 训练库检索失败:", error instanceof Error ? error.message : error);
    return cached?.facts || [];
  }
  KB_FACT_CACHE.set(user.id, { at: Date.now(), facts });
  return facts;
}

/** 英文/中文虚词：不参与打分，否则 "what / is / the / for" 会把所有条目都算命中。 */
const KB_STOPWORDS = new Set([
  "the", "and", "for", "you", "your", "with", "what", "this", "that", "does", "did", "have", "has", "are", "was",
  "were", "can", "could", "would", "should", "how", "when", "where", "which", "why", "who", "our", "their", "its",
  "not", "but", "all", "any", "from", "about", "into", "than", "then", "there", "here", "they", "them", "will",
  "shall", "may", "might", "must", "been", "being", "one", "two", "use", "used", "using", "need", "needs", "want",
  "like", "just", "also", "very", "more", "most", "much", "many", "some", "such", "only", "over", "under", "after",
  "before", "between", "during", "because", "while", "please", "thanks", "thank", "hello", "dear", "kind", "regards",
  "是否", "有没有", "可以", "什么", "怎么", "多少", "需要", "我们", "你们", "他们", "这个", "那个", "请问", "一下"
]);

function pickTrainedFacts(facts: Array<{ q: string; a: string; tags: string }>, text: string, limit: number): KbHit[] {
  const tokens = Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[\s,.;:!?/\\()[\]{}"'，。；：！？、]+/)
        .filter((w) => w.length >= 2 && !KB_STOPWORDS.has(w))
    )
  ).slice(0, 24);
  if (!tokens.length) return [];
  // 型号类 token（含数字且带字母，如 im2000 / rf5000 / uni900a3）是强信号，必须压过普通词
  const isModel = (t: string) => /\d/.test(t) && /[a-z]/.test(t);
  const scored = facts
    .map((fact) => {
      const hay = `${fact.q} ${fact.a} ${fact.tags}`.toLowerCase();
      let score = 0;
      let modelHit = 0;
      for (const token of tokens) {
        if (!hay.includes(token)) continue;
        if (isModel(token)) {
          score += 12;
          modelHit += 1;
        } else if (token.length >= 4) score += 3;
        else score += 1;
      }
      return { fact, score, modelHit };
    })
    // 至少一个实义命中：纯短词拼出来的分数不算，避免把 "the" 之类的残渣捞进来
    .filter((row) => row.score >= 3)
    .sort((a, b) => (b.modelHit - a.modelHit) || (b.score - a.score));
  const seen = new Set<string>();
  const hits: KbHit[] = [];
  for (const { fact, score } of scored) {
    // 同一型号的问答往往连成一片，按答案去重，免得 5 条事实都在讲同一句
    const key = fact.a.slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ title: fact.q || "产品资料", snippet: fact.a.replace(/\s+/g, " ").slice(0, 280), score });
    if (hits.length >= limit) break;
  }
  return hits;
}

async function matchKnowledgeFor(user: SessionUser, query: string, limit = 5): Promise<KbHit[]> {
  const assets = matchKnowledge(query, 3);
  const trained = pickTrainedFacts(await trainedFacts(user), query, limit);
  return [...trained, ...assets].sort((a, b) => b.score - a.score).slice(0, limit);
}

/* ------------------------------------------------------------------ 判定 */

function currentHour(settings: AutoReplySettings, now = new Date()): number {
  try {
    const h = Number(
      new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: settings.timezone || "Asia/Shanghai" })
        .formatToParts(now)
        .find((p) => p.type === "hour")?.value
    );
    if (Number.isFinite(h)) return h;
  } catch {
    // 时区名写错就用本机时间，不要因为一个拼写把自动回复整个关掉
  }
  return now.getHours();
}

function inActiveHours(settings: AutoReplySettings, now = new Date()): boolean {
  const hour = currentHour(settings, now);
  if (settings.activeHoursStart === settings.activeHoursEnd) return true;
  if (settings.activeHoursStart < settings.activeHoursEnd) return hour >= settings.activeHoursStart && hour < settings.activeHoursEnd;
  // 跨午夜窗口，例如 22 → 6
  return hour >= settings.activeHoursStart || hour < settings.activeHoursEnd;
}

const PRICE_PATTERN = /(价格|报价|多少钱|单价|折扣|便宜|最低价|price|quote|quotation|discount|cost|how much|usd|\$\s?\d|€\s?\d)/i;

function findEscalation(text: string, settings: AutoReplySettings): string {
  const hay = text.toLowerCase();
  const keyword = settings.escalateKeywords.find((k) => k && hay.includes(k.toLowerCase()));
  if (keyword) return `命中转人工关键词「${keyword}」`;
  if (settings.escalatePrice && PRICE_PATTERN.test(text)) return "客户在问价格/折扣，按规则转人工";
  return "";
}

async function sentTodayCount(userId: string): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await readJsonSetting<AutoReplyEntry[]>(logKey(userId), []);
  return rows.filter((r) => r.status === "sent" && String(r.at || "").slice(0, 10) === today).length;
}

async function lastReplyAt(userId: string, customerId: string): Promise<number> {
  const rows = await readJsonSetting<AutoReplyEntry[]>(logKey(userId), []);
  const hit = rows.find((r) => r.customerId === customerId && r.status === "sent");
  return hit ? Date.parse(hit.at || "") || 0 : 0;
}

/* ------------------------------------------------------------------ 生成 */

interface DraftResponse {
  reply: string;
  language: string;
  confidence: number;
  needsHuman: boolean;
  reasonForHuman: string;
}

function buildPrompt(input: { customer: Customer; settings: AutoReplySettings; history: WhatsAppMessage[]; kb: KbHit[] }): string {
  const { customer, settings, history, kb } = input;
  const conv = history
    .slice(-6)
    .map((m) => `${m.direction === "outbound" ? "我方" : "客户"}: ${(m.contentTranslated || m.content || "").replace(/\s+/g, " ").slice(0, 220)}`)
    .join("\n");
  const kbLines = kb.map((k) => `- ${k.title}: ${k.snippet}`).join("\n") || "（无命中，只能基于已有对话回答）";
  return [
    "你是外贸公司的 WhatsApp 销售助理，替业务员先回客户一条消息。",
    `客户：${customer.company || "未知公司"}（${customer.country || "未知国家"}）`,
    "",
    "最近对话（旧→新）：",
    conv || "（无历史）",
    "",
    "知识库可引用的事实：",
    kbLines,
    "",
    "硬性规则：",
    "1. 用客户上一条消息的语言回复（英语/西语/俄语…原样跟随），不要中英混排；",
    `2. 不超过 ${settings.maxChars} 个字符，口语、可直接发送，不要标题、不要 Markdown、不要堆 emoji；`,
    "3. 知识库里命中的量程、精度、响应时间、认证、质保，直接给出具体数值，不要回「我没有确认的规格」；",
    "4. 知识库确实没覆盖的部分不许编数字或承诺；先问一个最关键的问题（物料/量程/安装位置），并说明可发对应型号规格书；",
    "5. 只要涉及价格/折扣/合同/投诉/索赔/退款，必须把 needsHuman 设为 true；",
    settings.signature ? `6. 结尾单独一行落款：${settings.signature}` : "6. 不要写额外落款。",
    "",
    '只输出 JSON，不要解释：{"reply":"客户语言正文","language":"en","confidence":0.85,"needsHuman":false,"reasonForHuman":""}'
  ].join("\n");
}

export class AutoReplyUnavailableError extends Error {
  readonly code = "AI_UNAVAILABLE";
  readonly detail: string;
  constructor(message: string, detail = "") {
    super(message);
    this.name = "AutoReplyUnavailableError";
    this.detail = detail;
  }
}

async function composeReply(
  userId: string,
  settings: AutoReplySettings,
  input: { customer: Customer; history: WhatsAppMessage[]; kb: KbHit[] }
): Promise<{ draft: DraftResponse; model: string }> {
  const candidates = modelCandidates(userId, settings.model);
  if (!candidates.length) {
    throw new AutoReplyUnavailableError("没有可用的 AI 模型，未发送任何回复", "到「AI 模型配置」启用一个带 apiKey 的模型");
  }
  const prompt = buildPrompt({ ...input, settings });
  const failures: string[] = [];
  let lastRaw = "";
  for (const config of candidates) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const answer = await callAiModelResilient(config, prompt, 8_000, 90_000, 700);
        lastRaw = answer.content;
        const raw = extractJsonObject(answer.content) as Record<string, unknown>;
        const reply = String(raw?.reply || "").trim();
        if (!reply) throw new Error("模型没写出正文");
        return {
          draft: {
            reply,
            language: String(raw?.language || "auto").slice(0, 16),
            confidence: Number(raw?.confidence ?? 0.7),
            needsHuman: Boolean(raw?.needsHuman),
            reasonForHuman: String(raw?.reasonForHuman || "").slice(0, 200)
          },
          model: answer.model || config.model
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        failures.push(`${config.name || config.model}${attempt === 2 ? "（重试后仍失败）" : ""}：${msg}`);
      }
    }
  }
  throw new AutoReplyUnavailableError(
    "所有模型都没写出可用回复，已停止（没有用模板顶替）",
    `${failures.join("\n")}${lastRaw ? `\n模型原文：${lastRaw.slice(0, 400)}` : ""}`
  );
}

/* ------------------------------------------------------------------ 发送 */

async function sendReply(user: SessionUser, customer: Customer, text: string): Promise<{ ok: boolean; waMessageId: string; detail: string }> {
  const binding = await loadBinding(user.id);
  if (binding.mode !== "web-scan" || !binding.clientId) return { ok: false, waMessageId: "", detail: "没有扫码绑定 WhatsApp Web" };
  const live = whatsappWebManager.getClientStatus(binding.clientId);
  if (live !== "connected") return { ok: false, waMessageId: "", detail: `WhatsApp 当前状态：${live || "未连接"}` };
  const target = customer.whatsapp || customer.phone || "";
  if (!target) return { ok: false, waMessageId: "", detail: "该客户没有 WhatsApp 号码" };
  try {
    whatsappWebManager.touchActivity(binding.clientId);
    const sent = await whatsappWebManager.sendMessage(binding.clientId, target, text);
    if (!sent.ok) return { ok: false, waMessageId: "", detail: "WhatsApp 发送失败" };
    const store = getStore();
    const now = new Date().toISOString();
    store.whatsappMessages.push({
      id: `wam_${Date.now()}_${randomBytes(3).toString("hex")}`,
      customerId: customer.id,
      direction: "outbound",
      content: text,
      contentTranslated: "",
      mediaUrl: "",
      status: "sent",
      waMessageId: sent.waMessageId || "",
      createdAt: now
    });
    const bindingRow = store.whatsappBindings.find((b) => b.customerId === customer.id);
    if (bindingRow) {
      bindingRow.unreadCount = 0;
      bindingRow.lastMessageAt = now;
    }
    await store.persist();
    return { ok: true, waMessageId: sent.waMessageId || "", detail: "已发送" };
  } catch (error) {
    return { ok: false, waMessageId: "", detail: error instanceof Error ? error.message : String(error) };
  }
}

/* ------------------------------------------------------------------ 主流程 */

export interface EvaluateOptions {
  /** 手动触发（界面点「现在处理一次」）：忽略总开关与活跃时段，但仍守价格/投诉闸与去重 */
  manual?: boolean;
  /** 只生成草稿不发送（界面「预览它会怎么回」） */
  draftOnly?: boolean;
}

export async function evaluateCustomer(user: SessionUser, customerId: string, options: EvaluateOptions = {}): Promise<AutoReplyEntry | null> {
  const store = getStore();
  const customer = store.customers.find((c) => c.id === customerId);
  if (!customer) return null;
  const settings = await loadAutoReplySettings(user.id);
  if (!settings.enabled && !options.manual) return null;

  const msgs = store.whatsappMessages
    .filter((m) => m.customerId === customer.id && String(m.content || "").trim())
    .sort((a, b) => Date.parse(a.createdAt || "") - Date.parse(b.createdAt || ""));
  const lastInbound = [...msgs].reverse().find((m) => m.direction === "inbound");
  if (!lastInbound) return null;
  const lastOutbound = [...msgs].reverse().find((m) => m.direction === "outbound");
  if (lastOutbound && Date.parse(lastOutbound.createdAt || "") > Date.parse(lastInbound.createdAt || "")) return null;

  // 同一条客户消息只处理一次：巡检 / 重连 / 刷新页面都不会重复回
  // 手动触发时必须能"再试一次"：业务员点的是这一条，重复处理是他的明确意图
  const logged = await readJsonSetting<AutoReplyEntry[]>(logKey(user.id), []);
  if (!options.manual && lastInbound.waMessageId && logged.some((row) => row.inboundMessageId === lastInbound.waMessageId)) return null;

  const inboundText = String(lastInbound.contentTranslated || lastInbound.content || "").trim();
  const now = Date.now();
  const base: AutoReplyEntry = {
    id: `ar_${now}_${randomBytes(3).toString("hex")}`,
    customerId: customer.id,
    customerName: customer.company || customer.contact || customer.whatsapp || customer.id,
    inboundMessageId: lastInbound.waMessageId || lastInbound.id,
    inboundText: inboundText.slice(0, 300),
    replyText: "",
    status: "skipped",
    reason: "",
    model: "",
    confidence: 0,
    latencyMs: 0,
    waMessageId: "",
    at: new Date().toISOString()
  };

  const reject = async (reason: string) => {
    await appendEntry(user.id, { ...base, status: "skipped", reason });
    return null;
  };

  if (!inboundText) return reject("客户只发了附件，没有文字，留给人工");
  if (!options.manual && !inActiveHours(settings)) return reject(`不在活跃时段（${settings.activeHoursStart}:00–${settings.activeHoursEnd}:00）`);
  if (!options.manual && (await sentTodayCount(user.id)) >= settings.dailyLimit) return reject(`已达今日自动回复上限 ${settings.dailyLimit} 条`);
  if (!options.manual && settings.minIntervalMinutes > 0) {
    const last = await lastReplyAt(user.id, customer.id);
    if (last && now - last < settings.minIntervalMinutes * 60_000) {
      return reject(`距上次自动回复不足 ${settings.minIntervalMinutes} 分钟`);
    }
  }

  const escalation = findEscalation(inboundText, settings);
  const intelligence = autoReplyIntelligence(user.id);
  if (!intelligence.ready && !escalation) {
    // 智能不可用：除非这条本来就要转人工，否则整次停下，不发、不编
    await appendEntry(user.id, { ...base, status: "stopped", reason: intelligence.detail });
    return null;
  }

  const kb = await matchKnowledgeFor(user, inboundText, 5);
  if (kb.length) {
    console.log(`[auto-reply] 知识库命中 ${kb.length} 条：${kb.map((k) => k.title.slice(0, 40)).join(" / ")}`);
  } else {
    console.log(`[auto-reply] 知识库未命中，客户原文：${inboundText.slice(0, 60)}`);
  }
  const startedAt = Date.now();
  let draft: DraftResponse | null = null;
  let model = "";
  if (!escalation) {
    try {
      const composed = await composeReply(user.id, settings, { customer, history: msgs.slice(-6), kb });
      draft = composed.draft;
      model = composed.model;
      cooldownUntil.delete(user.id);
    } catch (error) {
      if (error instanceof AutoReplyUnavailableError) {
        cooldownUntil.set(user.id, Date.now() + COOLDOWN_MS);
        await appendEntry(user.id, { ...base, status: "stopped", reason: error.message, latencyMs: Date.now() - startedAt });
        return null;
      }
      throw error;
    }
  }

  const latencyMs = Date.now() - startedAt;
  const needsHuman = Boolean(escalation) || Boolean(draft?.needsHuman) || (draft ? draft.confidence < 0.5 : true);
  const reason =
    escalation ||
    (draft?.needsHuman ? `模型判断需人工：${draft.reasonForHuman || "涉及价格/合同/投诉"}` : "") ||
    (draft && draft.confidence < 0.5 ? `模型置信度低（${draft.confidence.toFixed(2)}）` : "");

  if (!draft) {
    // 转人工：不生成稿、不发送，记录原因让业务员自己接
    await appendEntry(user.id, { ...base, status: "skipped", reason: reason || "转人工", latencyMs });
    return null;
  }

  if (needsHuman || settings.mode === "draft" || options.draftOnly) {
    return appendEntry(user.id, {
      ...base,
      replyText: draft.reply,
      status: "draft",
      reason: needsHuman ? reason : "模式为「先出草稿待批」",
      model,
      confidence: draft.confidence,
      latencyMs
    });
  }

  const sent = await sendReply(user, customer, draft.reply);
  return appendEntry(user.id, {
    ...base,
    replyText: draft.reply,
    status: sent.ok ? "sent" : "failed",
    reason: sent.ok ? "" : sent.detail,
    model,
    confidence: draft.confidence,
    latencyMs,
    waMessageId: sent.waMessageId
  });
}

/** 人工批准草稿：从日志里取出来发出去 */
export async function sendAutoReplyDraft(user: SessionUser, entryId: string): Promise<{ ok: boolean; detail: string; entry?: AutoReplyEntry }> {
  const rows = await readJsonSetting<AutoReplyEntry[]>(logKey(user.id), []);
  const row = rows.find((r) => r.id === entryId);
  if (!row) return { ok: false, detail: "这条草稿不存在或已过期" };
  if (row.status !== "draft") return { ok: false, detail: "这条不是待发草稿" };
  const customer = getStore().customers.find((c) => c.id === row.customerId);
  if (!customer) return { ok: false, detail: "客户已被删除" };
  const sent = await sendReply(user, customer, row.replyText);
  const updated = await patchEntry(user.id, entryId, {
    status: sent.ok ? "sent" : "failed",
    reason: sent.ok ? "" : sent.detail,
    waMessageId: sent.waMessageId,
    at: new Date().toISOString()
  });
  return { ok: sent.ok, detail: sent.detail, entry: updated || undefined };
}

export async function dismissAutoReplyDraft(user: SessionUser, entryId: string): Promise<boolean> {
  const updated = await patchEntry(user.id, entryId, { status: "skipped", reason: "业务员放弃这条草稿" });
  return Boolean(updated);
}

/* ------------------------------------------------------------------ 调度 */

const pendingTimers = new Map<string, NodeJS.Timeout>();

/** 收到客户消息后调用：等 delaySeconds 再决定要不要替业务员回 */
export function scheduleAutoReply(user: SessionUser, customerId: string) {
  void (async () => {
    const settings = await loadAutoReplySettings(user.id);
    if (!settings.enabled) return;
    const key = `${user.id}:${customerId}`;
    const existing = pendingTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      void evaluateCustomer(user, customerId).catch((error) => {
        console.warn("[auto-reply] 定时回复失败:", error instanceof Error ? error.message : error);
      });
    }, Math.max(0, settings.delaySeconds) * 1000);
    timer.unref?.();
    pendingTimers.set(key, timer);
  })();
}

let sweeper: NodeJS.Timeout | null = null;

/**
 * 兜底巡检：进程重启 / 扫码重连 / 定时器丢了时，靠它把漏掉的客户补上。
 * 只处理「最近 6 小时内、客户发了消息且我方没回」的会话，避免上线后把陈年旧账全回一遍。
 */
export async function sweepAutoReply(): Promise<number> {
  const store = getStore();
  let handled = 0;
  const users = (store.users || []).slice(0, 50);
  for (const rawUser of users) {
    const user = rawUser as unknown as SessionUser;
    const settings = await loadAutoReplySettings(user.id);
    if (!settings.enabled) continue;
    if (!autoReplyIntelligence(user.id).ready) continue;
    // 消息时间基准见 messageClock：不能用 Date.now() 直接减 createdAt
    const clock = messageClock(store.whatsappMessages);
    for (const customer of store.customers.filter((c) => canAccessCustomer(user, c))) {
      // 按「检查过几个会话」计数：转人工/时段外的会话也要算进来，否则这轮会被它们占满
      if (handled >= 5) return handled;
      const msgs = store.whatsappMessages
        .filter((m) => m.customerId === customer.id && String(m.content || "").trim())
        .sort((a, b) => Date.parse(a.createdAt || "") - Date.parse(b.createdAt || ""));
      const lastInbound = [...msgs].reverse().find((m) => m.direction === "inbound");
      if (!lastInbound) continue;
      const lastOutbound = [...msgs].reverse().find((m) => m.direction === "outbound");
      if (lastOutbound && Date.parse(lastOutbound.createdAt || "") > Date.parse(lastInbound.createdAt || "")) continue;
      const ageMs = clock.nowMs - Date.parse(lastInbound.createdAt || "");
      if (!Number.isFinite(ageMs) || ageMs < settings.delaySeconds * 1000) continue;
      if (ageMs > 6 * 60 * 60 * 1000) continue;
      await evaluateCustomer(user, customer.id);
      handled += 1;
    }
  }
  return handled;
}

export function startAutoReplyWorker(intervalMs = 60_000) {
  if (sweeper) return;
  sweeper = setInterval(() => {
    void sweepAutoReply().catch((error) => {
      console.warn("[auto-reply] 巡检失败:", error instanceof Error ? error.message : error);
    });
  }, intervalMs);
  sweeper.unref?.();
}
