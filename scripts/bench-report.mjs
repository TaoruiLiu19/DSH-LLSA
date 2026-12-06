import { readFileSync, writeFileSync } from 'node:fs';

const read = url => JSON.parse(readFileSync(new URL(url, import.meta.url), 'utf8'));
const { rows: encodings } = read('../bench/results.json');

const retest = read('../bench/readme-retest-20261206.json');
const game = read('../bench/readme-game-20261206.json');

const money = value => '$' + value.toFixed(5);
const pct = ratio => (ratio * 100).toFixed(2) + '%';

const integer = value => value.toLocaleString('en-US');
const score = row => `${row.strictScore}/${row.possible}`;
const arms = ['single', 'stock', 'llsa'];
const start = '<!-- bench:start -->';
const end = '<!-- bench:end -->';

function amount(row, field) {
  return row[field] == null ? '—' : `${(row.unmeteredCalls ?? row.missingReceipts) ? '≥' : ''}${money(row[field])}`;
}

function elapsed(seconds, zh) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  return zh ? `${minutes} 分 ${whole % 60} 秒` : `${minutes}m ${whole % 60}s`;
}

function gameSection(zh) {
  const locale = zh ? 'zh' : 'en';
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
  return [
    zh ? `### ${date} · 从零制作网页游戏` : `### ${date} · Building a web game from scratch`,
    '',
    zh
      ? `三组各自从空目录制作《${task}》，然后增加关卡与触控，再修正失焦暂停和本地存档。单 Agent 和 LLSA 都交齐三轮，成品同为 **${llsa.score}/${llsa.possible}**。这一次 LLSA 估费低 **${observed}**，用时多 **${elapsed(llsa.elapsedSeconds - single.elapsedSeconds, zh)}**。`
      : `Each arm built ${task} from a clean workspace, added waves and touch controls, then revised focus handling and local score storage. The single agent and LLSA both delivered all three stages and scored **${llsa.score}/${llsa.possible}**. In this run, LLSA cost an estimated **${observed} less** and took **${elapsed(llsa.elapsedSeconds - single.elapsedSeconds, zh)} longer**.`,
    '',
    `[![${zh ? '网页游戏三组的成品分、正式交付、耗时与估费' : 'Web game scores, formal deliveries, elapsed time, and estimated cost'}](bench/readme-figures/current-game.${locale}.png)](bench/readme-figures/current-game.${locale}.pdf)`,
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
  const rows = retest.rows.filter(row => row.arm !== 'llsa' || row.condition === 'current-default');
  return [
    zh ? '| 题目 | 架构 | 正式送达 | 答案正确 | 严格得分 | 调用 / 缺回执 | 实测缓存估费 | 全未命中估费 |'
      : '| Task | Architecture | Delivered | Correct answers | Strict score | Calls / missing | Observed estimate | All-miss estimate |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map(row => {
      const cap = row.arm === 'llsa' ? (zh ? '（现行默认预算）' : ' (current default)') : '';
      const name = labels[arms.indexOf(row.arm)] + cap;
      return `| ${task[row.task]} | ${name} | ${row.delivered}/${row.plannedRounds} | ${row.answerScore}/${row.possible} | ${row.strictScore}/${row.possible} | ${row.meteredCalls + row.unmeteredCalls} / ${row.unmeteredCalls} | ${amount(row, 'observedCacheUsd')} | ${amount(row, 'allInputMissUsd')} |`;
    }),
  ];
}

for (const zh of [true, false]) {
  const locale = zh ? 'zh' : 'en';

  const labels = zh ? ['单 Agent', '原版 SuperAgent', 'DSH-LLSA'] : ['Single agent', 'Upstream SuperAgent', 'DSH-LLSA'];
  const commit = retest.source.candidateCommit.slice(0, 7);
  const shortStock = retest.rows.find(row => row.length === 'short' && row.arm === 'stock');

  const shortDefault = retest.rows.find(row => row.length === 'short' && row.condition === 'current-default');
  const longSingle = retest.rows.find(row => row.length === 'long' && row.arm === 'single');
  const longDefault = retest.rows.find(row => row.length === 'long' && row.condition === 'current-default');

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
      ? `**短题同分，按现行默认工单预算运行的 LLSA 估费比原版 SuperAgent ${shortChange <= 0 ? '低' : '高'} ${pct(Math.abs(shortChange))}，用时 ${Math.round(shortDefault.elapsedSeconds)} 秒，原版用时 ${Math.round(shortStock.elapsedSeconds)} 秒。LLSA 的长题正式送达 ${longDefault.delivered}/${longDefault.plannedRounds} 轮，严格得分 ${score(longDefault)}。**`
      : `**At the same short-task score, the LLSA estimate under the current default ticket cap was ${pct(Math.abs(shortChange))} ${shortChange <= 0 ? 'lower' : 'higher'} than upstream SuperAgent. LLSA took ${Math.round(shortDefault.elapsedSeconds)} seconds, and upstream took ${Math.round(shortStock.elapsedSeconds)}. On the long task, LLSA formally delivered ${longDefault.delivered}/${longDefault.plannedRounds} stages and scored ${score(longDefault)}.**`,
    '',
    `[![${zh ? '短题与四轮长题的严格得分、交付和估费' : 'Strict scores, deliveries, and estimated costs for the short and four-stage tasks'}](bench/readme-figures/current-rerun.${locale}.png)](bench/readme-figures/current-rerun.${locale}.pdf)`,
    '',
    ...retestTable(zh, labels),
    '',
    zh
      ? `单 Agent 本轮两题估费最低。长题中，LLSA 相对单 Agent 多通过 ${longDefault.strictScore - longSingle.strictScore} 项严格核验，估费为单 Agent 的 ${(longDefault.observedCacheUsd / longSingle.observedCacheUsd).toFixed(2)} 倍。`
      : `The single agent had the lowest estimate on both tasks. On the long task, LLSA passed ${longDefault.strictScore - longSingle.strictScore} additional strict checks at ${(longDefault.observedCacheUsd / longSingle.observedCacheUsd).toFixed(2)} times the single-agent estimate.`,
    '',
    zh
      ? `严格得分要求答案与出处均正确，未送达的轮次按零分计。每题每组各跑一次，统一上限为 ${retest.source.limits.calls} 次调用、${retest.source.limits.seconds / 60} 分钟和 $${retest.source.limits.estimatedUsd} 估费。LLSA 使用当前默认工单上限 ${integer(retest.source.currentDefaultWorkOrderTokens)} token。估费计入有用量的失败调用，≥ 表示已知费用下界。`
      : `Strict credit requires both a correct answer and its citation. Unsent stages earn zero credit. Each task ran once per arm with the same ${retest.source.limits.calls}-call, ${retest.source.limits.seconds / 60}-minute and $${retest.source.limits.estimatedUsd} estimate limits. LLSA used the current ${integer(retest.source.currentDefaultWorkOrderTokens)}-token ticket cap. Estimates include metered failed calls. The ≥ sign marks a lower bound.`,
    '',
    zh ? '[复跑汇总、逐轮核验与用量](bench/readme-retest-20261206.json) · [绘图脚本](bench/readme-current-figures.py)'
      : '[Rerun data, stage grades, and measured usage](bench/readme-retest-20261206.json) · [Figure script](bench/readme-current-figures.py)',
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
