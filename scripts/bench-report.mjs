import { readFileSync, writeFileSync } from 'node:fs';

const read = url => JSON.parse(readFileSync(new URL(url, import.meta.url), 'utf8'));
const { rows: encodings } = read('../bench/results.json');
const { source, nativeRuns, externalLongPairs } = read('../bench/comparison.json');
const retest = read('../bench/readme-retest-20261206.json');
const game = read('../bench/readme-game-20261206.json');
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
const money = value => '$' + value.toFixed(5);
const pct = ratio => (ratio * 100).toFixed(2) + '%';
const delta = (before, after) => (after > before ? '+' : '') + pct(after / before - 1);
const integer = value => value.toLocaleString('en-US');
const score = rows => `${sum(rows, 'strictScore')}/${sum(rows, 'possible')}`;
const arms = ['single', 'stock', 'llsa'];
const start = '<!-- bench:start -->';
const end = '<!-- bench:end -->';

const historical = arms.map(arm => {
  const short = nativeRuns.filter(row => row.arm === arm && row.length === 'short');
  const long = nativeRuns.filter(row => row.arm === arm && row.length === 'long');
  return { short, long, cost: sum(short, 'observedCacheUsd'), cold: sum(short, 'allInputMissUsd'), missing: sum(short, 'unmeteredCalls') };
});
const external = ['baseline', 'candidate'].map(arm => externalLongPairs.map(pair => pair[arm]));
const comparison = (label, key, fmt = String) => {
  const [before, after] = external.map(group => sum(group, key));
  return `| ${label} | ${fmt(before)} | ${fmt(after)} | ${delta(before, after)} |`;
};

function amount(row, field) {
  return row[field] == null ? '—' : `${(row.unmeteredCalls ?? row.missingReceipts) ? '≥' : ''}${money(row[field])}`;
}

function elapsed(seconds, zh) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  return zh ? `${minutes} 分 ${whole % 60} 秒` : `${minutes}m ${whole % 60}s`;
}

