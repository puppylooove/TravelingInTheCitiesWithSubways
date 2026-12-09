# 沿线住 AI 住宿选址 Agent 设计

## 1. 产品目标

帮助用户围绕已选目的地，找到更合适的**住宿地铁站**。Agent 理解自然语言中的预算、同行人数、明确指定的酒店档次、优先目的地、通勤时间和换乘偏好；默认跨酒店档次按预算比较；用项目本地地铁网络生成候选站；调用飞猪 MCP 查询真实酒店报价样本；调用高德公交路线 API 核验站点到优先目的地的路线；最终返回最多 3 个住宿站建议，并同步展示在对话、推荐卡片和地图选站状态中。

Agent 不预订酒店，也不生成或猜测酒店价格。大模型负责理解用户表达并根据后端核验过的事实组织自然语言回复；日期/预算校验、路线、报价和最终排序由后端代码负责。

## 2. 节点流程

```mermaid
flowchart TD
    A[用户输入与页面上下文] --> B[偏好解析：大模型 JSON]
    B --> C{约束校验与补问}
    C -->|日期/预算口径/人数缺失或晚数冲突| D[整理待确认条件]
    C -->|条件可执行| E[本地地铁网络筛选最多 9 个站]
    E --> F[分批并行核验：飞猪报价 + 高德路线]
    F --> G[硬约束过滤、偏好排序、生成最多 3 项]
    G --> H[整理核验事实]
    D --> I[模型组织澄清回复]
    H --> J[模型组织推荐回复]
    I --> K[对话呈现]
    J --> L[对话、推荐卡片与地图联动]
```

### 节点输入输出

| 节点 | 输入 | 处理 | 输出 |
|---|---|---|---|
| 页面上下文 | `cityId`、目的地、日期控件值、用户消息、已有约束 | 服务端依据当前城市地铁数据校验站点/内置地点，依据高德行政区代码校验搜索地点；城市切换时清空地点与 Agent 多轮状态；页面档次不作为 AI 默认过滤条件 | 已核验的 Agent 请求对象 |
| 偏好解析 | `message`、当前日期、目的地名称、`agentState`、住宿站点决策 Skill | 以 `mode=extract` 加载 `skills/lodging-station-decision/SKILL.md`；模型只抽取结构化条件，不调用工具；支持自然预算表达、短句改预算、日期数字与地点区分；模型不可用时用规则解析兜底 | `hardConstraints`、`preferences`、`stayDates` |
| 条件核验与补问 | 城市、已选目的地、对话提取日期/晚数、同行人数和预算口径 | 校验地点属于当前城市；目标地点先精确匹配，再归一常见类别词；比较明确晚数与入住/退房日期的实际晚数，有冲突时先确认；缺少必要条件时生成待确认事实 | `need_destinations`、`need_details` 或可执行约束 |
| 候选站生成 | 本地城市地铁站、地铁线路、已选目的地的最近地铁站 | 复用 `buildNetwork().rankStations(points, 9)`，按线路覆盖和站点网络代价产生候选 | `stationId`、`lineId`、`networkScore`、站点到目的地的本地网络信息 |
| 外部数据核验 | 最多 3 个候选站/批次；入住日期；每间每晚预算上限；仅当用户明确指定档次时带档次；优先目的地坐标 | 飞猪统一用“站名地铁站”关键词、按距离排序并请求最多 30 家候选，不向飞猪传预算上限；本地按 800 米、档次、精确报价和预算过滤，最多取 5 家有效报价；高德公交路线 API 查询站点到优先目的地路线 | 飞猪附近有效报价/预算内样本数与均价；高德分钟数/路线段/换乘数；不可用状态 |
| 约束与排序 | 候选站、硬约束、软偏好、真实报价和路线 | 预算/时间/换乘上限作为硬约束；预算内候选按样本均价从高到低排序，再参考目的地覆盖和路线；明确要求“最便宜”才按价格从低到高；最多展示 3 项 | `recommendations[]`、未满足约束、数据源状态 |
| 回复生成 | 待确认条件，或站点、路线、报价、预算匹配及数据警告、住宿站点决策 Skill | 以 `mode=reply` 再次加载同一 Skill；模型直接依据后端事实生成自然、简短的澄清/推荐回复，不拼接多段回复文案，也不得新增日期、价格、路线或可订结论；模型不可用时仅保留一条简短兜底文案 | `assistantMessage` |
| 页面呈现 | Agent 响应 | 展示对话回复；把结构化推荐映射到推荐卡并同步当前住宿站 | 对话、卡片和地图选站状态 |

