/**
 * 用一句话生成 SOP 工作流 —— 真实模型驱动的版本。
 *
 * 为什么单独一个文件：
 * - 老的 generateSopFromPrompt 是纯正则拼固定步骤（16ms、0 次模型调用），
 *   老板写「欧洲先发、东南亚等两天、日本必须用日文」它一条都进不去 SOP；
 * - 这里让模型真的读指令、从"当前真实存在的 Bot 清单"里选岗位、拆步骤、写判定条件；
 * - 关键约定：**模型不可用就抛错，绝不静默降级成模板**。降级会让人以为 AI 读懂了，
 *   实际发出去的是固定剧本，比直接报错危险得多。
 *
 * 输出经过 zod 校验，且只允许引用清单里真实存在的 botId；
 * 模型编造岗位 = 校验失败 = 停机报错。
 */
import { z } from "zod";
import { getStore } from "../store.js";
import { callAiModelResilient, extractJsonObject } from "../ai-model-runtime.js";
import type { AiModelConfig } from "../types.js";
// 只取类型：engine.ts 会反过来引用本模块，运行时 import 会成环
import type { BotProfile, BotRuntimeType, SopStep, SopWorkflow } from "./engine.js";

/** 智能不可用：没有可用模型、模型全部调不通、或模型返回的东西不能当 SOP 用。 */
export class SopIntelligenceUnavailableError extends Error {
  readonly code = "AI_UNAVAILABLE";
  readonly detail: string;
  constructor(message: string, detail = "") {
    super(message);
    this.name = "SopIntelligenceUnavailableError";
    this.detail = detail;
  }
}

/** 模型返回的 SOP 骨架：只允许给结构，颜色/头像由后端按 botId 补齐，避免模型编造样式。 */
const SopPlanSchema = z.object({
  name: z.string().trim().min(2).max(40),
  description: z.string().trim().min(4).max(300),
  triggerType: z.enum(["whatsapp_inquiry", "email_inquiry", "schedule_daily", "new_lead", "manual"]),
  triggerLabel: z.string().trim().min(2).max(60),
  triggerCondition: z.string().trim().min(2).max(200),
  steps: z
    .array(
      z.object({
        botId: z.string().trim().min(2).max(80),
        deliverable: z.string().trim().min(2).max(200),
        parallelWithPrev: z.boolean().optional().default(false)
      })
    )
    .min(1)
    .max(10),
  redLines: z.array(z.string().trim().min(2).max(120)).min(1).max(6),
  enableRedBlue: z.boolean().optional().default(false),
  autonomyMode: z.enum(["conservative", "semi_auto", "night_auto"]).optional().default("conservative")
});

export type SopPlan = z.infer<typeof SopPlanSchema>;

export interface GenerateSopResult {
  workflow: SopWorkflow;
  /** 真正跑通的模型名，前端要显示出来，让人知道不是模板 */
  model: string;
  /** 模型对指令的理解摘要，直接回显给用户，便于确认它有没有读懂 */
  interpretation: string;
  elapsedMs: number;
}

function botCatalogForPrompt(bots: BotProfile[]): string {
  // 只给 id + 岗位名：职责描述会把 prompt 推到 1000+ 字，推理型模型明显变慢
  return bots.map((b) => `${b.id}=${b.name}`).join("；");
}

function buildPrompt(goal: string, bots: BotProfile[]): string {
  return [
    "把老板的一句话拆成可执行的 SOP。",
    `可用 Bot（botId 只能从这里选）：${botCatalogForPrompt(bots)}`,
    "",
    "要求：",
    "1. 老板提到的每个条件都要落到 steps 或 triggerCondition 里，不许丢；",
    "2. steps 按执行顺序排，能并行的 parallelWithPrev 设 true；",
    "3. triggerType 从 whatsapp_inquiry/email_inquiry/schedule_daily/new_lead/manual 选一个；",
    "4. redLines 只写老板说过的硬约束；",
    "5. 按专业分工派人：查资料/选型给技术岗，算价与话术给商务岗，发消息/跑工具给 CLI 岗，",
    "   复核给审核岗；至少用上 2 个不同岗位，不要把所有步骤都派给总控官（总控官只做拆解与调度）；",
    "6. botId 必须原样抄清单里的 id（形如 bot_xxx），不许写岗位名称、不许编新 id；",
    "",
    '只输出 JSON，不要解释：{"name":"中文名(≤20字)","description":"一句话","triggerType":"","triggerLabel":"","triggerCondition":"","steps":[{"botId":"","deliverable":"","parallelWithPrev":false}],"redLines":[""],"enableRedBlue":false,"autonomyMode":"conservative"}',
    "",
    `老板原话：${goal}`
  ].join("\n");
}

/** 优先用带邮箱写信/通用能力的模型，避免用只配了搜客的配置。 */
export function sopModelCandidates(preferredModel = ""): AiModelConfig[] {
  const usable = (getStore().aiModelConfigs || []).filter((c) => c.enabled && c.apiKey);
  const picked = preferredModel
    ? usable.find((c) => c.id === preferredModel || c.name === preferredModel || c.model === preferredModel)
    : undefined;
  const ordered = picked ? [picked, ...usable.filter((c) => c !== picked)] : [...usable];
  // 邮箱草稿/通用对话能力的排前面：它们通常是完整的大模型，能稳定吐 JSON
  return ordered.sort((a, b) => Number(b.useEmailDraft) - Number(a.useEmailDraft));
}

