# GoodJob CRM 自动获客：LinkedIn / 采购联系人 / Apify 开发方案

版本：`1.0`  
编制日期：`2026-09-09`  
适用范围：个人版自动获客、现有 Provider 目录、Prospect Worker、联系人证据链

## 1. 目标与非目标

### 1.1 目标

1. 在现有自动获客架构中增加 Apify Provider，读取 LinkedIn 公开个人资料、当前职位、公司和公开可验证的补充邮箱结果。
2. 识别采购、寻源、供应链、买家等职位，并给出可解释的采购相关性评分。
3. 把 LinkedIn URL、Actor、run、dataset、观察时间、邮箱来源和验证状态保存为 CRM 证据。
4. 复用现有 Provider 连接加密、请求账本、缓存、Prospect Worker、候选清洗和人工审核流程。
5. Provider 失败时只影响该来源，不阻断官网、Hunter、Apollo、PDL 等其它来源。

### 1.2 非目标与硬边界

- 不上传或保存 LinkedIn Cookie、密码、登录态或验证码信息。
- 不绕过登录限制、验证码、访问控制或风控。
- 不承诺每个 LinkedIn 人员都有邮箱，也不把“邮箱搜索”描述成 LinkedIn 页面公开字段。
- 不把未经验证的邮箱自动用于群发；`discovered`、`syntax_valid` 和 `source_confirmed` 只能进入人工审核。
- 不在本阶段实现任意 LinkedIn 站内关键词检索。当前锁定的 `harvestapi/linkedin-profile-scraper` 官方输入是公开个人 URL/公开标识符；关键词到 profile URL 的发现由现有授权搜索来源或用户提供 URL 完成。

## 2. 现有架构核对

当前仓库已经具备以下可复用能力：

- `backend/src/provider-contract.ts`：统一 `search`、`health`、`enrich` 契约、字段白名单、Schema 变化错误和错误分类。
- `backend/src/provider-runtime.ts`：Provider 连接解密、网络白名单、请求日志、缓存和统一归一化。
- `backend/src/lead-providers.ts`：Apollo、PDL、Hunter 等现有来源。
- `backend/src/prospect-worker.ts` 与 `backend/src/prospect-execution-kernel.ts`：搜客运行的队列执行、租约、重试、暂停、取消和恢复。
- `backend/src/prospect-candidate-pipeline.ts`：原始结果、来源证据、候选去重和人工状态保护。
- `backend/src/prospect-contact-enrichment.ts`：多来源联系人合并、推荐和验证等级。
- `provider_connections.configuration_encrypted`：已有 AES-GCM Provider 配置密文，不新增明文密钥存储。

运行链路：

```text
/api/lead-finder/launch
  -> prospect run / run shard / queue
  -> ProspectWorker
  -> ProviderRuntime
  -> Apify Actor run
  -> dataset items
  -> Provider normalizer
  -> raw evidence / candidate pipeline
  -> contact merge / human review
```

## 3. 调研结论

采用的 Actor：`harvestapi/linkedin-profile-scraper`。

官方资料：

