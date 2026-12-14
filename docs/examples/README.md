# docs/examples — 用户配置样例

放「可整体抄走」的用户配置样例。样例只作起点，键与口径以 `docs/reference/config-reference.md` 与 `docs/guide/usage.md` 为准。

This directory holds copy-and-adapt sample configs for users. Samples are starting points; the authoritative key reference lives in `docs/reference/config-reference.md` and `docs/guide/usage.md`.

## pricing.json — 模型单价覆盖样例 / Model price override sample

**中文**

- **作用**：网关估算成本时优先读 `~/.modeldock/pricing.json`（目录：Windows `C:\Users\<你>\.modeldock\pricing.json`，macOS/Linux `~/.modeldock/pricing.json`），查不到的模型回落内置 models.dev 官方牌价；仍查不到时按「家族匹配」兜底——私有别名模型名（如 `hs-deepseek-flash-latest`）经归一化匹配（大小写/点连字符互换、日期戳/版本标签/命名空间/私有前缀变体）落同名家族的官方牌价，按牌价估算并在用量面板标注「按 X 牌价估算」；全链查不到才按 $0 计并在用量接口列名提醒。档位词（pro/mini/max/lite 等正规 SKU）永不参与匹配，不会跨档估错；模型容灾价格闸门只认精确价，不吃估算。
- **部署**：把本样例复制到上面的目标路径（可整文件抄走，也可只留用到的条目）。**Agent 上下文对真实 home 有写入门禁，请用户手动放置**——agent 会话内不要试图直接写 `~/.modeldock/`。
- **键格式**：`"模型名"` 或 `"服务商id/模型名"`（后者只对该服务生效，优先级更高）。值字段（单位 **美元 / 百万 token**）：`input`、`output` 必填；`cache_read`、`cache_write` 可选，缺省回落输入价（宁可高估不低估）。覆盖键恒为精确匹配，优先级压过家族匹配——私有部署实际计价与官方牌价不符时在此补真实价。
- **生效**：改完最迟约 5 秒生效（按文件指纹回验），无需重启网关。
- **价格来源与时效**：本样例数值取自 models.dev 目录快照（`src/providers/catalog-snapshot.generated.ts`，2026-11-02 抓取）中智谱 open.bigmodel.cn 的牌价，**可能过时**——折扣 / 套餐价与牌价不符时以你的实际账单为准，改此文件覆盖。未收录的模型不要凭印象补数：留空让网关列名提醒，查到官方价再填。

**English**

- **What it does**: when estimating cost, the gateway reads `~/.modeldock/pricing.json` first (Windows: `C:\Users\<you>\.modeldock\pricing.json`); models not found there fall back to the bundled models.dev list price; if still not found, a family match applies — private alias names (e.g. `hs-deepseek-flash-latest`) are normalized (case, dot/hyphen, date stamps, version tags, namespaces, private prefixes) and priced at the matching family's official list price, labeled "estimated from family list prices" in the usage panel; only when the whole chain misses is the model counted as $0 and listed as a reminder. Tier words (pro/mini/max/lite — real SKUs) never participate in matching; the model-fallback price gate only accepts exact prices, never estimates.
- **Deploy**: copy this sample to the target path above (take the whole file, or keep only the entries you use). **Agent contexts are blocked from writing the real home directory — place the file manually as the user.**
- **Key format**: `"model"` or `"providerId/model"` (the latter applies to that provider only and takes precedence). Value fields (unit: **USD per million tokens**): `input` and `output` are required; `cache_read` / `cache_write` are optional and fall back to the input price when omitted (overestimate rather than underestimate). Override keys are always exact matches and outrank family matches — when a private deployment actually bills differently from the official list price, put the real price here.
- **Effect**: edits take effect within about 5 seconds (fingerprint re-check) — no gateway restart needed.
- **Source & freshness**: figures come from the models.dev catalog snapshot (`src/providers/catalog-snapshot.generated.ts`, fetched 2026-11-02) for Zhipu open.bigmodel.cn list prices, and **may be outdated** — when discounted / plan prices differ, trust your actual bill and override here. Do not guess prices for models not listed: leave them out and let the gateway name them, then fill in official prices once looked up.