function normalizePlan(raw: unknown, bots: BotProfile[]): SopPlan {
  const parsed = SopPlanSchema.parse(raw);
  const byId = new Map(bots.map((b) => [b.id, b]));
  const unknown = parsed.steps.filter((s) => !byId.has(s.botId));
  if (unknown.length) {
    throw new SopIntelligenceUnavailableError(
      "模型生成的 SOP 引用了不存在的 Bot 岗位，已停止",
      `编造的 botId：${unknown.map((s) => s.botId).join(", ")}`
    );
  }
  return parsed;
}

function planToWorkflow(plan: SopPlan, bots: BotProfile[], goal: string): Omit<SopWorkflow, "id" | "createdAt" | "updatedAt"> {
  const byId = new Map(bots.map((b) => [b.id, b]));
  const steps: SopStep[] = plan.steps.map((s, idx) => {
    const bot = byId.get(s.botId)!;
    return {
      id: `st_ai_${idx + 1}_${Date.now().toString(36)}`,
      botId: bot.id,
      botName: bot.name,
      avatarText: bot.avatarText,
      avatarColor: bot.avatarColor,
      runtimeType: bot.runtimeType as BotRuntimeType,
      deliverable: s.deliverable,
      parallelWithPrev: Boolean(s.parallelWithPrev)
    };
  });
  const reviewer = bots.find((b) => b.id === "bot_reviewer") || bots.find((b) => b.tier === "tier1");
  return {
    name: plan.name,
    icon: plan.triggerType === "schedule_daily" ? "🔔" : plan.triggerType === "new_lead" ? "🕵️" : "⚡",
    iconBg: plan.triggerType === "schedule_daily" ? "#fffbeb" : "#eef2ff",
    description: plan.description || goal,
    enabled: false,
    triggerType: plan.triggerType,
    triggerLabel: plan.triggerLabel,
    triggerCondition: plan.triggerCondition,
    steps,
    reviewerBotId: reviewer?.id || "bot_reviewer",
    reviewerBotName: reviewer?.name || "风控与质检审核官",
    redLines: plan.redLines,
    enableRedBlue: plan.enableRedBlue,
    autonomyMode: plan.autonomyMode,
    runsCount: 0
  };
}

/**
 * 真·AI 生成 SOP。
 *
 * 任何一步失败都抛 SopIntelligenceUnavailableError，由路由返回 503，
 * 前端明确告诉老板「智能能力不可用，已停下」——不生成假 SOP。
 */
export async function generateSopWithAi(options: {
  goal: string;
  /** 当前可用 Bot 清单，由调用方从 engine 的工作台状态取出传入（避免本模块运行时依赖 engine） */
  bots: BotProfile[];
  preferredModel?: string;
  onProgress?: (message: string) => void;
}): Promise<GenerateSopResult> {
  const goal = String(options.goal || "").trim();
  if (goal.length < 2) {
    throw new SopIntelligenceUnavailableError("指令太短，无法分析", "至少输入一句完整描述");
  }

  const bots = (options.bots || []).filter((b) => b.enabled);
  if (!bots.length) {
    throw new SopIntelligenceUnavailableError("没有可用的 Bot 岗位，无法编排 SOP", "请先在 Bot 军团里启用至少一个 Bot");
  }

  const candidates = sopModelCandidates(options.preferredModel);
  if (!candidates.length) {
    throw new SopIntelligenceUnavailableError(
      "没有可用的 AI 模型，已停止生成",
      "到「AI 模型配置」启用一个带 apiKey 的模型后再来"
    );
  }

  const startedAt = Date.now();
  const failures: string[] = [];
  let model = "";
  let lastContent = "";
  let plan: SopPlan | null = null;

  // 不再做「20 秒探活」：实测这条通道写一份完整 SOP 要 60～140 秒，
  // 探活 20 秒必然超时，于是把一条正在干活的好通道判成死的，直接停机。
  // 现在直接发正式请求、给足 150 秒；结构不合法就同一个模型重试一次
  // （实测同一句话偶尔会返回空数组，重试就能出完整步骤），两次都不行才换下一个通道。
  for (const config of candidates) {
    for (let attempt = 1; attempt <= 2 && !plan; attempt += 1) {
      const label = config.name || config.model;
      try {
        options.onProgress?.(
          attempt === 1
            ? `${label} 正在读你的指令并编排 SOP…（这条通道偏慢，最多等 150 秒）`
            : `${label} 这次返回的结构不完整，让它重写一次…`
        );
        const answer = await callAiModelResilient(config, buildPrompt(goal, bots), 12_000, 150_000, 1200);
        model = answer.model;
        lastContent = answer.content;
        const raw = extractJsonObject(answer.content);
        plan = normalizePlan(raw, bots);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        failures.push(`${label}${attempt === 2 ? "（重试后仍失败）" : ""}：${msg}`);
        options.onProgress?.(`${label} 这次没给出可用 SOP，${attempt === 1 ? "重试一次" : "换下一个通道"}…`);
      }
    }
    if (plan) break;
  }

  if (!plan) {
    throw new SopIntelligenceUnavailableError(
      "所有 AI 模型都没给出可用的 SOP，已停止生成（不会用模板顶替）",
      `${failures.join("\n")}${lastContent ? `\n最后一次模型原文：${lastContent.slice(0, 600)}` : ""}`
    );
  }

  const interpretation = plan.steps
    .map((s, i) => `${i + 1}. ${bots.find((b) => b.id === s.botId)?.name || s.botId} — ${s.deliverable}`)
    .join("\n");

  return {
    workflow: {
      ...planToWorkflow(plan, bots, goal),
      id: "",
      createdAt: "",
      updatedAt: ""
    } as SopWorkflow,
    model,
    interpretation,
    elapsedMs: Date.now() - startedAt
  };
}
