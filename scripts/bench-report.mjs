import { readFileSync, writeFileSync } from 'node:fs';

const read = url => JSON.parse(readFileSync(new URL(url, import.meta.url), 'utf8'));
const { rows } = read('../bench/results.json');
const { source, nativeRuns, externalLongPairs } = read('../bench/comparison.json');
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
const money = value => '$' + value.toFixed(5);
const pct = ratio => (ratio * 100).toFixed(2) + '%';
const delta = (before, after) => (after > before ? '+' : '') + pct(after / before - 1);
const score = rows => `${sum(rows, 'strictScore')}/${sum(rows, 'possible')}`;

const native = ['single', 'stock', 'llsa'].map(arm => {
  const short = nativeRuns.filter(row => row.arm === arm && row.length === 'short');
  const long = nativeRuns.filter(row => row.arm === arm && row.length === 'long');
  return {
    shortCost: sum(short, 'observedCacheUsd'), coldCost: sum(short, 'allInputMissUsd'),
    shortScore: score(short), longScore: score(long), unmeteredCalls: sum(short, 'unmeteredCalls'),
  };
});
const tax = (row, digits = 2) => (row.shortCost / native[0].shortCost).toFixed(digits) + '×';
const external = ['baseline', 'candidate'].map(arm => externalLongPairs.map(pair => pair[arm]));
const comparison = (label, key, fmt = String) => {
  const [before, after] = external.map(group => sum(group, key));
  return `| ${label} | ${fmt(before)} | ${fmt(after)} | ${delta(before, after)} |`;
};
const tableRows = rows.map(row => `| ${row.fixture} | ${row.tokenizer} | ${row.codec} | ${row.baselineTokens} | ${row.selectedTokens} | ${pct(row.savingsTokens / row.baselineTokens)} | ${row.codecWithoutQualityEvidence} |`);
const sourceLink = `[${source.date}](${source.publishedSummary})`;
const start = '<!-- bench:start -->';
const end = '<!-- bench:end -->';

for (const zh of [true, false]) {
  const labels = zh ? ['单 Agent（基准）', '原版 SuperAgent', 'DSH-LLSA（文件模式）'] : ['Single agent (baseline)', 'Upstream SuperAgent', 'DSH-LLSA (file mode)'];
  const nativeRows = native.map((row, i) => {
    const lower = row.unmeteredCalls ? '≥' : '';
    return `| ${labels[i]} | ${lower}${money(row.shortCost)} | ${lower}${tax(row)} | ${lower}${money(row.coldCost)} | ${row.longScore} |`;
  });
  const report = [
    start,
    zh
      ? `**在同一批短题中，协作税从约 ${tax(native[1], 1)} 降至 ${tax(native[2], 1)}。** 协作税 = 多智能体总费用 ÷ 同等单 Agent 费用。原版只计入已知费用，因此其倍数为下界。`
      : `**On the matched short tasks, the coordination tax fell from about ${tax(native[1], 1)} to ${tax(native[2], 1)}.** Coordination tax = total multi-agent cost ÷ cost of the matched single-agent run. The upstream multiple is a lower bound because it includes only known charges.`,
    '',
    zh ? '| 架构 | 短任务估费（实测缓存） | 协作税 | 短任务估费（全未命中） | 长任务严格得分 |' : '| Architecture | Short-task estimate (observed cache) | Coordination tax | Short-task estimate (all misses) | Long-task strict score |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...nativeRows,
    '',
    zh
      ? `三组短题严格得分均为 ${native[0].shortScore}。原版短题缺 ${native[1].unmeteredCalls} 条用量回执。费用以美元按报告固定费率估算，全未命中列用同一批已知调用，把缓存输入全部按未命中计价。长题严格得分要求答案和出处同时通过。来源为 ${sourceLink} 的运行记录，汇总见 [对照数据](bench/comparison.json)。`
      : `Each arm scored ${native[0].shortScore} on the short tasks. Upstream was missing ${native[1].unmeteredCalls} usage receipt. Both USD columns apply the study's fixed rates to known usage, with cached input repriced as misses in the all-miss column. Long-task strict credit requires both a correct answer and a correct citation. See the ${sourceLink} run summary and [comparison data](bench/comparison.json).`,
    '',
    zh ? '### 编码压缩 · 同样内容的输入 token' : '### Encoding · input tokens for the same content',
    '',
    zh
      ? '分母为同一输入的普通 JSON token，紧凑表示包含解码指令 token。离线测试使用合成质量门控，展示编码潜力。最后一列是不提供质量证据时生产选择器的结果。'
      : 'The denominator is the same payload as plain JSON. Encoded counts include decoding instructions. An offline synthetic quality gate exposes potential savings. The last column shows the production selector without quality evidence.',
    '',
    '<details>',
    zh ? `<summary>查看全部 ${rows.length} 条可复跑测量</summary>` : `<summary>Show all ${rows.length} reproducible measurements</summary>`,
    '',
    zh ? '| 夹具 | 分词器 | 选中编码 | JSON token | 编码后 token | 降幅 | 无证据时 |' : '| Fixture | Tokenizer | Codec | JSON tokens | Encoded tokens | Reduction | Without evidence |',
    '| --- | --- | --- | ---: | ---: | ---: | --- |',
    ...tableRows,
    '',
    '</details>',
    '',
    zh ? '### 引用化交接 · 跨跳字节与总费用' : '### Reference handoff · wire bytes and total cost',
    '',
    zh
      ? `这组为 LangGraph、AutoGen 和 CrewAI 的 ${externalLongPairs.length} 对长任务运行。每一行按原样交接组的对应合计作分母。交接字节仅统计应用层传输，费用列覆盖整组已计量模型调用。`
      : `These ${externalLongPairs.length} matched long-task pairs cover LangGraph, AutoGen, and CrewAI. Each change uses the corresponding inline-handoff total as its denominator. Wire bytes measure application handoffs. Cost estimates cover all metered model calls in the group.`,
    '',
    zh ? '| 指标 | 原样交接 | 引用化交接 | 变化 |' : '| Metric | Inline handoff | Reference handoff | Change |',
    '| --- | ---: | ---: | ---: |',
    comparison(zh ? '交接字节' : 'Handoff bytes', 'handoffBytes'),
    comparison(zh ? '模型总 token' : 'Total model tokens', 'modelTokens'),
    comparison(zh ? '总估费（实测缓存）' : 'Total estimate (observed cache)', 'observedCacheUsd', money),
    comparison(zh ? '总估费（全未命中）' : 'Total estimate (all misses)', 'allInputMissUsd', money),
    '',
    zh
      ? `严格得分为 ${score(external[0])} → ${score(external[1])}。费用是回执估算。原始汇总见 [实验记录](bench/comparison.json)，离线编码结果见 [bench/results.json](bench/results.json)。`
      : `Strict score was ${score(external[0])} → ${score(external[1])}. Costs are usage-based estimates. See the [run aggregates](bench/comparison.json) and [offline encoding results](bench/results.json).`,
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
