/**
 * 自动回复 Bot 界面。
 *
 * 只做三件事：把规则讲清楚、把「等回复的客户」摊开、把每条回复为什么发/为什么没发写明白。
 * 所有判断都在后端（auto-reply-service.ts），这里不重复算一遍，避免界面和后端各说各话。
 */
import { escapeHtml, qs, qsa } from "./shared.js";
import { api, toast } from "./ui.js";

interface Settings {
  enabled: boolean;
  mode: "draft" | "auto";
  delaySeconds: number;
  activeHoursStart: number;
  activeHoursEnd: number;
  timezone: string;
  dailyLimit: number;
  minIntervalMinutes: number;
  escalateKeywords: string[];
  escalatePrice: boolean;
  maxChars: number;
  signature: string;
  model: string;
}

interface Entry {
  id: string;
  customerId: string;
  customerName: string;
  inboundText: string;
  replyText: string;
  status: "sent" | "draft" | "skipped" | "stopped" | "failed";
  reason: string;
  model: string;
  confidence: number;
  latencyMs: number;
  at: string;
}

interface Pending {
  customerId: string;
  customerName: string;
  country: string;
  inboundText: string;
  inboundAt: string;
  waitSeconds: number;
  ageSeconds?: number;
}

interface State {
  settings: Settings;
  intelligence: { ready: boolean; detail: string; coolingDownMs: number };
  channel: { ready: boolean; detail: string };
  stats: { todaySent: number; todayDraft: number; todaySkipped: number; todayStopped: number; pendingCustomers: number };
  entries: Entry[];
  pending: Pending[];
}

let state: State | null = null;
let busy = false;
let inited = false;

const STATUS_TEXT: Record<Entry["status"], string> = {
  sent: "已自动发出",
  draft: "待人工确认",
  skipped: "转人工 / 未回",
  stopped: "智能不可用·已停",
  failed: "发送失败"
};

// 时间一律用服务端算好的 ageSeconds：消息时间由数据库写入，
// 与本机浏览器时区存在 8 小时偏差，前端用 Date.now() 减 inboundAt 会显示成「8 小时前」。
function secondsAgo(seconds: number | undefined, iso: string): string {
  if (typeof seconds === "number" && Number.isFinite(seconds)) return humanize(seconds);
  const ms = Date.now() - Date.parse(iso || "");
  if (!Number.isFinite(ms) || ms < 0) return "";
  return humanize(ms / 1000);
}

function humanize(rawSeconds: number): string {
  const min = Math.round(rawSeconds / 60);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

function clock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fillHourSelects(settings: Settings) {
  for (const id of ["#arStart", "#arEnd"]) {
    const select = qs<HTMLSelectElement>(id);
    if (!select) continue;
    const current = id === "#arStart" ? settings.activeHoursStart : settings.activeHoursEnd;
    select.innerHTML = Array.from({ length: 24 }, (_, hour) => `<option value="${hour}"${hour === current ? " selected" : ""}>${String(hour).padStart(2, "0")}:00</option>`).join("");
  }
}

function renderHeader(settings: Settings) {
  const toggle = qs<HTMLInputElement>("#arEnabled");
  if (toggle) toggle.checked = settings.enabled;
  const text = qs<HTMLElement>("#arEnabledText");
  if (text) text.textContent = settings.enabled ? "已开启" : "未开启";
  qsa<HTMLElement>("[data-ar-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.arMode === settings.mode);
  });
}

function renderChips(data: State) {
  const intel = qs<HTMLElement>("#arChipIntel");
  if (intel) {
    intel.className = `ar-chip ${data.intelligence.ready ? "is-ok" : "is-bad"}`;
    const span = intel.querySelector("span");
    if (span) span.textContent = `模型：${data.intelligence.detail}`;
  }
  const channel = qs<HTMLElement>("#arChipChannel");
  if (channel) {
    channel.className = `ar-chip ${data.channel.ready ? "is-ok" : "is-warn"}`;
    const span = channel.querySelector("span");
    if (span) span.textContent = `通道：${data.channel.detail}`;
  }
  const stats = qs<HTMLElement>("#arChipStats");
  if (stats) {
    const s = data.stats;
    stats.className = "ar-chip";
    const span = stats.querySelector("span");
    if (span) span.textContent = `今日：已回 ${s.todaySent} · 待批 ${s.todayDraft} · 转人工 ${s.todaySkipped} · 停机 ${s.todayStopped}`;
  }
}

