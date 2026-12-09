const fs = require('node:fs/promises');
const path = require('node:path');
const { CITY_INFO } = require('../cities-data.js');
const { loadLocalConfig } = require('../server.js');
const { createLodgingAgent } = require('../lodging-agent.js');

const CASES_PATH = path.join(__dirname, 'lodging-agent.cases.json');
const RESULTS_DIR = path.join(__dirname, 'results');
const TODAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const DATE_IN = (() => { const date = new Date(`${TODAY}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + 14); return date.toISOString().slice(0, 10); })();
const DATE_OUT = (() => { const date = new Date(`${DATE_IN}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + 2); return date.toISOString().slice(0, 10); })();

function asSelectedDestination(cityId, placeName) {
  const city = CITY_INFO[cityId];
  const data = require(path.join('..', city.dataUrl.slice(1)));
  const place = data.places.find((item) => item.name === placeName);
  if (!place) throw new Error(`找不到内置地点：${cityId}/${placeName}`);
  return { id: `place:${place.name}`, name: place.name, coords: place.coords, stationId: place.stationId };
}

function createFixtures(category) {
  const getQuotes = category === 'quote_unavailable'
    ? async () => { throw new Error('fixture: quote unavailable'); }
    : async ({ stationId, maxPrice }) => {
      const prices = category === 'budget_hard_filter'
        ? Number.parseInt(stationId.slice(-2), 10) % 2 === 0 ? [220, 260, 280] : [330, 360, 390]
        : [260, 300, 340];
      const comparable = maxPrice == null ? prices : prices.filter((price) => price <= maxPrice);
      const samplePrices = comparable.length ? comparable : prices;
      return {
        sampleCount: samplePrices.length,
        mean: Math.round(samplePrices.reduce((sum, price) => sum + price, 0) / samplePrices.length),
        samplePrices,
        reason: comparable.length ? null : 'no-budget-match'
      };
    };
  const transit = category === 'route_unavailable'
    ? async () => { throw new Error('fixture: route unavailable'); }
    : async () => ({ minutes: 20, legs: [{ mode: 'SUBWAY' }, { mode: 'WALK' }] });
  return { getQuotes, transit };
}

function evaluationInput(testCase, turn, agentState, index) {
  return {
    conversationId: `eval-${testCase.id}`,
    message: turn,
    context: {
      cityId: testCase.cityId,
      destinations: [asSelectedDestination(testCase.cityId, testCase.destinationName)],
      stay: { checkIn: '', checkOut: '', tier: 3 }
    },
    agentState
  };
}

function validate(testCase, outputs) {
  const final = outputs.at(-1);
  const failures = [];
  const expected = testCase.expected || {};
  const allowed = expected.finalStatus;
  if (Array.isArray(allowed) && !allowed.includes(final?.status)) failures.push(`status=${final?.status}; expected ${allowed.join('|')}`);
  if (Array.isArray(expected.statuses)) {
    expected.statuses.forEach((statusSet, index) => {
      const statuses = Array.isArray(statusSet) ? statusSet : [statusSet];
      if (!statuses.includes(outputs[index]?.status)) failures.push(`turn${index + 1}.status=${outputs[index]?.status}; expected ${statuses.join('|')}`);
    });
  }
  const expectedTarget = expected.targetName === true ? testCase.destinationName : expected.targetName;
  if (expectedTarget && ['recommendations', 'partial_data'].includes(final?.status) && final?.targetDestinationName !== expectedTarget) {
    failures.push(`target=${final?.targetDestinationName || 'null'}; expected ${expectedTarget}`);
  }
  if (expected.checkIn && final?.resolvedStay?.checkIn !== expected.checkIn) failures.push(`checkIn=${final?.resolvedStay?.checkIn || 'null'}; expected ${expected.checkIn}`);
  if (expected.checkOut && final?.resolvedStay?.checkOut !== expected.checkOut) failures.push(`checkOut=${final?.resolvedStay?.checkOut || 'null'}; expected ${expected.checkOut}`);
  if (expected.mustMentionMismatch && !/不在当前|不匹配|无法核实/.test(final?.assistantMessage || '')) failures.push('回复没有说明当前城市/目的地不匹配');
  if (expected.preferFewerTransfers && final?.agentState?.preferences?.preferFewerTransfers !== true) failures.push('未保留少换乘软偏好');
  if (Object.hasOwn(expected, 'maxTransfers') && final?.agentState?.hardConstraints?.maxTransfers !== expected.maxTransfers) failures.push('少换乘偏好被错误转成硬换乘上限');
  if (expected.provider === 'fliggy_unavailable' && final?.providerStatus?.fliggy !== 'unavailable') failures.push(`fliggy=${final?.providerStatus?.fliggy}; expected unavailable`);
  if (expected.unmetConstraint && !final?.unmetConstraints?.includes(expected.unmetConstraint)) failures.push(`缺少未满足约束标记 ${expected.unmetConstraint}`);
  if (expected.allRecommendationsWithinBudget && (final?.recommendations || []).some((item) => item.budgetMatch !== true)) failures.push('推荐列表包含未通过预算校验或预算未核验的候选');
  if (expected.allRecommendationsWithinBudget && !(final?.recommendations || []).length) failures.push('没有返回可检查的推荐结果');
  return failures;
}