function gameSection(zh) {
  const labels = zh ? ['单 Agent', '上游 SuperAgent（本地适配）', 'DSH-LLSA']
    : ['Single agent', 'Upstream SuperAgent (local adapter)', 'DSH-LLSA'];
  const rows = ['single', 'upstream', 'llsa'].map(arm => game.rows.find(row => row.arm === arm));
  const [single, upstream, llsa] = rows;
  const { task, date, checkCount, limits, runCountPerArm } = game.source;
  const observed = pct(1 - llsa.observedCacheUsd / single.observedCacheUsd);
  const allMiss = pct(1 - llsa.allInputMissUsd / single.allInputMissUsd);
  const solTokens = row => {
    const usage = row.usageByModel['gpt-6.2-sol'];
    return integer(usage.inputTokens + usage.outputTokens);
  };
  const modelTokens = row => integer(Object.values(row.usageByModel)
    .reduce((total, usage) => total + usage.inputTokens + usage.outputTokens, 0));
  const screenshots = rows.map((row, index) => {
    const file = `bench/readme-figures/neon-relay-${row.arm}.png`;
    return `[![${labels[index]} · ${task}](${file})](${file})`;
  });
  return [
    zh ? `### ${date} · 从零制作网页游戏` : `### ${date} · Building a web game from scratch`,
    '',
    zh
      ? `三组各自从空目录制作《${task}》，然后增加关卡与触控，再修正失焦暂停和本地存档。单 Agent 和 LLSA 都交齐三轮，成品同为 **${llsa.score}/${llsa.possible}**。这一次 LLSA 估费低 **${observed}**，用时多 **${elapsed(llsa.elapsedSeconds - single.elapsedSeconds, zh)}**。`
      : `Each arm built ${task} from a clean workspace, added waves and touch controls, then revised focus handling and local score storage. The single agent and LLSA both delivered all three stages and scored **${llsa.score}/${llsa.possible}**. In this run, LLSA cost an estimated **${observed} less** and took **${elapsed(llsa.elapsedSeconds - single.elapsedSeconds, zh)} longer**.`,
    '',
    `| ${labels.join(' | ')} |`,
    '| --- | --- | --- |',
    `| ${screenshots.join(' | ')} |`,
    '',
    zh ? '| 架构 | 成品分 | 正式交付 | 耗时 | 实测缓存估费 | 全未命中估费 |'
      : '| Architecture | Artifact score | Formal delivery | Elapsed | Observed estimate | All-miss estimate |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map((row, index) => {
      const timeout = row.stopReason === 'stage-1-timeout' ? (zh ? '（超时）' : ' (timeout)') : '';
      return `| ${labels[index]} | ${row.score}/${row.possible} | ${row.formallyDelivered}/${row.plannedStages} | ${elapsed(row.elapsedSeconds, zh)}${timeout} | ${amount(row, 'observedCacheUsd')} | ${amount(row, 'allInputMissUsd')} |`;
    }),
    '',
    zh
      ? `LLSA 的 Sol 用量从 ${solTokens(single)} 降到 ${solTokens(llsa)} token，团队总用量从 ${modelTokens(single)} 增至 ${modelTokens(llsa)} token。更多工作交给单价更低的 Luna。把缓存输入全部按未命中重算，LLSA 在同等交付下的估费仍低 **${allMiss}**。`
      : `LLSA used ${solTokens(llsa)} Sol tokens versus ${solTokens(single)} for the single agent. Total tokens rose from ${modelTokens(single)} to ${modelTokens(llsa)} as more work ran on lower-priced Luna. Repricing all input as cache misses still yields a **${allMiss}** lower estimate for the same delivered scope.`,
    '',
    zh
      ? `每组跑 ${runCountPerArm} 次，统一上限为 ${limits.maxCalls} 次调用、${limits.deadlineMs / 60000} 分钟和 $${limits.maxUsd} 估费。${checkCount} 项离线浏览器检查对停止时保存的游戏文件评分。原版的 ${upstream.score} 分来自第一轮未送达的文件。LLSA 使用生产构建，实验接线包含工作区验收、回执转发、源码去重和阶段预算预留。[逐项检查与用量账本](bench/readme-game-20261206.json)`
      : `Each arm ran once with the same ${limits.maxCalls}-call, ${limits.deadlineMs / 60000}-minute and $${limits.maxUsd} estimate limits. The ${checkCount} offline browser checks grade the HTML saved at the end. Upstream’s ${upstream.score} came from an undelivered first-stage artifact. The LLSA arm pairs the production build with workspace verification, receipt forwarding, source deduplication and a stage call reserve in the test runner. [Checks and usage data](bench/readme-game-20261206.json)`,
    '',
  ];
}

function completedCaseCostChange(before, after) {
  if (before.status !== 'delivered' || after.status !== 'delivered' || before.strictScore !== after.strictScore
    || before.unmeteredCalls || after.unmeteredCalls || !before.observedCacheUsd || after.observedCacheUsd == null) return null;
  return after.observedCacheUsd / before.observedCacheUsd - 1;
}

function retestTable(zh, labels) {
  const task = zh ? { 'drop-game-1184': '短题 · 比赛记录核对', 'conservation-grant-reconciliation': '长题 · 拨款核对' }
    : { 'drop-game-1184': 'Short · game records', 'conservation-grant-reconciliation': 'Long · grant reconciliation' };
  return [
    zh ? '| 题目 | 架构 | 正式送达 | 答案正确 | 严格得分 | 调用 / 缺回执 | 实测缓存估费 | 全未命中估费 |'
      : '| Task | Architecture | Delivered | Correct answers | Strict score | Calls / missing | Observed estimate | All-miss estimate |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...retest.rows.map(row => {
      const cap = row.condition === 'current-default' ? (zh ? '（现行默认预算）' : ' (current default)')
        : row.arm === 'llsa' ? (zh ? '（旧工单上限）' : ' (historical ticket cap)') : '';
      const name = labels[arms.indexOf(row.arm)] + cap;
      return `| ${task[row.task]} | ${name} | ${row.delivered}/${row.plannedRounds} | ${row.answerScore}/${row.possible} | ${row.strictScore}/${row.possible} | ${row.meteredCalls + row.unmeteredCalls} / ${row.unmeteredCalls} | ${amount(row, 'observedCacheUsd')} | ${amount(row, 'allInputMissUsd')} |`;
    }),
  ];
}