## 3. API 字段

### 请求：`POST /api/lodging-agent`

```json
{
  "conversationId": "浏览器会话内生成的随机 ID",
  "message": "每晚 500 元以内，去迪士尼少换乘",
  "context": {
    "cityId": "shanghai",
    "destinations": [
      {
        "id": "上海迪士尼乐园",
        "name": "上海迪士尼乐园",
        "coords": [121.66, 31.14],
        "stationId": "local-metro-station-id",
        "adcode": "310115"
      }
    ],
    "stay": {
      "checkIn": "2026-12-11",
      "checkOut": "2026-12-13",
      "tier": 3
    }
  },
  "agentState": {
    "hardConstraints": {},
    "preferences": {
      "partySize": 4,
      "budgetConfirmed": true
    },
    "stayDates": {
      "mentioned": true,
      "checkIn": "2026-12-10",
      "checkOut": "2026-12-12",
      "nights": 2
    }
  }
}
```

字段说明：

| 字段 | 类型 | 说明 |
|---|---|---|
| `conversationId` | string | 前端会话标识；当前只用于关联请求，不代表服务端持久化聊天记录 |
| `message` | string | 用户自然语言，最多 1200 字符 |
| `context.cityId` | string | 项目支持城市 ID |
| `context.destinations[]` | object[] | 当前页面选定目的地；包含名称、坐标和本地地铁站 ID。高德搜索 POI 还带行政区 `adcode`，服务端校验其城市前缀 |
| `context.stay.checkIn/checkOut` | `YYYY-MM-DD` | 入住和退房日期 |
| `context.stay.tier` | `3 \| 4 \| 5` | 仅供页面手动比价使用；AI 默认忽略此字段 |
| `agentState` | object | 多轮补问中保留的结构化偏好，不保存原始聊天文本 |
| `agentState.preferences.partySize` | number | 同行人数；作为推荐上下文记录 |
| `agentState.preferences.budgetConfirmed` | boolean | 用户已提供金额预算或明确说预算不限 |
| `agentState.hardConstraints.budgetScope` | `per_room \| group_total` | 预算按每间房计算，或按所有同行人合计 |
| `agentState.hardConstraints.budgetPeriod` | `per_night \| total` | 预算按每晚，或按整个住宿期间计算 |
| `agentState.hardConstraints.hotelTier` | `3 \| 4 \| 5 \| null` | 用户明确指定酒店档次时才过滤；默认 `null` 表示不限档次 |

`agentState.stayDates` 保存从对话中解析出的日期/晚数；`mentioned` 用于区分“用户没提日期”和“提了但没说完整”。页面日期控件作为兜底来源。若用户只说入住日和住几晚，Agent 会据此计算退房日。

### 偏好结构

```json
{
  "hardConstraints": {
    "maxPrice": 500,
    "budgetPeriod": "per_night",
    "budgetScope": "group_total",
    "hotelTier": null,
    "priorityDestinationName": "上海迪士尼乐园",
    "maxMinutesToPriorityDestination": null,
    "maxTransfers": null
  },
  "preferences": {
    "priority": "balanced",
    "preferFewerTransfers": true,
    "partySize": 4,
    "budgetConfirmed": true
  },
  "stayDates": {
    "mentioned": true,
    "checkIn": "2026-12-10",
    "checkOut": "2026-12-12",
    "nights": 2
  }
}
```

`budgetPeriod` 取 `per_night`、`total` 或 `null`；`budgetScope` 取 `per_room`、`group_total` 或 `null`。预算金额存在但范围或周期不明时先追问，不让模型猜。默认按每间最多 2 人估算房间数：`ceil(partySize / 2)`；全体预算换算为每间每晚额度时除以房间数，整个住宿期间预算还要除以晚数。`hotelTier` 只有用户明确说出档次才设置，否则不限档次。`priority` 取 `balanced`、`price`、`commute`。“预算优先”表示把预算当上限，在预算内比较交通和目的地覆盖；只有明确要求“最便宜/最低价”才按样本均价排序。优先目的地只应从当前页面的目的地中选择，无法匹配时先追问，不可静默替换。

### 响应：推荐结果

下面的数值仅用于说明字段关系，不是已查询到的飞猪报价或高德路线。