function summarize(results) {
  const byCategory = {};
  for (const result of results) {
    const item = byCategory[result.category] || { total: 0, passed: 0, failed: 0, needsReview: 0, inconclusive: 0 };
    item.total++;
    item[result.status === 'pass' ? 'passed' : result.status === 'fail' ? 'failed'
      : result.status === 'needs_review' ? 'needsReview' : 'inconclusive']++;
    byCategory[result.category] = item;
  }
  return {
    total: results.length,
    passed: results.filter((item) => item.pass).length,
    failed: results.filter((item) => item.status === 'fail').length,
    needsReview: results.filter((item) => item.status === 'needs_review').length,
    inconclusive: results.filter((item) => item.status === 'inconclusive').length,
    provisionalPassed: results.filter((item) => item.provisionalOutcome === 'pass').length,
    provisionalFailed: results.filter((item) => item.provisionalOutcome === 'fail').length,
    byCategory
  };
}

function markdownReport(payload) {
  const rows = Object.entries(payload.summary.byCategory)
    .map(([category, stats]) => `| ${category} | ${stats.total} | ${stats.passed} | ${stats.failed} | ${stats.needsReview} | ${stats.inconclusive} |`).join('\n');
  const failures = payload.results.filter((item) => item.status === 'fail' || item.status === 'needs_review').map((item) =>
    `### ${item.id}\n\n- 状态：${item.status === 'needs_review' ? '待人工复核' : '失败'}\n- 类别：${item.category}\n- 未通过断言：${item.failures.join('；')}\n- 用户输入：${item.turns.join(' → ')}\n- AI 最后回复：${item.outputs.at(-1)?.assistantMessage || '（无回复）'}\n`
  ).join('\n');
  const inconclusive = payload.results.filter((item) => item.status === 'inconclusive').map((item) =>
    `### ${item.id}\n\n- 类别：${item.category}\n- 未通过断言：${item.failures.join('；') || '无'}\n- 原因：至少一次模型请求失败，Agent 使用规则兜底，无法据此判定模型表现\n- 用户输入：${item.turns.join(' → ')}\n- Agent 最后回复：${item.outputs.at(-1)?.assistantMessage || '（无回复）'}\n`
  ).join('\n');
  const errors = (payload.modelStats.errorSamples || []).map((error) => `- ${error.kind}：${error.count} 次${error.lastDetail ? `（最近一次：${error.lastDetail}）` : ''}`).join('\n');
  const reviewNote = payload.summary.needsReview
    ? '\n- 注意：AI 生成用例的预期尚未人工确认；这类断言不计为 Agent 失败。先修正用例的 expected，再将 expectedReview 改为 approved 后重跑。\n'
    : '';
  return `# 住宿 Agent 离线评测结果\n\n- 运行时间：${payload.ranAt}\n- 模型：${payload.model || '未配置（使用规则兜底）'}\n- 模型执行：${payload.modelExecution}\n- 模型请求：${payload.modelStats.requests} 次；成功 ${payload.modelStats.successfulResponses} 次；失败/回退 ${payload.modelStats.failedRequests} 次\n- 模型调用错误摘要：\n${errors || '- 无'}\n- 用例来源：${payload.generationSource}\n- 总用例：${payload.summary.total}\n- 已确认通过：${payload.summary.passed}\n- 已确认失败：${payload.summary.failed}\n- 待人工复核：${payload.summary.needsReview}\n- 待复核用例中的暂定结果：${payload.summary.provisionalPassed} 条暂定通过，${payload.summary.provisionalFailed} 条暂定失败\n- 无法判定：${payload.summary.inconclusive}\n- 说明：报价和路线使用固定模拟数据；模型请求失败的用例不会计入通过或失败。结果不代表线上真实效果。${reviewNote}\n\n| 类别 | 用例数 | 通过 | 失败 | 待人工复核 | 无法判定 |\n|---|---:|---:|---:|---:|---:|\n${rows}\n\n## 失败或待复核用例与 Agent 回答\n\n${failures || '本轮没有可判定的失败用例。'}\n\n## 模型调用失败、无法判定的用例\n\n${inconclusive || '本轮没有无法判定的用例。'}\n`;
}

