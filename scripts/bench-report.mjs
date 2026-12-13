import { readFileSync, writeFileSync } from 'node:fs';
import { renderOverview } from './bench-overview.mjs';

const read = url => JSON.parse(readFileSync(new URL(url, import.meta.url), 'utf8'));
const { rows: encodings } = read('../bench/results.json');

const retest = read('../bench/readme-retest-20261206.json');
const game = read('../bench/readme-game-20261206.json');
const interop = read('../bench/readme-interop-revisions-20261206.json');
const crewaiHlrtf = read('../bench/readme-crewai-hlrtf-20261206.json');
const nativeLong = read('../bench/readme-long-production-20261206.json');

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

function interopSection(zh, locale) {
  const names = { langgraph: 'LangGraph', crewai: 'CrewAI', autogen: 'AutoGen' };
  const tasks = zh ? { ppt: 'PPT 修订', code: '代码修复', web: '互动网页修订' }
    : { ppt: 'Slides', code: 'Code repair', web: 'Interactive web' };
  const rows = Object.keys(names).map(framework => interop.rows.find(row => row.task === 'web' && row.framework === framework));
  const total = (arm, field) => arm.sol[field] + arm.luna[field];
  const change = (before, after) => pct(after / before - 1).replace('-', '−');
  const compare = (row, field, format) => {
    const before = total(row.native, field);
    const after = total(row.leanlink, field);
    return `${format(before)} → ${format(after)} (${change(before, after)})`;
  };
  const grades = (row, arm) => `${row[arm].passedRounds}/${row[arm].plannedRounds}`;
  const audited = interop.webUniqueness;
  const replay = audited.offlineFinalBrowserReplay;
  const sharedFirstInput = audited.native.equalProviderInputByRevision.find(row => row.revision === 1).inputTokens;
  const workerBytes = arm => audited[arm].workerSubmittedTextBytesByRound.reduce((sum, bytes) => sum + bytes, 0);
  const rounds = interop.source.limits.revisionRounds;
  const pricing = role => {
    const rate = interop.source.rates[role];
    return `$${rate.input} / $${rate.cachedInput.toFixed(2)} / $${rate.output}`;
  };
  return [
    zh ? '### 外部框架接入 · 同一首稿的六轮修订' : '### Framework integrations · Six revisions from the same draft',
    '',
    zh
      ? `LangGraph、CrewAI 和 AutoGen 各做一对互动网页修订。每对从同一份已验收的首稿开始，原生与 LeanLink 两组分别在独立会话完成 ${rounds} 轮。图表统计修订阶段，估费按模型用量回执计算。`
      : `LangGraph, CrewAI, and AutoGen each ran one matched interactive web revision. Both arms started from the same accepted draft and completed ${rounds} revisions in separate sessions. The figures cover the revisions, with estimates calculated from usage receipts.`,
    '',
    `[![${zh ? '三个框架接入前后的 Sol 与 Luna 估费和提交字节' : 'Sol and Luna estimated cost and submitted bytes before and after integration'}](bench/readme-figures/interop-web-revisions.${locale}.png)](bench/readme-figures/interop-web-revisions.${locale}.pdf)`,
    '',
    zh ? '| 框架 | 修订验收 | 实测缓存估费 | 提交正文字节 |'
      : '| Framework | Accepted revisions | Observed estimate | Submitted text bytes |',
    '| --- | ---: | ---: | ---: |',
    ...rows.map(row => `| ${names[row.framework]} ${row.version} | ${grades(row, 'native')} → ${grades(row, 'leanlink')} | ${compare(row, 'usd', money)} | ${compare(row, 'wireBytes', integer)} |`),
    '',
    zh
      ? `**相同字节来自共用输入模板。** 同一交接方案下，Luna 每轮正文哈希在三个框架中一致，累计提交字节由 ${integer(workerBytes('native'))} 降为 ${integer(workerBytes('leanlink'))}。网页部分核对了 ${audited.modelThreads} 个独立线程的 ${audited.physicalTurns} 次调用，每轮的 Luna 回复均独立生成。正文按 UTF-8 计量，模型输入 token 以供应商回执为准。`
      : `**The common input template explains the matching byte counts.** Luna received identical user-text hashes across the three frameworks in each round for a given handoff mode. Its submitted text fell from ${integer(workerBytes('native'))} to ${integer(workerBytes('leanlink'))} bytes. The web audit verified ${audited.physicalTurns} turns across ${audited.modelThreads} separate model threads. UTF-8 bytes cover submitted text, while provider input tokens come from usage receipts.`,
    '',
    zh
      ? `首轮共用输入时，三个框架的 Luna 均计入 ${integer(sharedFirstInput)} 个输入 token。核对后续各轮的输入、缓存与输出三项，三框架的完整用量组合逐轮可区分。`
      : `The shared first revision also produced ${integer(sharedFirstInput)} Luna input tokens in each framework. The complete input, cached-input, and output usage tuples differ across frameworks in every round.`,
    '',
    zh
      ? `浏览器独立复验中，${replay.verifiedArms} 个最终产物的文件哈希一致，去重后的 HTML 通过 ${replay.checksPassed}/${replay.checksTotal} 项检查。此对照衡量统一一主一子流程中的接入效果。`
      : `The ${replay.verifiedArms} final artifacts shared one file hash. An independent browser replay passed ${replay.checksPassed}/${replay.checksTotal} checks on that HTML. This comparison measures integration within a shared coordinator-and-worker workflow.`,
    '',
    '<details>',
    zh ? '<summary>PPT、代码和网页的九对修订记录</summary>' : '<summary>All nine slide, code, and web revision pairs</summary>',
    '',
    zh ? '| 任务 | 框架 | 修订验收 | 实测缓存估费 | 全未命中估费 |'
      : '| Task | Framework | Accepted revisions | Observed estimate | Both arms repriced as cache misses |',
    '| --- | --- | ---: | ---: | ---: |',
    ...interop.rows.map(row => `| ${tasks[row.task]} | ${names[row.framework]} | ${grades(row, 'native')} → ${grades(row, 'leanlink')} | ${compare(row, 'usd', money)} | ${compare(row, 'allMissUsd', money)} |`),
    '',
    zh
      ? `每百万 token 按未命中输入、缓存输入、输出依次估价。Sol 为 ${pricing('sol')}，Luna 为 ${pricing('luna')}。这是本组统一费率，首稿制作成本单独记录。[逐模型计量与核对记录](bench/readme-interop-revisions-20261206.json) · [绘图脚本](bench/readme-interop-figure.py)`
      : `Prices per million tokens are uncached input, cached input, and output. Sol uses ${pricing('sol')} and Luna uses ${pricing('luna')}. This pricing applies to this experiment. First-draft costs are recorded separately. [Per-model data and audit](bench/readme-interop-revisions-20261206.json) · [Figure script](bench/readme-interop-figure.py)`,
    '',
    '</details>',
    '',
    ...freshInteropSection(zh, names),
  ];
}