function renderSettings(settings: Settings) {
  const set = (id: string, value: string) => {
    const el = qs<HTMLInputElement | HTMLTextAreaElement>(id);
    if (el) el.value = value;
  };
  set("#arDelay", String(settings.delaySeconds));
  set("#arInterval", String(settings.minIntervalMinutes));
  set("#arLimit", String(settings.dailyLimit));
  set("#arMaxChars", String(settings.maxChars));
  set("#arSignature", settings.signature);
  set("#arKeywords", settings.escalateKeywords.join(", "));
  set("#arModel", settings.model);
  const price = qs<HTMLInputElement>("#arEscalatePrice");
  if (price) price.checked = settings.escalatePrice;
  fillHourSelects(settings);
}

function renderPending(pending: Pending[]) {
  const list = qs<HTMLElement>("#arPendingList");
  const count = qs<HTMLElement>("#arPendingCount");
  if (count) count.textContent = String(pending.length);
  if (!list) return;
  if (!pending.length) {
    list.innerHTML = '<li class="ar-empty">没有等回复的客户。客户来消息后会自动出现在这里。</li>';
    return;
  }
  list.innerHTML = pending
    .map((item) => {
      const wait = item.waitSeconds > 0 ? `再等 ${item.waitSeconds} 秒进入自动回复` : "已到回复窗口";
      return `<li class="ar-item" data-customer="${escapeHtml(item.customerId)}">
        <div class="ar-item-head"><b>${escapeHtml(item.customerName)}</b><span class="ar-tag">${escapeHtml(item.country || "—")}</span><time>${escapeHtml(secondsAgo(item.ageSeconds, item.inboundAt))}</time></div>
        <p class="ar-quote"><b>客户：</b>${escapeHtml(item.inboundText || "（附件）")}</p>
        <p class="ar-quote">${escapeHtml(wait)}</p>
        <div class="ar-item-actions">
          <button type="button" class="ar-ghost" data-ar-try="${escapeHtml(item.customerId)}">试生成一条（不发送）</button>
        </div>
      </li>`;
    })
    .join("");
}

function renderEntries(entries: Entry[]) {
  const list = qs<HTMLElement>("#arLogList");
  if (!list) return;
  if (!entries.length) {
    list.innerHTML = '<li class="ar-empty">还没有记录。开启后，每条自动回复（或为什么没回）都会记在这里。</li>';
    return;
  }
  list.innerHTML = entries
    .map((entry) => {
      const bad = entry.status === "stopped" || entry.status === "failed";
      const reason = entry.reason
        ? `<p class="ar-note${bad ? " is-bad" : ""}">${escapeHtml(entry.reason)}</p>`
        : "";
      const actions =
        entry.status === "draft"
          ? `<div class="ar-item-actions">
               <button type="button" class="ar-primary" data-ar-send="${escapeHtml(entry.id)}">发送这条</button>
               <button type="button" class="ar-ghost" data-ar-dismiss="${escapeHtml(entry.id)}">放弃</button>
             </div>`
          : "";
      return `<li class="ar-item" data-entry="${escapeHtml(entry.id)}">
        <div class="ar-item-head">
          <b>${escapeHtml(entry.customerName)}</b>
          <span class="ar-tag ${entry.status}">${STATUS_TEXT[entry.status]}</span>
          ${entry.model ? `<span class="ar-tag">${escapeHtml(entry.model)}</span>` : ""}
          <time>${escapeHtml(clock(entry.at))}</time>
        </div>
        <p class="ar-quote"><b>客户：</b>${escapeHtml(entry.inboundText || "（附件）")}</p>
        ${entry.replyText ? `<p class="ar-reply">${escapeHtml(entry.replyText)}</p>` : ""}
        ${reason}
        ${actions}
      </li>`;
    })
    .join("");
}

function render() {
  if (!state) return;
  renderHeader(state.settings);
  renderChips(state);
  renderSettings(state.settings);
  renderPending(state.pending);
  renderEntries(state.entries);
}

async function load(showToast = false) {
  const data = await api<State & { ok: boolean }>("/api/auto-reply/state");
  state = data;
  render();
  if (showToast) toast("已刷新", "success");
}

async function withBusy<T>(fn: () => Promise<T>, message = "处理中…") {
  if (busy) return;
  busy = true;
  const button = qs<HTMLButtonElement>("#arRunBtn");
  const original = button?.textContent || "";
  if (button) {
    button.disabled = true;
    button.textContent = message;
  }
  try {
    return await fn();
  } finally {
    busy = false;
    if (button) {
      button.disabled = false;
      button.textContent = original || "现在检查一遍";
    }
  }
}