```json
{
  "status": "recommendations",
  "conversationId": "浏览器会话 ID",
  "assistantMessage": "按你选的目的地，先推荐住在……",
  "agentState": {
    "hardConstraints": {},
    "preferences": { "partySize": 4, "budgetConfirmed": true },
    "stayDates": { "mentioned": true, "checkIn": "2026-12-10", "checkOut": "2026-12-12" }
  },
  "resolvedStay": { "checkIn": "2026-12-10", "checkOut": "2026-12-12", "source": "message" },
  "recommendations": [
    {
      "rank": 1,
      "lineId": "地铁线路 ID",
      "stationId": "本地地铁站 ID",
      "stationName": "南京东路",
      "networkScore": 12,
      "priorityDestination": "上海迪士尼乐园",
      "priorityMinutes": 42,
      "priorityTransfers": 1,
      "routeLegs": [],
      "quote": {
        "status": "available",
        "sampleCount": 5,
        "mean": 810,
        "meanPerNight": 405,
        "samplePrices": [680, 720, 760, 850, 1030],
        "budgetMatchCount": 4,
        "budgetPeriod": "per_night",
        "budgetScope": "group_total",
        "tierLabel": "不限档次"
      },
      "budgetMatch": true,
      "meetsCommuteLimit": null,
      "constraintMatch": true
    }
  ],
  "targetDestinationId": "上海迪士尼乐园",
  "targetDestinationName": "上海迪士尼乐园",
  "warnings": [],
  "unmetConstraints": [],
  "providerStatus": { "amap": "available", "fliggy": "available" }
}
```

也可能返回 `need_details`、`need_destinations`、`no_candidates`、`partial_data` 或 `error`。`need_details` 会列出尚缺的人数、日期/时长、预算或预算口径；全部关键条件确认后才搜索。`resolvedStay.source` 为 `message` 或 `controls`，前者表示日期来自对话，后者表示使用日期控件值。成功返回对话日期时，前端会同步更新日期控件。`partial_data` 表示仍有推荐结果，但至少有条件或数据源无法核验。若硬约束没有满足项，结果会用“备选”标记，不会伪装成满足条件的推荐。

## 4. 数据源职责与可信边界

| 数据/能力 | 来源 | Agent 用法 | 不可声称的内容 |
|---|---|---|---|
| 目的地与站点坐标 | 页面当前选中的地点及项目地铁数据 | 构造候选站与查询起终点 | 不把模型生成的地名或坐标当作已选地点 |
| 地铁网络候选 | 项目本地城市地铁 JSON | 覆盖目的地、站点代价排序 | 不代表实时运营状态 |
| 酒店价格 | 飞猪 MCP `search_hotels` | 统一用车站关键词、按距离排序请求最多 30 家候选；本地再按 800 米范围、档次和预算筛选，最多取 5 家有效报价；低于 ¥30 的价格不计入 | 不把掩码价（如 `5xx`）、空价或明显异常低价展示为可靠房价；报价不是预订承诺 |
| 公交路线 | 高德 Web 服务公交路线 API | 住宿站到优先目的地，返回分钟数和路线段 | 高德失败时不编造分钟数或换乘次数 |
| 自然语言理解 | 已配置的 SiliconFlow Chat Completions | 仅抽取用户明确提出的条件 | 不让模型查询、计算或虚构价格/路线 |

**价格口径注意：** Agent 默认跨档次；飞猪先按统一车站关键词和距离排序取最多 30 家候选，不在供应商侧按预算截断；本地完成 800 米距离、精确价格与预算筛选，最多取 5 家有效样本。页面展示预算内高价样本的均价，并按均价从高到低排列预算内候选；明确要求“最便宜/最低价”时才按低到高排序。附近无酒店、档次无匹配、报价不可核验和有效报价均超预算会分别记录。低于 ¥30 的可疑值会排除。整个住宿期间总预算会先除以晚数换算成每间每晚限额。人数按每间最多 2 人换算预算，但飞猪查询本身不按房间数或入住人数筛选，因此不能声称查到了可住人数或两间房的实时总价。

## 5. 排序和失败处理