function freshInteropSection(zh, names) {
  const rerun = interop.freshWeb;
  if (!rerun) return [];
  const roleTotal = (arm, field) => arm.sol[field] + arm.luna[field];
  const estimate = arm => {
    if (!roleTotal(arm, 'metered')) return '—';
    const cost = (arm.sol.usd ?? arm.sol.knownUsd) + (arm.luna.usd ?? arm.luna.knownUsd);
    return (roleTotal(arm, 'unmeteredCalls') ? '≥' : '') + money(cost);
  };
  const checks = arm => `${arm.passedRounds}/${arm.plannedRounds}`;
  const wire = arm => roleTotal(arm, 'started') ? integer(roleTotal(arm, 'wireBytes')) : '—';
  const field = (row, extract) => `${extract(row.native)} → ${extract(row.leanlink)}`;
  const matched = rerun.rows.every(row => row.native.strict && row.leanlink.strict);
  const combined = (arm, key) => rerun.rows.reduce((sum, row) => sum + roleTotal(row[arm], key), 0);
  const reduction = key => pct(1 - combined('leanlink', key) / combined('native', key));
  return [
    zh ? `#### ${rerun.source.date} · 同一网页的新会话复跑` : `#### ${rerun.source.date} · Fresh-session rerun of the same web task`,
    '',
    zh
      ? `本次沿用同一份验收首稿，重新创建 ${rerun.auditedPhysicalThreads} 个独立模型线程，并核对 ${rerun.auditedPhysicalTurns} 次调用。与归档重叠的线程为 ${rerun.independenceFromArchive.sharedThreads} 个，重叠的调用为 ${rerun.independenceFromArchive.sharedTurns} 次。`
      : `The rerun used the same accepted draft and verified ${rerun.auditedPhysicalTurns} calls across ${rerun.auditedPhysicalThreads} fresh model threads. The audit found ${rerun.independenceFromArchive.sharedThreads} shared threads and ${rerun.independenceFromArchive.sharedTurns} shared turns with the archive.`,
    '',
    zh ? '| 框架 | 修订验收 | 实测缓存估费 | 提交正文字节 | Luna 模型输入 token |'
      : '| Framework | Accepted revisions | Observed estimate | Submitted text bytes | Luna provider input tokens |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...Object.keys(names).map(framework => {
      const row = rerun.rows.find(entry => entry.framework === framework);
      return `| ${names[framework]} | ${field(row, checks)} | ${field(row, estimate)} | ${field(row, wire)} | ${field(row, arm => arm.luna.metered ? integer(arm.luna.input) : '—')} |`;
    }),
    ...(matched ? [
      '',
      zh
        ? `三组均达到同等交付。合计估费 ${money(combined('native', 'usd'))} → ${money(combined('leanlink', 'usd'))}，低 **${reduction('usd')}**。两组均按全未命中重算时低 **${reduction('allMissUsd')}**。提交正文字节减少 **${reduction('wireBytes')}**，供应商输入 token 减少 **${reduction('input')}**。`
        : `All pairs completed the same scope. The pooled estimate fell from ${money(combined('native', 'usd'))} to ${money(combined('leanlink', 'usd'))}, down **${reduction('usd')}**. Repricing both arms as cache misses gives **${reduction('allMissUsd')}** lower cost. Submitted bytes fell **${reduction('wireBytes')}**, and provider input tokens fell **${reduction('input')}**.`,
    ] : []),
    '',
    zh ? '[最新复跑与归档审计](bench/readme-interop-revisions-20261206.json)'
      : '[Fresh run and archived audit](bench/readme-interop-revisions-20261206.json)',
    '',
  ];
}