- [Apify API](https://docs.apify.com/api/v2)
- [Actor Runs API](https://docs.apify.com/api/v2/actors-actor-runs)
- [Actor 页面与输入 Schema](https://apify.com/harvestapi/linkedin-profile-scraper)
- [Apify 价格](https://apify.com/pricing)

已核对事实：

1. Actor 支持 `queries`、`urls`、`publicIdentifiers`、`profileIds`。
2. `profileScraperMode` 可选择仅资料或资料加独立邮箱搜索。
3. 邮箱搜索不是从 LinkedIn 页面直接读取，Actor 页面明确说明不保证每个 profile 都有邮箱。
4. Actor 是社区开发者维护，字段、价格和版本可能变更，必须锁定 Actor ID、build/tag 和输出契约，并用契约测试阻断未知字段变化。
5. Apify 运行 API 支持启动、查询 run、读取 dataset、`maxItems`、`maxTotalChargeUsd` 和 `build` 参数。

成本控制：

- 资料模式的官方页面约为每 1,000 个详细资料 `$4`。
- 资料加邮箱搜索页面约为每 1,000 个 `$10`。
- 实际费用以 Apify 账户和 Actor 当前计费为准；每次运行必须带预算上限，不能以页面展示价格作为精确账单。

## 4. 两轮方案辩论

### 第一轮：同步 Provider 还是异步任务

**方案 A：在 HTTP 搜索接口里直接等待 Actor。**

优点：实现简单，前端一次请求即可得到结果。

反方意见：

- Actor 运行可能从数秒到数分钟，容易触发浏览器、Nginx 或 Node 请求超时。
- 请求中断时，Actor 可能已经产生费用，CRM 却不知道结果，形成重复运行和账务不确定。
- 无法稳定支持暂停、取消、重试、租约恢复和进度展示。

**方案 B：交给现有 Prospect Worker 异步执行。**

优点：已有 run、shard、ledger、租约、重试和候选流水线；HTTP 请求只负责创建任务，费用与结果可以在后台完成。

反方意见：

- Provider 适配器需要在 Worker 的一次 dispatch 内完成 Actor 状态查询和 dataset 读取。
- 如果单次等待超过 Worker deadline，需要明确超时和 `outcome_unknown` 处理，避免盲目重跑。

**结论：采用方案 B。**

生产默认走现有异步队列。Provider 内部使用短轮询或 Apify `waitForFinish`，超过 Worker deadline 转换为可重试错误；已经拿到 `runId` 但状态不确定时，保留 run 元数据并要求通过幂等键查询/恢复，不直接再次扣费。后续可增加 Apify Webhook，但不作为本阶段依赖。

### 第二轮：Apify 直接找邮箱还是多来源证据链

**方案 A：开启 Actor 邮箱搜索，把返回邮箱直接当成采购邮箱。**

优点：链路短，用户容易理解。

反方意见：

- Actor 邮箱搜索是独立补全，不是 LinkedIn 公开页面字段。
- 采购职位可能已经变更，邮箱也可能是个人邮箱、猜测邮箱或公司域名邮箱。
- 单一 Actor 的返回规则和验证方式不可替代官网、Hunter、Apollo、PDL 的交叉证据。
- 未经状态分级就自动外发会导致错误触达、退信和合规风险。

**方案 B：LinkedIn 负责人员/职位发现，邮箱走证据链。**

优点：保留来源可追溯性；官网公开邮箱、Hunter、Apollo、PDL 和 Apify Email 可以并行补充，再由 CRM 合并、评分和人工批准。

反方意见：

- 结果需要更多字段和界面解释。
- 多来源可能产生同一人的多条记录，必须按邮箱、LinkedIn URL、姓名/职位和公司域名去重。

**结论：采用方案 B。**

Apify Email 仅作为补充来源；所有联系人保存 `sourceId`、`sourceUrl`、`observedAt`、`confidence`、`verificationStatus` 和 `corroboratedSources`。只有 `verified` 且未命中退订/黑名单的联系人，才有资格进入可触达评估；最终群发仍需现有触达审批。

## 5. 高级开发工程师审核

审核方式：按安全、可靠性、数据质量、成本和现有架构兼容性进行发布前静态审查。

| 审核项 | 门槛 | 结论 |
|---|---|---|
| 保存 LinkedIn Cookie 或密码 | 必须否 | 通过：代码不接受此类字段 |
| Actor ID 和 build/tag 可锁定 | 必须是 | 通过：常量锁定，契约测试覆盖 |
| Apify Token 加密保存 | 必须是 | 通过：复用 Provider AES-GCM |
| Actor 异步运行 | 必须是 | 通过：复用 Prospect Worker |
| 单次和累计费用上限 | 必须是 | 通过：`maxItems`、`maxTotalChargeUsd` 与本地预算校验 |
| 保存 runId/datasetId | 必须是 | 通过：写入来源运行元数据和证据 |
| 幂等与重复运行保护 | 必须是 | 通过：复用 run/provider ledger 指纹；未知状态禁止盲重跑 |
| Actor Schema 变化可发现 | 必须是 | 通过：显式运行时字段检查，变化转 `PROVIDER_SCHEMA_CHANGED` |
| 邮箱分级 | 必须是 | 通过：未经验证不升级为可触达 |
| 未验证邮箱禁止自动发送 | 必须是 | 通过：现有 contactability gate 保持生效 |
| 单个 Provider 失败不阻断其它来源 | 必须是 | 通过：现有 dispatcher/source stats 隔离错误 |
| 支持人工审核 | 必须是 | 通过：进入 extracted contacts 与候选审核 |
| 来源与观察时间保留 | 必须是 | 通过：evidence + raw payload hash |
| 退订和黑名单 | 必须是 | 通过：复用现有 suppression/contactability 流程 |

**审核结论：通过，允许进入分阶段开发。**

发布前置条件：不得将 Actor 调用暴露为同步页面请求；不得将 Token 写入日志、错误消息、缓存明文或返回 JSON；真实 Apify 联调必须使用测试账号、小预算和明确的人工审核数据集。

## 6. 数据与接口设计

### 6.1 Provider 配置

复用 `provider_connections`，加密配置只允许：

```json
{
  "apiKey": "encrypted",
  "baseUrl": "https://api.apify.com",
  "actorId": "harvestapi~linkedin-profile-scraper",
  "actorBuild": "<approved-build-tag>",
  "emailMode": "disabled|enabled",
  "maxItems": 30,
  "maxTotalChargeUsd": 1
}
```

默认关闭邮箱搜索；启用邮箱搜索必须有单次预算。Token 只通过 `Authorization: Bearer` 发送，不拼到 URL 查询参数。

### 6.2 标准化字段

在现有 `RawLead` / `ProviderRecord` / `ExtractedWebsiteContact` 体系上增加可选字段：

```text
linkedinUrl
companyLinkedinUrl
contactTitle
department
procurementRelevance
emailSource
emailVerificationStatus
externalActorId
externalActorBuild
externalRunId
externalDatasetId
observedAt
```

允许的邮箱状态：

```text
discovered -> syntax_valid -> domain_valid -> verified
                                  └-> invalid / bounced / opted_out
```

Apify 返回的邮箱最多进入 `source_confirmed` 或 `syntax_valid`，除非有独立的验证证据；不得仅因为 Actor 返回了邮箱就标记为 `verified`。

### 6.3 采购职位识别

英语关键词：`procurement`、`purchasing`、`sourcing`、`strategic sourcing`、`buyer`、`supply chain`、`category manager`、`vendor manager`、`import manager`。  
中文关键词：`采购`、`采购经理`、`供应链`、`寻源`。  
欧洲语言词表：`Einkauf`、`Beschaffung`、`Achats`、`Approvisionnement`、`Compras`、`Abastecimiento`、`Suprimentos`。

评分：标题精确命中 70 分，部门命中 15 分，公司/经历语义命中 10 分，当前职位 5 分；结果裁剪到 0-100。评分只是排序信号，不是事实或发送授权。

## 7. 分阶段开发顺序

### 阶段 1：Apify Client

文件：`backend/src/apify-client.ts`、测试文件。

- Actor run 创建、状态查询、dataset 读取。
- API 401、403、429、5xx、超时和非法 JSON 映射为统一 Provider 错误。
- Authorization 只放 Header；日志和错误消息脱敏。
- 固定 Actor ID/build，固定预算和响应大小。

### 阶段 2：Normalizer 与采购评分

文件：`backend/src/apify-normalizer.ts`、测试文件。

- 标准化姓名、当前职位、公司、国家、LinkedIn URL 和邮箱。
- URL 规范化、邮箱格式判断、当前职位判断。
- 多语言采购职位评分。
- 缺字段、错误类型和 Actor 输出契约变化通过显式运行时检查识别，并有对应测试。

### 阶段 3：Provider 注册与运行时接入

文件：`backend/src/apify-provider.ts`、`lead-providers.ts`、`provider-contract.ts`、`provider-catalog.ts`、凭据安全和运行时。

- 本阶段不注册企业关键词 `search` 适配器，避免把只能接收 profile URL 的 Actor 误当成 LinkedIn 站内搜索；Apify 在数据源中心标记为“联系人补全来源”。
- `enrich` 用于候选联系人补全，输入来自候选证据中的公开 LinkedIn profile URL。
- 复用 Provider Runtime、请求日志、缓存和原始证据。
- 仅公开资料，不允许 Cookie/密码输入；没有 profile URL 时明确跳过，不发起无意义的 Actor run。

### 阶段 4：候选和联系人证据链

- Apify 结果写入 `sourceEvidence` 和 `extractedContacts`。
- 与官网、Hunter、Apollo、PDL 合并去重。
- 采购相关性、邮箱来源、观察时间在联系人详情中展示。
- 未验证、已退订、退信邮箱继续被 contactability gate 阻断。

### 阶段 5：配置和结果界面

- 数据源中心显示 Apify 配置状态、Actor build、邮箱搜索开关和预算。
- 获客结果显示 LinkedIn 原始链接、采购相关性、邮箱来源和验证状态。
- 长任务显示“后台运行/结果待核验”，不要求用户停留在当前页面。

### 阶段 6：集成验收

- mock transport 覆盖 API 正常、失败、超时、限流和 Schema 变化。
- 现有 Provider 失败时其它来源仍能入池。
- 真实联调仅在用户配置 Apify Token 后执行，不在单元测试中使用真实账号。

## 8. 本次实现状态

截至 `2026-09-09`，阶段 1 至阶段 5 已完成并通过本地自测：

- `backend/src/apify-client.ts`：已实现健康检查、Actor run、状态轮询、dataset 读取、预算参数、错误映射和 Token 脱敏边界。
- `backend/src/apify-normalizer.ts`：已实现 LinkedIn URL、姓名、公司、职位、采购相关性、邮箱来源/状态和 Actor 元数据归一化。
- `backend/src/apify-provider.ts`：已注册 `apify_linkedin`，固定 Actor ID/build，只提供联系人补全能力。
- Provider Runtime、候选证据、联系人合并、MySQL JSON 持久化、前端数据源中心和候选详情已接入。
- Apify 邮箱即使被 Actor 标注为 `verified`，在 CRM 触达门禁中仍按 `source_confirmed` 处理，必须经过独立验证才可升级。

尚未完成的只有真实 Apify 联调：需要在个人账号的数据源中心保存真实 Token，并使用小预算、单条公开 profile URL 验证真实 Actor 输出。没有 Token 时，以下测试均为本地 mock，不产生第三方费用。

## 9. 验收标准

1. 无 Apify 配置时，现有获客功能行为不变。
2. Apify Token 只在加密配置中存在，任何日志、公开配置、错误文本和响应体都不含 Token。
3. 同一幂等请求不会产生第二个 Actor run。
4. run 状态未知时不会自动盲目重跑；可通过 run/dataset 元数据恢复。
5. Actor 输出字段变化被标记为 Schema 变化并隔离该来源。
6. 采购职位结果能显示标题、评分和来源链接。
7. 邮箱能显示来源与验证状态；未验证邮箱不能进入自动触达。
8. 完成构建、Provider 单测、队列/账本相关测试和前端构建。

## 10. 自测命令

```bash
npm run build --workspace backend
npm run test:apify --workspace backend
npm run test:providers --workspace backend
npm run test:provider-cache --workspace backend
npm run test:prospect-provider-ledger --workspace backend
npm run test:prospect-execution --workspace backend
npm run test:lead-finder-launch --workspace backend
npm run build --workspace frontend
npm run test --workspace frontend
```

真实联调前还需要：配置 Apify Token、确认批准的 Actor build、设置很小的 `maxItems` 与 `maxTotalChargeUsd`，并由业务人员人工核验结果。

## 11. 实际自测记录

执行日期：`2026-09-09`

已通过：

- 后端 TypeScript 构建：`npm run build --workspace backend`
- Apify Client、Normalizer mock 套件：`npm run test:apify --workspace backend`
- Provider Runtime 契约：`npm run test:providers --workspace backend`
- Provider response cache：`npm run test:provider-cache --workspace backend`
- Prospect Provider Request Ledger：`npm run test:prospect-provider-ledger --workspace backend`
- Prospect execution claim/lease：`npm run test:prospect-execution --workspace backend`
- Lead Finder launch：`npm run test:lead-finder-launch --workspace backend`
- Website probe：`npm run test:website-probe --workspace backend`
- 后端完整测试：`npm run test --workspace backend`
- 前端生产构建：`npm run build --workspace frontend`
- 前端自测与集成 API 套件：`npm run test --workspace frontend`
- 工作区补丁格式检查：`git diff --check`

未执行：

- `npm run test:providers:mysql --workspace backend`：当前开发机未设置 `MYSQL_TEST_ADMIN_URL`，属于环境前置条件缺失，不是本次代码测试失败。
- 真实 Apify Actor 联调：当前未提供真实 Token，因此没有产生第三方费用，也没有声称线上数据已验证。

## 12. 真实联调操作顺序

1. 在 CRM 的“数据源中心”保存真实 Apify API Token；Token 由现有 Provider 密文机制保存，不要写入 `.env`、日志或截图。
2. 先关闭“邮箱搜索”，将单次最大结果设为 `1`，费用上限设为最低可接受值。
3. 给一个公开的 `https://www.linkedin.com/in/...` profile URL，执行一次联系人补全。
4. 核验 Actor run 状态、dataset ID、姓名、当前职位、公司和 LinkedIn URL；确认页面与日志没有出现 Token。
5. 仅在第一轮资料结果正常后，再小额开启邮箱搜索；邮箱显示为来源证据，必须人工核验后才进入触达候选。
6. 记录本次 Actor build、run ID、dataset ID、费用和结果质量，再决定是否扩大 `maxItems` 或启用其它邮箱来源。