async function saveSettings() {
  const keywords = (qs<HTMLTextAreaElement>("#arKeywords")?.value || "")
    .split(/[,，\n]/)
    .map((k) => k.trim())
    .filter(Boolean);
  const payload = {
    delaySeconds: Number(qs<HTMLInputElement>("#arDelay")?.value || 120),
    minIntervalMinutes: Number(qs<HTMLInputElement>("#arInterval")?.value || 30),
    dailyLimit: Number(qs<HTMLInputElement>("#arLimit")?.value || 40),
    maxChars: Number(qs<HTMLInputElement>("#arMaxChars")?.value || 480),
    activeHoursStart: Number(qs<HTMLSelectElement>("#arStart")?.value || 8),
    activeHoursEnd: Number(qs<HTMLSelectElement>("#arEnd")?.value || 22),
    signature: qs<HTMLInputElement>("#arSignature")?.value.trim() || "",
    escalateKeywords: keywords,
    escalatePrice: Boolean(qs<HTMLInputElement>("#arEscalatePrice")?.checked),
    model: qs<HTMLInputElement>("#arModel")?.value.trim() || ""
  };
  await api("/api/auto-reply/settings", { method: "PUT", body: JSON.stringify(payload) });
  const hint = qs<HTMLElement>("#arSaveHint");
  if (hint) hint.textContent = "规则已保存";
  toast("规则已保存", "success");
  await load();
}

async function toggleEnabled(enabled: boolean) {
  await api("/api/auto-reply/settings", { method: "PUT", body: JSON.stringify({ enabled }) });
  const text = qs<HTMLElement>("#arEnabledText");
  if (text) text.textContent = enabled ? "已开启" : "未开启";
  await load();
  toast(enabled ? "自动回复已开启" : "自动回复已关闭", enabled ? "success" : "info");
}

async function setMode(mode: "draft" | "auto") {
  await api("/api/auto-reply/settings", { method: "PUT", body: JSON.stringify({ mode }) });
  await load();
  toast(mode === "auto" ? "已切换：通过守卫后直接发送" : "已切换：先出草稿待批", "info");
}

export function initAutoReply() {
  if (inited) {
    void load();
    return;
  }
  inited = true;

  qs<HTMLInputElement>("#arEnabled")?.addEventListener("change", (event) => {
    const target = event.currentTarget as HTMLInputElement;
    void withBusy(() => toggleEnabled(target.checked));
  });

  qsa<HTMLElement>("[data-ar-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.arMode === "auto" ? "auto" : "draft";
      void withBusy(() => setMode(mode));
    });
  });

  qs<HTMLButtonElement>("#arSaveBtn")?.addEventListener("click", () => {
    void withBusy(() => saveSettings(), "保存中…");
  });

  qs<HTMLButtonElement>("#arRefreshBtn")?.addEventListener("click", () => {
    void withBusy(() => load(true), "刷新中…");
  });

  qs<HTMLButtonElement>("#arRunBtn")?.addEventListener("click", () => {
    void withBusy(async () => {
      const result = await api<{ handled: string[] }>("/api/auto-reply/run", { method: "POST" });
      await load();
      if (!result.handled.length) toast("没有需要处理的会话（或模型不可用，见记录）", "info");
      else toast(`处理了 ${result.handled.length} 个客户：${result.handled.join("；")}`, "success");
    }, "检查中…");
  });

  // 事件委托：列表是动态渲染的，逐个绑会漏掉后刷出来的行
  qs<HTMLElement>("#arPendingList")?.addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLElement>("[data-ar-try]");
    if (!btn) return;
    const customerId = btn.dataset.arTry || "";
    void withBusy(async () => {
      const result = await api<{ entry: Entry | null; message?: string }>(`/api/auto-reply/customers/${encodeURIComponent(customerId)}/try`, {
        method: "POST",
        body: JSON.stringify({ send: false })
      });
      await load();
      if (!result.entry) toast(result.message || "这次没有生成草稿（原因见记录）", "info");
      else toast("已生成草稿，往下看「回复记录」", "success");
    }, "生成中…");
  });

  qs<HTMLElement>("#arLogList")?.addEventListener("click", (event) => {
    const send = (event.target as HTMLElement).closest<HTMLElement>("[data-ar-send]");
    const dismiss = (event.target as HTMLElement).closest<HTMLElement>("[data-ar-dismiss]");
    if (send) {
      const id = send.dataset.arSend || "";
      void withBusy(async () => {
        try {
          const result = await api<{ ok: boolean; detail: string }>(`/api/auto-reply/entries/${encodeURIComponent(id)}/send`, { method: "POST" });
          toast(result.ok ? "已发送" : `没发出去：${result.detail}`, result.ok ? "success" : "error");
        } catch (error) {
          toast(error instanceof Error ? error.message : "发送失败", "error");
        }
        await load();
      }, "发送中…");
      return;
    }
    if (dismiss) {
      const id = dismiss.dataset.arDismiss || "";
      void withBusy(async () => {
        await api(`/api/auto-reply/entries/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
        await load();
        toast("已放弃这条草稿", "info");
      });
    }
  });

  void load().catch((error) => {
    toast(error instanceof Error ? error.message : "自动回复状态加载失败", "error");
  });
}