function crewaiColdStartSection(zh, locale) {
  const earlier = crewaiHlrtf.batches['run-04-crewai'].arms;
  const { native, leanlink } = crewaiHlrtf.batches['run-05-crewai'].arms;
  const planned = crewaiHlrtf.plannedStages;
  const sum = (arm, key) => arm.models.sol[key] + arm.models.luna[key];
  const tokens = arm => sum(arm, 'input') + sum(arm, 'output');
  if ([native, leanlink].some(arm => arm.delivered !== planned || sum(arm, 'missingUsage') !== 0)
    || native.score !== leanlink.score || native.maxScore !== leanlink.maxScore) {
    throw new Error('CrewAI cold-start comparison requires equal completed scope, score and complete usage');
  }
  const timeSaved = pct(1 - leanlink.wallMs / native.wallMs);
  const observedSaved = pct(1 - sum(leanlink, 'estimatedUsd') / sum(native, 'estimatedUsd'));
  const coldSaved = pct(1 - sum(leanlink, 'allMissUsd') / sum(native, 'allMissUsd'));
  const solInputSaved = pct(1 - leanlink.models.sol.input / native.models.sol.input);
  const moreTokens = pct(tokens(leanlink) / tokens(native) - 1);
  const rows = [native, leanlink].map((arm, index) => {
    const label = index === 1 ? 'LeanLink' : (zh ? '原生' : 'Native');
    return '| ' + [label, `${arm.delivered}/${planned}`, `${arm.score}/${arm.maxScore}`,
      elapsed(arm.wallMs / 1000, zh), sum(arm, 'calls'), integer(tokens(arm)),
      money(sum(arm, 'estimatedUsd')), money(sum(arm, 'allMissUsd'))].join(' | ') + ' |';
  });
  return [
    zh ? '### 外部框架接入 · CrewAI 从零复现 HLRTF' : '### Framework integration · Reproducing HLRTF from scratch with CrewAI',
    '',
    zh
      ? `CrewAI ${crewaiHlrtf.frameworkVersion} 的两组各自从空目录和新模型会话开始，使用相同的 Sol high、Luna xhigh、宿主检查和独立评分。任务覆盖张量补全、去噪、快照光谱成像及命令行交付，使用 CPU 小样本。`
      : `Each CrewAI ${crewaiHlrtf.frameworkVersion} arm started in an empty workspace with fresh model sessions. Both used Sol high, Luna xhigh, the same host checks, and independent grading. They implemented tensor completion, denoising, snapshot spectral imaging, and a command-line interface on small CPU fixtures.`,
    '',
    zh
      ? `**同等交付下，接入组用时少 ${timeSaved}，实测缓存估费低 ${observedSaved}，全未命中估费低 ${coldSaved}。**`
      : `**With the same delivered scope and score, the integrated arm took ${timeSaved} less time and cost an estimated ${observedSaved} less with reported cache usage, or ${coldSaved} less when all input was priced as uncached.**`,
    '',
    `![${zh ? 'CrewAI 冷启动对照，展示耗时、估费及主子模型用量' : 'CrewAI cold-start comparison of elapsed time, estimated cost, and usage by model role'}](bench/readme-figures/crewai-hlrtf.${locale}.png)`,
    '',
    zh ? '| 交接方式 | 正式交付 | 严格得分 | 耗时 | 模型调用 | 总 token | 实测缓存估费 | 全未命中估费 |'
      : '| Handoff | Formal stages | Strict score | Elapsed | Model calls | Total tokens | Observed estimate | All-miss estimate |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows,
    '',
    zh
      ? `Sol 输入减少 **${solInputSaved}**，总 token 增加 **${moreTokens}**。Luna 多执行 ${leanlink.models.luna.calls - native.models.luna.calls} 次。宿主把 ${leanlink.hostOnlyRepairs} 次可确定的校验失败直接退回执行端，相关回合跳过 Sol 审核。两组 Sol 实际调用数均为 ${leanlink.models.sol.calls}。`
      : `Sol input fell **${solInputSaved}** and total tokens rose **${moreTokens}**. Luna made ${leanlink.models.luna.calls - native.models.luna.calls} additional calls. The host routed ${leanlink.hostOnlyRepairs} deterministic check failures back to the worker before review. Both arms made ${leanlink.models.sol.calls} Sol calls in total.`,
    '',
    zh
      ? `这是一次同等交付的配对。上一批接入组在快照阶段停机，只正式交付 ${earlier.leanlink.delivered}/${planned} 阶段。修订后的共用验收增加了测量一致性检查，数据账本保留两批结果。`
      : `This is one matched pair. The earlier integrated arm stopped during snapshot reconstruction after delivering ${earlier.leanlink.delivered}/${planned} stages. The revised shared gate checks consistency with the coded measurement, and the data file retains both batches.`,
    '',
    zh ? '[逐模型用量与停机记录](bench/readme-crewai-hlrtf-20261206.json) · [绘图脚本](bench/readme-crewai-hlrtf-figure.py)'
      : '[Per-model usage and stop record](bench/readme-crewai-hlrtf-20261206.json) · [Figure script](bench/readme-crewai-hlrtf-figure.py)',
    '',
  ];
}

