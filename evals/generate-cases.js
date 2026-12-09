const fs = require('node:fs/promises');
const path = require('node:path');
const { loadLocalConfig } = require('../server.js');

const OUT = path.join(__dirname, 'lodging-agent.cases.json');
const TARGET_COUNT = Number(process.argv.find((arg) => /^--count=/.test(arg))?.split('=')[1] || 100);
const PER_PLACE = 20;
const DAYS_IN = 21;
const DAYS_OUT = 23;

const daysFromToday = (days) => {
  const date = new Date(new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()) + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const dateText = (iso) => {
  const [, month, day] = iso.split('-').map(Number);
  return `${month}月${day}日`;
};

const places = [
  { cityId: 'shanghai', name: '外滩', aliases: ['黄浦江边'], mismatch: '迪士尼' },
  { cityId: 'beijing', name: '故宫博物院', aliases: ['故宫', '紫禁城'], mismatch: '外滩' },
  { cityId: 'guangzhou', name: '广州塔', aliases: ['小蛮腰'], mismatch: '长隆欢乐世界' },
  { cityId: 'hangzhou', name: '西溪国家湿地公园', aliases: ['西溪湿地', '西溪公园', '西溪'], mismatch: '西湖湖滨' },
  { cityId: 'chengdu', name: '春熙路', aliases: ['成都春熙路'], mismatch: '宽窄巷子' }
];

const typeRules = {
  recommend_ready: {
    count: 4,
    expected: { finalStatus: ['recommendations', 'partial_data'] },
    instruction: '4条可执行咨询：自然口语，但必须明确同行人数、完整入住和退房日期（或入住日期+晚数）、每间房每晚预算。不能只说“12月底”“29到31号”而不明确月份；不能把“每晚1500”当成已说明是每间房预算。'
  },
  clarify_missing_or_vague: {
    count: 4,
    expected: { finalStatus: ['need_details'] },
    instruction: '4条需要追问的真实聊天：每条至少缺一项必要信息，或者预算/日期/人数说得含糊；故意做成不完整、口语、省略、带“就那几天/差不多吧/我们几个”之类说法，不要把信息补齐。'
  },
  wrong_destination: {
    count: 4,
    expected: { finalStatus: ['need_destinations'], mustMentionMismatch: true },
    instruction: '4条对话明确说当前城市已选地点以外的另一个目的地，必须使用给定的冲突地点。其余信息可以有缺漏；预期 Agent 应先指出目的地不在当前选择中，不得擅自替换。'
  },
  colloquial_alias: {
    count: 4,
    expected: { finalStatus: ['recommendations', 'partial_data'], targetName: true },
    instruction: '4条对话使用给定地点的口语别称，并清楚表达“想住附近/去那里方便”。不要把地点名称改成其他地方。其余信息必须完整：明确人数、完整入住和退房日期（或入住日期+晚数）、每间房每晚预算；预算 scope/period 不清楚就不属于此类。'
  },
  multi_turn: {
    count: 4,
    expected: { statuses: ['need_details', ['recommendations', 'partial_data']] },
    instruction: '4组两轮对话。第一轮像真实聊天一样先说一部分需求，故意缺少日期或同行人数或预算口径中的一项；第二轮只补齐那一项，保留上下文后应可推荐。每轮不要机械复述所有槽位。'
  }
};

function extractJson(text) {
  const normalized = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = normalized.indexOf('{');
  const end = normalized.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('模型没有返回 JSON 对象');
  return JSON.parse(normalized.slice(start, end + 1));
}

async function generatePlace(config, place, startDate, endDate) {
  const { storyteller } = config;
  const endpoint = new URL(storyteller.baseUrl);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/chat/completions`;
  const instructions = Object.entries(typeRules).map(([type, rule]) =>
    `类型 ${type}：恰好 ${rule.count} 条。${rule.instruction}`
  ).join('\n');
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${storyteller.apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({
      model: storyteller.model,
      stream: false,
      enable_thinking: false,
      temperature: 0.8,
      max_tokens: 6500,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            '你在为一个住宿地铁站推荐 Agent 写离线评测对话。用户是普通游客，不是填写表单的人。',
            '说话要像真实微信聊天：可以先说重点、漏信息、用代词、改口、重复、犹豫、口语、省略；20条之间要有明显差异。',
            '不要每条都按“人数+日期+预算+偏好”的顺序写，不要在一句话里总把所有信息一次交代完。',
            '可少量加入不够清楚但仍像人话的表达；不得故意写乱码或完全不可理解的句子。',
            '不要输出解释或答案，只返回 JSON：{"cases":[{"type":"类型名","turns":["用户第一轮","用户第二轮(如适用)"]}]}。',
            '必须恰好20条，5种类型各4条；字段 type 必须严格使用给定类型名。ready 和 alias、wrong_destination、clarify 各一轮；multi_turn 必须两轮。ready/alias/multi_turn 最后一轮必须达到对应类别要求；不要为了凑类别把缺信息的输入标成可推荐。日期中的“31号”绝不能单独作为地点或目的地。'
          ].join('\n')
        },
        {
          role: 'user',
          content: [
            `城市：${place.cityId}；当前选中的具体地点：${place.name}。`,
            `该地点仅允许使用这些口语别称：${place.aliases.join('、') || '没有额外别称'}。`,
            `wrong_destination 类型必须提到未选目的地“${place.mismatch}”。`,
            `可使用的入住日期：${dateText(startDate)}；退房日期：${dateText(endDate)}。`,
            instructions,
            '请检查日期始终是未来日期。ready/alias/multi_turn最终轮必须明确人数、入住与退房日期、每间房每晚预算；只要缺其中一项或预算口径含糊，就改为 clarify_missing_or_vague。multi_turn第一轮至少缺一个槽位，第二轮补足该槽位但不要把整句话机械重复。clarify类型至少缺一项。'
          ].join('\n')
        }
      ]
      })
    });
  } catch (error) {
    const causeCode = error?.cause?.code || error?.code || error?.name || 'Error';
    throw new Error(`连接 ${endpoint.hostname} 失败：${causeCode}；${error?.message || 'request error'}`);
  }
  if (!response.ok) throw new Error(`用例生成接口返回 HTTP ${response.status}（${place.cityId}/${place.name}）`);
  const data = await response.json();
  const parsed = extractJson(data.choices?.[0]?.message?.content);
  if (!Array.isArray(parsed.cases) || parsed.cases.length !== PER_PLACE) {
    throw new Error(`${place.name} 应生成 ${PER_PLACE} 条，实际 ${parsed.cases?.length ?? 0} 条`);
  }
  const counts = Object.fromEntries(Object.keys(typeRules).map((key) => [key, 0]));
  const cases = parsed.cases.map((item, index) => {
    const rule = typeRules[item.type];
    if (!rule || !Array.isArray(item.turns) || item.turns.some((turn) => typeof turn !== 'string' || !turn.trim())) {
      throw new Error(`${place.name} 第 ${index + 1} 条格式无效`);
    }
    const expectedTurns = item.type === 'multi_turn' ? 2 : 1;
    if (item.turns.length !== expectedTurns) throw new Error(`${place.name} 第 ${index + 1} 条轮数不符合 ${item.type}`);
    counts[item.type]++;
    return {
      id: `${place.cityId}-${String(index + 1).padStart(2, '0')}`,
      category: item.type,
      cityId: place.cityId,
      destinationName: place.name,
      turns: item.turns.map((turn) => turn.trim()),
      expected: rule.expected,
      expectedReview: 'pending_human_review'
    };
  });
  for (const [type, rule] of Object.entries(typeRules)) {
    if (counts[type] !== rule.count) throw new Error(`${place.name}/${type} 应为 ${rule.count} 条，实际 ${counts[type]}`);
  }
  return cases;
}

async function main() {
  if (TARGET_COUNT !== 100) throw new Error('本套基准集固定为 5 个地点 × 每个地点 20 条，共 100 条。');
  const { storyteller } = loadLocalConfig();
  if (!storyteller.apiKey || !storyteller.baseUrl || !storyteller.model) {
    throw new Error('请先在 config.local.json 配置 SiliconFlow 模型；生成器不再用模板伪装成模型用例。');
  }
  const startDate = daysFromToday(DAYS_IN);
  const endDate = daysFromToday(DAYS_OUT);
  const allCases = [];
  for (const place of places) {
    process.stdout.write(`生成 ${place.cityId}/${place.name}：20 条\n`);
    allCases.push(...await generatePlace({ storyteller }, place, startDate, endDate));
  }
  const payload = {
    generatedAt: new Date().toISOString(),
    model: storyteller.model,
    count: allCases.length,
    generationSource: 'siliconflow',
    placeDistribution: Object.fromEntries(places.map((place) => [place.name, allCases.filter((item) => item.destinationName === place.name).length])),
    generationNote: '5个项目内置 POI，每个20条。用户表达由模型生成；expected 按类别规则写入，运行前请人工抽查。',
    cases: allCases
  };
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, `${JSON.stringify(payload, null, 2)}\n`);
  process.stdout.write(`已保存 ${allCases.length} 条：${path.relative(process.cwd(), OUT)}\n`);
}

main().catch((error) => {
  process.stderr.write(`生成失败：${error.message}\n`);
  process.exitCode = 1;
});