1. 推荐前必须确认同行人数、入住日期/退房日期或入住日加住几晚，以及预算金额或明确“不限”；金额预算还需说明每间房或全体合计、每晚或整个住宿期间。未确认关键字段时只追问、不查询。
2. 日期来源优先级为：当前对话中明确说出的日期/晚数 > 多轮对话中已确认的日期 > 页面日期控件。日期表达先于目的地意图解析；如 `12 月 10 号去 12 月 12 号退房` 或 `12 月 10 号去 1212 退房`，`12`/`1212` 不得识别为地点。两处都没有有效入住日和退房日时先追问，不调用飞猪；只说了部分日期或日期无效时也追问。
3. 用户明确说的优先地点必须能匹配当前城市和已选目的地；先精确匹配，再去除城市名及“国家/湿地/公园”等常见类别修饰词做归一匹配。唯一匹配时按已选地点的标准名称和坐标继续；多个结果时要求用户选完整名称；未匹配时返回 `need_destinations`，不调用路线/报价工具，也不回退到列表第一项。用户可添加该地点、切换城市，或明确回复按当前已选地点继续。切换城市会清空地点选择、Agent 对话状态和历史消息。
4. 候选站最多 9 个；预算约束下查完全部候选站，每批查询 3 站。AI 默认跨档次；有预算时将换算后的每间每晚上限传给飞猪并按价格降序查询，再在本地过滤超预算样本。预算内候选按样本均价从高到低排序，再以站点覆盖、换乘偏好和高德路线打破并列；只有明确要求“最便宜/最低价”才改为从低到高。
5. 按每间最多 2 人估算房间数，将全体预算换算为每间每晚额度；展示的样本均价不高于该上限，站点才算预算内。若没有任何样本均价符合预算，结果标记为未满足预算。低于 ¥30 的可疑报价不参与样本、均价或预算命中判断。
6. “少换乘”是软排序偏好，只有用户明确说“最多 1 次换乘”等数字上限才作为硬约束。高德路线只对用户指定的优先目的地核验；未指定时取当前目的地列表第一项。
7. 同行人数会解析并按每间最多2人估算所需房间数，但当前项目使用的 [FlyAI search-hotel 搜索参数](https://github.com/alibaba-flyai/flyai-skill)没有入住人数/房间数筛选项。因此价格是每间每晚的周边样本均价，不能确认房型容量、房间库存或全体同行人的实际总住宿成本。
8. 高德不可用时保留本地地铁网候选排序，并提示路线未核验；飞猪不可用时保留站点推荐，但价格显示不可核验。
9. 推荐卡可点击，继续复用现有地图选站与路线展示。卡片显示住宿站、查询档次范围和样本均价，不显示中位数或重复的预算命中拆解。

## 6. 埋点

复用 TelemetryDeck：

| 事件 | 字段 | 用途 |
|---|---|---|
| `StayAgent.messageSubmitted` | `cityId`、`destinationCount`、`characterCount` | 衡量助手使用和输入长度；不发送原始聊天内容 |
| `StayAgent.resultShown` | `cityId`、`recommendationCount`、`fliggyStatus`、`amapStatus`、`unmetConstraintCount` | 衡量结果呈现、工具可用性和约束未满足情况 |

建议后续在真实流量中观察：助手触发率、补问后继续率、推荐卡点击率、AI 推荐站切换率、飞猪/高德成功率、预算命中率、无精确报价率、各步骤转化漏斗。当前代码只新增基础事件，不代表这些指标已经产生足够样本或达到某个结果。

## 7. 关键配置与代码位置

| 文件 | 责任 |
|---|---|
| `lodging-agent.js` | 偏好解析/兜底、状态合并、候选筛选、工具编排、排序与响应字段 |
| `server.js` | `POST /api/lodging-agent`；复用已有高德路线、飞猪报价服务 |
| `hotel-quotes.js` | 飞猪 MCP 查询与真实精确价格样本归纳 |
| `app.js` | 前端请求、对话消息、卡片映射、地图编号和埋点 |
| `index.html`、`styles.css` | AI 助手输入区、回复气泡与地图图例样式 |
| `render.yaml` | Render 构建时增加 Agent 文件语法检查 |

要提供真实路线与报价，需要配置 `AMAP_WEB_SERVICE_KEY` 和 `FLYAI_API_KEY`；配置 `SILICONFLOW_API_KEY`、`SILICONFLOW_BASE_URL` 和 `STORYTELLER_MODEL_BUILD` 后可使用模型做自然语言偏好解析，模型配置缺失或调用失败时会退回规则解析。密钥只在服务端使用；前端请求中不包含密钥。此版本尚未部署到线上。