function nativeLongSection(zh) {
  const architectures = zh ? { single: '单 Agent', upstream: '上游 SuperAgent', llsa: 'DSH-LLSA' }
    : { single: 'Single agent', upstream: 'Upstream SuperAgent', llsa: 'DSH-LLSA' };
  const task = zh ? { ppt: '从零制作 PPT', code: '跨文件代码修正' }
    : { ppt: 'PPT from scratch', code: 'Cross-file code repair' };
  const { pptLabelReplay, codeFirstPhase } = nativeLong.diagnostics;
  const rows = nativeLong.rows.map(row => {
    const grade = row.task === 'ppt' ? `${row.finalScore}/${row.finalPossible}`
      : `${row.stages.reduce((sum, stage) => sum + stage.score, 0)}/${row.plannedStages * row.finalPossible}`;
    const fee = row.physicalCalls > row.unmeteredCalls
      ? `${row.unmeteredCalls ? '≥' : ''}${money(row.observedUsd)}` : '—';
    return `| ${task[row.task]} | ${architectures[row.arm]} | ${grade} | ${row.acceptedStages}/${row.plannedStages} | ${elapsed(row.elapsedSeconds, zh)} | ${row.physicalCalls} | ${fee} |`;
  });
  return [
    zh ? '### 原生长任务 · PPT 制作与代码修正' : '### Native long tasks · Slide creation and code repair',
    '',
    zh
      ? 'PPT 从空目录制作五页可编辑演示文稿，再修订两次。代码任务从同一份四文件仓库起步，按三轮签署规则完成修复。两题各跑三组，每种架构一次。PPT 记最终产物分，代码记三轮独立检查累计分。'
      : 'The PPT task built a five-slide editable deck from scratch and revised it twice. The code task started from the same four-file repository and applied three signed policy releases. Each task ran once per architecture. Slide scores grade the final artifact, and code scores sum independent checks across the three stages.',
    '',
    zh ? '| 任务 | 架构 | 得分 | 正式交付 | 耗时 | 调用数 | 实测估费 |'
      : '| Task | Architecture | Score | Formal stages | Elapsed | Calls | Observed estimate |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...rows,
    '',
    zh
      ? `PPT 的高分成品来自单 Agent，上游最后一版未生成可打开的 PPTX，LLSA 停在首轮。首轮诊断只改副本中的分类标签，评分由 ${pptLabelReplay.beforeScore}/${pptLabelReplay.possible} 升到 ${pptLabelReplay.afterScore}/${pptLabelReplay.possible}，用量为 ${pptLabelReplay.modelRequests} 次调用。代码三组交付质量相同，LLSA 本轮花费和耗时最高。其首轮早已通过 ${codeFirstPhase.score}/${codeFirstPhase.possible} 项隐藏检查，最终验收的是同一份文件。`
      : `The single agent delivered the highest-scoring PPT. The upstream final build produced no openable PPTX, and the LLSA arm stopped in the first stage. A diagnostic copy changed category labels only and rose from ${pptLabelReplay.beforeScore}/${pptLabelReplay.possible} to ${pptLabelReplay.afterScore}/${pptLabelReplay.possible} with ${pptLabelReplay.modelRequests} model calls. In code repair, all arms delivered the same quality, and LLSA had the highest cost and longest time. Its first-stage artifact already passed ${codeFirstPhase.score}/${codeFirstPhase.possible} hidden checks before the same file was accepted.`,
    '',
    zh ? '[逐阶段验收与按模型计量](bench/readme-long-production-20261206.json)'
      : '[Stage checks and per-model usage](bench/readme-long-production-20261206.json)',
    '',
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
    ...interopSection(zh, locale),
    ...crewaiColdStartSection(zh, locale),
    ...nativeLongSection(zh),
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
  // The full historical report belongs with its source data. Keep both
  // localized landing pages and their charts checked against the same ledger.
  const file = new URL(`../bench/experiments.${locale}.md`, import.meta.url);
  const header = zh
    ? '# 2026 年 12 月实验记录\n\n[返回项目首页](../README.md) · [English](experiments.en.md)\n\n各表使用当次实验的版本、费率和预算。先比较同一任务的交付和得分，再比较用量和估费。'
    : '# December 2026 experiments\n\n[Project overview](../README.en.md) · [中文](experiments.zh.md)\n\nVersions, prices and budgets are specific to each study. Compare delivery and scores within each task before comparing usage or estimates.';
  const updated = header + '\n\n' + report.replaceAll('](bench/', '](').replace(/^### /gm, '## ').replace(/^#### /gm, '### ') + '\n';
  if (process.argv.includes('--check')) {
    if (readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== updated) throw new Error(`Benchmark section in ${file.pathname} is out of date. Run npm run bench.`);
  } else {
    writeFileSync(file, updated);
  }
  renderOverview(interop, locale, process.argv.includes('--check'));
}