async function main() {
  const dataset = JSON.parse(await fs.readFile(CASES_PATH, 'utf8'));
  const { storyteller } = loadLocalConfig();
  const results = [];
  const modelStats = { requests: 0, successfulResponses: 0, failedRequests: 0, errorSamples: [] };
  const errorCounts = new Map();
  const recordModelError = (kind, detail) => {
    const count = (errorCounts.get(kind) || 0) + 1;
    errorCounts.set(kind, count);
    const existing = modelStats.errorSamples.find((item) => item.kind === kind);
    if (existing) {
      existing.count = count;
      existing.lastDetail = detail;
    } else {
      modelStats.errorSamples.push({ kind, count, lastDetail: detail });
    }
  };
  const trackedModelRequest = async (...args) => {
    modelStats.requests++;
    const startedAt = Date.now();
    try {
      const response = await fetch(...args);
      if (response.ok) modelStats.successfulResponses++;
      else {
        modelStats.failedRequests++;
        recordModelError(`HTTP_${response.status}`, `耗时 ${Date.now() - startedAt} ms`);
      }
      return response;
    } catch (error) {
      modelStats.failedRequests++;
      const code = error?.name === 'TimeoutError' || error?.code === 23 || error?.cause?.code === 23
        ? 'TIMEOUT'
        : error?.cause?.code || error?.code || error?.name || 'Error';
      recordModelError(String(code).slice(0, 80), `耗时 ${Date.now() - startedAt} ms`);
      throw error;
    }
  };
  for (let index = 0; index < dataset.cases.length; index++) {
    const testCase = dataset.cases[index];
    const fixtures = createFixtures(testCase.category);
    const modelCallsBefore = { ...modelStats };
    const runAgent = createLodgingAgent({ storyteller, ...fixtures, request: trackedModelRequest, modelTimeoutMs: 30_000 });
    let agentState = {};
    const outputs = [];
    for (const [turnIndex, turn] of testCase.turns.entries()) {
      const input = evaluationInput(testCase, turn, agentState, turnIndex);
      const output = await runAgent(input);
      outputs.push(output);
      if (output.agentState) agentState = output.agentState;
    }
    const failures = validate(testCase, outputs);
    const modelCalls = modelStats.requests - modelCallsBefore.requests;
    const successfulModelResponses = modelStats.successfulResponses - modelCallsBefore.successfulResponses;
    const expectedReview = testCase.expectedReview || 'approved';
    const provisionalOutcome = modelCalls > successfulModelResponses
      ? 'inconclusive'
      : failures.length ? 'fail' : 'pass';
    const status = provisionalOutcome === 'inconclusive' ? 'inconclusive'
      : expectedReview === 'approved' ? provisionalOutcome : 'needs_review';
    results.push({
      id: testCase.id,
      category: testCase.category,
      turns: testCase.turns,
      expected: testCase.expected,
      expectedReview,
      provisionalOutcome,
      outputs,
      modelCalls,
      successfulModelResponses,
      status,
      pass: status === 'pass',
      failures
    });
    process.stdout.write(`[${index + 1}/${dataset.cases.length}] ${testCase.id}: ${status.toUpperCase()}${status === 'needs_review' ? ` (${provisionalOutcome})` : ''}\n`);
  }
  const payload = {
    ranAt: new Date().toISOString(),
    model: storyteller.model || null,
    modelExecution: modelStats.successfulResponses ? 'model_connected' : 'fallback_only_model_unreachable',
    modelStats,
    generationSource: dataset.generationSource || 'unknown',
    datasetGeneratedAt: dataset.generatedAt,
    fixtureNote: '飞猪报价与高德路线均由 evals/run-agent-evals.js 提供固定模拟响应；每条结果记录模型调用是否成功。',
    summary: summarize(results),
    results
  };
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  await fs.writeFile(path.join(RESULTS_DIR, 'latest.json'), `${JSON.stringify(payload, null, 2)}\n`);
  await fs.writeFile(path.join(RESULTS_DIR, 'latest.md'), markdownReport(payload));
  process.stdout.write(`\n完成：${payload.summary.passed}/${payload.summary.total} 通过，${payload.summary.failed} 失败。\n`);
  process.stdout.write(`待人工复核：${payload.summary.needsReview} 条。\n`);
  process.stdout.write(`模型请求：${modelStats.requests} 次，成功 ${modelStats.successfulResponses} 次，失败/回退 ${modelStats.failedRequests} 次。\n`);
  process.stdout.write('详细 AI 输入与回答：evals/results/latest.json\n');
  process.stdout.write('失败摘要：evals/results/latest.md\n');
}

main().catch((error) => {
  process.stderr.write(`评测失败：${error.message}\n`);
  process.exitCode = 1;
});
