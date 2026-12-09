# 住宿 Agent 离线评测操作指南

## 这套脚本做什么

- `npm run eval:generate -- --count=100`：围绕 5 个项目内置 POI 各生成 20 条，共 100 条。每个地点覆盖可推荐、信息缺失/含糊、目的地不匹配、口语别称和多轮补充 5 类场景。模型调用失败会停止生成，不会用规整模板冒充真实口语。
- 5 个 POI 是：上海外滩、北京故宫博物院、广州广州塔、杭州西溪国家湿地公园、成都春熙路。别名只按 POI 单独维护，例如“故宫/紫禁城”对应故宫博物院、“小蛮腰”对应广州塔；不再全局删除“公园、湿地、博物馆”等地点词。
- `npm run eval:run`：逐条调用当前 `createLodgingAgent`，用固定模拟报价和路线运行，不访问飞猪或高德；保存输入、每轮 Agent 返回、结构化状态和断言失败原因。
- `evals/results/latest.json`：完整机器可读结果，含每条用例的 Agent 输出。
- `evals/results/latest.md`：按类别汇总通过/失败，并列出失败用例和最后一轮回复。

## 首次运行

1. 确认 `config.local.json` 中已配置 `SILICONFLOW_API_KEY`、`SILICONFLOW_BASE_URL` 和 `STORYTELLER_MODEL_BUILD`。
2. 生成用例：

   ```bash
   npm run eval:generate -- --count=100
   ```

3. 打开 `evals/lodging-agent.cases.json`，抽查用户表达是否符合类别要求；必要时修正 `expected`。评测集固定后，不要每次调 Agent 都重新生成。
4. 运行 Agent 回归评测：

   ```bash
   npm run eval:run
   ```

5. 查看 `evals/results/latest.md` 的类别统计和失败案例；查看 `evals/results/latest.json` 的完整输入与回答。

## 怎么调优

每次修改解析规则、Prompt、补问逻辑、约束校验或排序后，只运行 `npm run eval:run`，对比同一份用例集。发现新 Badcase 时，先补充到用例文件，再评估后续修改。

用例的 `expectedReview` 初始为 `pending_human_review`。模型生成的自然语言和类别标签都应抽查；尤其检查语义是否还符合该类别。当前指标只是脚本断言通过率，不等同于人工标注准确率或线上转化率。

日期用例会按生成当天计算未来日期。用例中的日期过期后，重新生成或手动更新日期后再运行。

## 数据与隐私

用例只包含合成住宿需求，不读取真实用户聊天记录。运行结果会保存 Agent 回复和结构化状态；请勿把生产 API 密钥写进用例或结果文件。
