/**
 * 任务意图分类 —— 用模型读懂老板那句话，替代原来的四行正则。
 *
 * 原来的写法：
 *   wantsKbOnly = /(知识库|说明书|参数)/.test(goal)
 *   isLeadOutreachGoal = /(线索|触达|开发信)/.test(goal)
 * 问题是「按国家分组、欧洲先发、东南亚等两天、回复询价自动生成 PI」这种复合指令
 * 会同时命中多个标志，最后一个 `!wantsPdfOrDoc` 把真正想要的触达否掉，
 * 于是办成「报价 3 台」。
 *
 * 这里让模型输出一个结构化的意图，并且**把老板的原话约束逐条摘出来**，
 * 后面生成内容时照着约束走，而不是照着关键词走。
 *
 * 模型不可用 → 抛错，由流水线把任务置为 failed 停机，不猜。
 */
import { z } from "zod";
import { callAiModelResilient, extractJsonObject } from "../ai-model-runtime.js";
import type { AiModelConfig } from "../types.js";

export class MissionIntelligenceUnavailableError extends Error {
  readonly code = "AI_UNAVAILABLE";
  readonly detail: string;
  constructor(message: string, detail = "") {
    super(message);
    this.name = "MissionIntelligenceUnavailableError";
    this.detail = detail;
  }
}

const IntentSchema = z.object({
  /** 主意图只能有一个：决定走哪条执行路径 */
  primaryIntent: z.enum(["kb_lookup", "report_or_compare", "doc_export", "lead_outreach", "quote_reply", "ui_action"]),
  /** 老板话里的硬约束（国家差异、时间阈值、语言、顺序），逐条摘，供后续执行遵守 */
  constraints: z.array(z.string().trim().min(1).max(160)).max(12).default([]),
  /** 一句话复述你理解的任务目标，用于回显给老板确认 */
  restatedGoal: z.string().trim().min(2).max(300),
  /** 有没有需要老板先确认的歧义点（空=没有） */
  ambiguity: z.string().trim().max(300).default(""),
  /** 涉及的国家/地区（用于筛选），没有就空数组 */
  countries: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  /** 涉及的产品型号，没有就空数组 */
  products: z.array(z.string().trim().min(1).max(40)).max(10).default([])
});

export type MissionIntent = z.infer<typeof IntentSchema>;

const INTENT_PROMPT = (goal: string, extra: string) =>
  [
    "你是外贸 CRM 的任务分析器。读懂老板这句话，输出结构化意图。",
    "",
    "【老板原话】",
    goal,
    extra ? `\n【补充上下文】\n${extra}\n` : "",
    "【primaryIntent 只能选一个】",
    "- kb_lookup：只是问产品参数/原理/说明书，不要报价、不要发消息",
    "- report_or_compare：要盘点、统计、对比、分析客户/商机/订单，不要发消息",
    "- doc_export：要生成或导出单据（PI、报价单、装箱单、PDF）",
    "- lead_outreach：要筛线索、发开发信、批量触达、跟进未回复客户",
    "- quote_reply：针对某个客户的询价算价并回复",
    "- ui_action：只是让我打开/跳到某个界面或点按钮",
    "",
    "【必须做的事】",
    "1. constraints 逐条摘出老板说的硬条件：国家差异（欧洲先发/东南亚等两天）、",
    "   时间阈值（3天/7天/14天）、语言要求（必须用日文）、先后顺序、排除条件（已报过价的排除）。",
    "   每条都要短、可执行，不要写「理解客户需求」这种废话。",
    "2. restatedGoal 用一句话说清你要办的事，格式：「筛选出 X → 按 Y 分级 → 用 Z 动作处理」。",
    "3. 如果老板的话里有互相矛盾或缺失关键信息（例如没说发什么内容），写进 ambiguity。",
    "4. 复合指令取**主要产出物**：以「触达/开发信/跟进」为主产出就是 lead_outreach，",
    "   以「导出单据」为主产出才是 doc_export。",
    "",
    "【输出】只输出 JSON，不要解释：",
    '{"primaryIntent":"lead_outreach","constraints":["欧洲客户先发","东南亚客户隔 2 天再发","日本客户必须用日文","排除已报过价的客户"],'
      + '"restatedGoal":"筛选未下单欧洲客户 → 按最后沟通时间分级 → 分级推送不同话术","ambiguity":"","countries":["欧洲","东南亚","日本"],"products":["IM2000B"]}'
  ].join("\n");

export async function classifyMissionIntent(options: {
  goal: string;
  context?: string;
  candidates: AiModelConfig[];
  onProgress?: (message: string) => void;
}): Promise<{ intent: MissionIntent; model: string; elapsedMs: number }> {
  const goal = String(options.goal || "").trim();
  if (!goal) throw new MissionIntelligenceUnavailableError("任务目标为空，无法分析", "");

  const candidates = options.candidates || [];
  if (!candidates.length) {
    throw new MissionIntelligenceUnavailableError(
      "没有可用的 AI 模型，已停止执行（不会用模板假装跑完）",
      "到「AI 模型配置」启用一个带 apiKey 的模型"
    );
  }

  const startedAt = Date.now();
  const failures: string[] = [];
  let content = "";
  let model = "";

  // 单发一次，超时 100 秒：意图输出很短，快通道十几秒就回；
  // 但当前这条兼容通道（gpt-5.6-sol）实测经常 40～90 秒才吐字，
  // 45 秒会把"只是慢"误判成"死了"，于是任务还没开始就停。
  // 一个候选失败就换下一个，全失败才抛停机错。
  for (const config of candidates) {
    try {
      options.onProgress?.(`${config.name || config.model} 正在分析任务意图…`);
      const answer = await callAiModelResilient(config, INTENT_PROMPT(goal, options.context || ""), 8_000, 100_000, 700);
      content = answer.content;
      model = answer.model;
    } catch (error) {
      failures.push(`${config.name || config.model}：${error instanceof Error ? error.message : String(error)}`);
      options.onProgress?.(`${config.name || config.model} 不可用，尝试下一个…`);
    }
    if (content) break;
  }

  if (!content) {
    throw new MissionIntelligenceUnavailableError("所有 AI 模型都调不通，已停止执行", failures.join("\n"));
  }

  let raw: unknown;
  try {
    raw = extractJsonObject(content);
  } catch {
    throw new MissionIntelligenceUnavailableError("模型返回的不是合法 JSON，已停止执行", content.slice(0, 300));
  }

  try {
    return { intent: IntentSchema.parse(raw), model, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    throw new MissionIntelligenceUnavailableError(
      "模型返回的意图结构不合法，已停止执行",
      error instanceof Error ? error.message : String(error)
    );
  }
}