for (const zh of [true, false]) {
  const locale = zh ? 'zh' : 'en';
  const labels = zh ? ['单 Agent', '原版 SuperAgent', 'DSH-LLSA'] : ['Single agent', 'Upstream SuperAgent', 'DSH-LLSA'];
  const historicalRows = historical.map((row, i) => {
    const prefix = row.missing ? '≥' : '';
    return `| ${labels[i]} | ${score(row.short)} | ${prefix}${money(row.cost)} | ${prefix}${(row.cost / historical[0].cost).toFixed(2)}× | ${prefix}${money(row.cold)} |`;
  });
  const oldLongRows = historical.map((row, i) => `| ${labels[i]} | ${sum(row.long, 'delivered')}/${sum(row.long, 'possible') / 8} | ${score(row.long)} |`);
  const commit = retest.source.candidateCommit.slice(0, 7);
  const shortStock = retest.rows.find(row => row.length === 'short' && row.arm === 'stock');
  const shortCapped = retest.rows.find(row => row.length === 'short' && row.arm === 'llsa' && row.condition === 'matched-budget');
  const shortDefault = retest.rows.find(row => row.length === 'short' && row.condition === 'current-default');
  const longSingle = retest.rows.find(row => row.length === 'long' && row.arm === 'single');
  const longDefault = retest.rows.find(row => row.length === 'long' && row.condition === 'current-default');
  const earlierLong = nativeRuns.find(row => row.task === longDefault.task && row.arm === longDefault.arm);
  const shortChange = completedCaseCostChange(shortStock, shortDefault);
  const report = [
    start,
    ...gameSection(zh),
    zh ? `### ${retest.source.date} · 原题从头复跑` : `### ${retest.source.date} · Fresh rerun of the original cases`,
    '',
    zh
      ? `从原基准选取一题比赛记录核对、一题四轮拨款核对。每组使用独立工作区和新会话，沿用原评分器。单 Agent 使用 Sol high。原版和 LLSA 保留各自的工单流程，分别启动同一套 Codex 测试网关，配置 Sol high 与 Luna xhigh。费用按收到的模型用量折算。[本次 LLSA 源码 ${commit}](https://github.com/TaoruiLiu19/DSH-LLSA/tree/${retest.source.candidateCommit})`
      : `The rerun uses one game-record task and one four-stage grant reconciliation task from the original study. Each condition starts with a fresh workspace and session and uses the original grader. The single-agent control uses Sol high. Upstream and LLSA retain their respective ticket workflows and run separate instances of the same Codex test gateway, configured for Sol high and Luna xhigh. Estimates use reported model usage. [LLSA source for this run, ${commit}](https://github.com/TaoruiLiu19/DSH-LLSA/tree/${retest.source.candidateCommit})`,
    '',
    shortChange === null ? '' : zh
      ? `**短题同分，按现行默认工单预算运行的 LLSA 估费比原版 SuperAgent ${shortChange <= 0 ? '低' : '高'} ${pct(Math.abs(shortChange))}，用时 ${Math.round(shortDefault.elapsedSeconds)} 秒，原版用时 ${Math.round(shortStock.elapsedSeconds)} 秒。LLSA 的长题正式送达 ${longDefault.delivered}/${longDefault.plannedRounds} 轮，严格得分 ${score([longDefault])}。**`
      : `**At the same short-task score, the LLSA estimate under the current default ticket cap was ${pct(Math.abs(shortChange))} ${shortChange <= 0 ? 'lower' : 'higher'} than upstream SuperAgent. LLSA took ${Math.round(shortDefault.elapsedSeconds)} seconds, and upstream took ${Math.round(shortStock.elapsedSeconds)}. On the long task, LLSA formally delivered ${longDefault.delivered}/${longDefault.plannedRounds} stages and scored ${score([longDefault])}.**`,
    '',
    `[![${zh ? '从头复跑的严格得分和正式送达对照' : 'Strict scores and formal deliveries in the fresh rerun'}](bench/readme-figures/native-rerun.${locale}.png)](bench/readme-retest-20261206.json)`,
    '',
    ...retestTable(zh, labels),
    '',
    zh
      ? `单 Agent 本轮两题估费最低。长题中，LLSA 相对单 Agent 多通过 ${longDefault.strictScore - longSingle.strictScore} 项严格核验，估费为单 Agent 的 ${(longDefault.observedCacheUsd / longSingle.observedCacheUsd).toFixed(2)} 倍。`
      : `The single agent had the lowest estimate on both tasks. On the long task, LLSA passed ${longDefault.strictScore - longSingle.strictScore} additional strict checks at ${(longDefault.observedCacheUsd / longSingle.observedCacheUsd).toFixed(2)} times the single-agent estimate.`,
    '',
    zh
      ? `同一道拨款题，历史 LLSA 严格得分为 ${score([earlierLong])}，本次按现行默认预算为 ${score([longDefault])}。使用旧预算的两个 LLSA 工单均在第一轮触及 token 上限，短题草稿已通过 ${shortCapped.draftStrictScore}/${shortCapped.possible} 项，但未送达。不同预算下的变化同时反映了预算和运行差异。`
      : `On the same grant task, historical LLSA scored ${score([earlierLong])} and the current-default rerun scored ${score([longDefault])}. Both LLSA tasks under the historical cap reached the token limit during the first stage. The short-task draft passed ${shortCapped.draftStrictScore}/${shortCapped.possible} checks before delivery stalled. The runs differ in budget and execution.`,
    '',
    zh
      ? `严格得分同时要求答案与出处正确，未正式送达的轮次按零分计。每题每组各跑一次。估费计入有用量的失败调用，≥ 表示缺用量时的已知下界。LLSA 对照沿用 ${integer(retest.source.limits.candidateWorkOrderTokens)} token 的旧工单上限，另按当前 ${integer(retest.source.currentDefaultWorkOrderTokens)} token 的默认工单上限补跑。两次均限制在 ${retest.source.limits.calls} 次调用、${retest.source.limits.seconds / 60} 分钟和 $${retest.source.limits.estimatedUsd} 估费以内。`
      : `Strict credit requires both the answer and its citation. Unsent stages earn zero credit. Each case and condition was run once. Estimates include metered failed calls. The ≥ sign marks a lower bound when receipts are missing. The matched LLSA arm keeps the historical ${integer(retest.source.limits.candidateWorkOrderTokens)}-token ticket cap. The sensitivity uses the current ${integer(retest.source.currentDefaultWorkOrderTokens)}-token default. Both have the same ${retest.source.limits.calls}-call, ${retest.source.limits.seconds / 60}-minute and $${retest.source.limits.estimatedUsd} estimate limits.`,
    '',
    zh ? '[复跑汇总、逐轮核验与用量](bench/readme-retest-20261206.json)' : '[Rerun data, stage grades, and measured usage](bench/readme-retest-20261206.json)',
    '',
    zh ? '### 历史基准 · 费用与正式交付' : '### Historical benchmark · estimated fees and formal delivery',
    '',
    `[![${zh ? '两道短题同分时的估费差异' : 'Estimated cost for the two matched full-score short tasks'}](bench/readme-figures/native-short.${locale}.png)](bench/comparison.json)`,
    '',
    zh ? '| 架构 | 两道短题严格得分 | 实测缓存估费 | 协作税 | 全未命中估费 |'
      : '| Architecture | Strict short-task score | Observed estimate | Coordination tax | All-miss estimate |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...historicalRows,
    '',
    zh
      ? '协作税是同批任务的估费除以单 Agent 估费。原版短题缺一条用量回执。全未命中列用同一批调用，将缓存输入按未命中单价重算。'
      : 'Coordination tax divides an arm’s estimate by the matched single-agent estimate. Upstream short tasks are missing one receipt. The all-miss column reprices cached input for the same calls.',
    '',
    `[![${zh ? '两道长题的严格得分和正式送达' : 'Strict scores and formal delivery across the two long tasks'}](bench/readme-figures/native-long.${locale}.png)](bench/comparison.json)`,
    '',
    zh ? '| 架构 | 长题正式送达 | 长题严格得分 |' : '| Architecture | Long-task formal delivery | Long-task strict score |',
    '| --- | ---: | ---: |',
    ...oldLongRows,
    '',
    zh
      ? `当时的 LLSA 有 5 轮未正式送达，已送达的 32 项全部通过。原始记录来自 [${source.date}](${source.publishedSummary})，使用 ${source.testedCommit.slice(0, 7)} 构建。`
      : `Five LLSA stages were never formally delivered in that run. All 32 checks on delivered stages passed. The [${source.date} records](${source.publishedSummary}) used build ${source.testedCommit.slice(0, 7)}.`,
    '',
    zh ? '### 接入其他框架 · 同题前后对照' : '### Framework integrations · matched before and after',
    '',
    `[![${zh ? '三个外部框架各两对长题的估费变化' : 'Estimated cost changes for two long-task pairs per framework'}](bench/readme-figures/external-cost.${locale}.png)](bench/comparison.json)`,
    '',
    zh
      ? `LangGraph、AutoGen 和 CrewAI 共 ${externalLongPairs.length} 对历史长题。交接字节统计应用层传输，模型 token 和费用统计整组调用。实测与全未命中估费显示了缓存折扣的影响。`
      : `The historical comparison covers ${externalLongPairs.length} matched long-task pairs in LangGraph, AutoGen, and CrewAI. Handoff bytes measure application traffic. Tokens and estimates cover all model calls. The two pricing views show the contribution of cache discounts.`,
    '',
    zh ? '| 指标 | 原样交接 | 引用交接 | 变化 |' : '| Metric | Inline handoff | Reference handoff | Change |',
    '| --- | ---: | ---: | ---: |',
    comparison(zh ? '交接字节' : 'Handoff bytes', 'handoffBytes', integer),
    comparison(zh ? '模型总 token' : 'Total model tokens', 'modelTokens', integer),
    comparison(zh ? '总估费（实测缓存）' : 'Total estimate (observed cache)', 'observedCacheUsd', money),
    comparison(zh ? '总估费（全未命中）' : 'Total estimate (all misses)', 'allInputMissUsd', money),
    '',
    zh
      ? `严格得分 ${score(external[0])} → ${score(external[1])}，其中有单题增费。百分比以各自的原样交接组为分母。[逐框架数据](bench/comparison.json)`
      : `Strict scores were ${score(external[0])} → ${score(external[1])}, and individual costs sometimes rose. Each percentage uses its corresponding inline baseline. [Per-framework data](bench/comparison.json)`,
    '',
    zh ? '[DSH 图表源码](bench/readme-native-figures.py) · [外部框架图表源码](bench/readme-external-figure.py)'
      : '[DSH figure source](bench/readme-native-figures.py) · [Integration figure source](bench/readme-external-figure.py)',
    '',
    '<details>',
    zh ? '<summary>离线编码测量 · 同样内容需要多少输入 token</summary>'
      : '<summary>Offline encoding · input tokens for the same content</summary>',
    '',
    zh
      ? '分母是相同内容的普通 JSON token。紧凑表示计入解码指令，合成质量门控用于测量编码潜力。最后一列给出生产选择器缺少质量证据时的结果。'
      : 'The denominator is the same payload as ordinary JSON. Counts include decoding instructions. A synthetic quality gate measures encoding potential. The last column shows the production selector without quality evidence.',
    '',
    zh ? '| 夹具 | 分词器 | 选中编码 | JSON token | 编码后 token | 降幅 | 无证据时 |'
      : '| Fixture | Tokenizer | Codec | JSON tokens | Encoded tokens | Reduction | Without evidence |',
    '| --- | --- | --- | ---: | ---: | ---: | --- |',
    ...encodings.map(row => `| ${row.fixture} | ${row.tokenizer} | ${row.codec} | ${row.baselineTokens} | ${row.selectedTokens} | ${pct(row.savingsTokens / row.baselineTokens)} | ${row.codecWithoutQualityEvidence} |`),
    '',
    zh ? '[离线编码数据](bench/results.json)' : '[Offline encoding data](bench/results.json)',
    '',
    '</details>',
    end,
  ].join('\n');
  const file = new URL(zh ? '../README.md' : '../README.en.md', import.meta.url);
  const original = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const block = /<!-- bench:start -->[\s\S]*?<!-- bench:end -->/gu;
  if ([...original.matchAll(block)].length !== 1) throw new Error(`Expected one benchmark block in ${file.pathname}`);
  const updated = original.replace(block, () => report);
  if (process.argv.includes('--check')) {
    if (original !== updated) throw new Error(`Benchmark section in ${file.pathname} is out of date. Run npm run bench.`);
  } else {
    writeFileSync(file, updated);
  }
}
