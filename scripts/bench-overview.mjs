import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const number = n => n.toLocaleString('en-US');
const usd = n => '$' + n.toFixed(5);
const saved = (before, after) => ((1 - after / before) * 100).toFixed(2) + '%';
const sum = xs => xs.reduce((a, b) => a + b, 0);

function total(data, rows, arm) {
  const result = { bytes: 0, tokens: 0, cost: 0, cold: 0, score: 0, possible: 0, rounds: 0, calls: 0 };
  for (const row of rows) {
    const run = row[arm];
    assert.equal(run.passedRounds, run.plannedRounds);
    assert.equal(run.plannedRounds, data.source.limits.revisionRounds);
    assert.equal(run.strictChecksPassed, run.strictChecksTotal);
    result.score += run.strictChecksPassed;
    result.possible += run.strictChecksTotal;
    result.rounds += run.passedRounds;
    for (const role of ['sol', 'luna']) {
      const m = run[role], rate = data.source.rates[role];
      assert.equal(m.started, m.metered);
      assert.ok(m.cached >= 0 && m.cached <= m.input);
      const cold = (m.input * rate.input + m.output * rate.output) / 1e6;
      const cost = cold - m.cached * (rate.input - rate.cachedInput) / 1e6;
      assert.ok(Math.abs(m.usd - cost) < 1e-9 && Math.abs(m.allMissUsd - cold) < 1e-9);
      result.cost += cost;
      result.cold += cold;
      result.tokens += m.input + m.output;
      result.bytes += m.wireBytes;
      result.calls += m.metered;
    }
  }
  return result;
}

// One six-round series, identical worker prompts in all three hosts. Do not
// add the coordinator text or count the same template three times.
function chart(data, zh) {
  const values = ['native', 'leanlink'].map(arm => {
    const row = data.workerRequestEquality.web[arm];
    assert.ok(row.matchedWorkerInputsAcrossFrameworks);
    const bytes = row.workerSubmittedTextBytesByRound;
    assert.equal(bytes.length, 6);
    for (const r of data.rows.filter(r => r.task === 'web')) assert.equal(sum(bytes), r[arm].luna.wireBytes);
    return bytes;
  });
  const [base, lean] = values.map(sum);
  const title = zh ? '网页修订 · 每轮发给执行 Agent 的字节数' : 'Web revisions · bytes sent to the worker';
  const colors = ['#566886', '#008477'];
  const bar = (n, x, arm) => {
    const h = 114 * n / 16000, y = 211 - h;
    return `<rect x="${x-16}" y="${y.toFixed(2)}" width="32" height="${h.toFixed(2)}" fill="${colors[arm]}"/>
<text x="${x}" y="${(y-9).toFixed(2)}" font-size="15" font-weight="600" fill="${colors[arm]}">${number(n)}</text>`;
  };
  const groups = values[0].map((n, i) => {
    const x = 74 + 116*i;
    return `${bar(n, x-28, 0)}
${bar(values[1][i], x+28, 1)}
<text x="${x}" y="239" fill="#435269" font-size="16">${zh ? '第 '+(i+1)+' 轮' : 'Round '+(i+1)}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 984 264" width="984" height="264" role="img" aria-labelledby="title desc">
<title id="title">${title}</title>
<desc id="desc">${number(base)} → ${number(lean)} UTF-8 bytes</desc>
<rect width="984" height="264" rx="14" fill="#f4f7fb"/>
<path d="M720 0h250q14 0 14 14v236q0 14-14 14H720Z" fill="#0c3441"/>
<g font-family="Segoe UI, Arial, Microsoft YaHei, sans-serif">
<text x="24" y="37" font-size="20" fill="#142841" font-weight="700">${title}</text>
<g font-size="16" fill="#30425e">
<rect x="504" y="24" width="13" height="13" rx="2" fill="${colors[0]}"/>
<text x="524" y="37">${zh ? '原生' : 'Native'}</text>
<rect x="600" y="24" width="13" height="13" rx="2" fill="${colors[1]}"/>
<text x="620" y="37">LeanLink</text></g>
<path d="M22 211.5H698M22 56H698" stroke="#ccd6e4"/>
<g text-anchor="middle">
${groups.join('\n')}
<text x="852" y="60" fill="#e4f2f6" font-weight="600" font-size="19">${zh ? '六轮交接正文' : 'Six rounds combined'}</text>
<text x="852" y="129" fill="#6de9c9" font-weight="700" font-size="51">−${saved(base, lean)}</text>
<text x="852" y="179" fill="#fff" font-size="23" font-weight="600">${number(base)} → ${number(lean)}</text>
<text x="852" y="211" fill="#bdd6df" font-size="16">${zh ? 'UTF-8 字节' : 'UTF-8 bytes'}</text>
</g></g>
</svg>
`;
}

function overview(data, zh) {
  const tasks = [['web','互动网页','Web page'], ['ppt','演示文稿','Slide deck'], ['code','代码修复','Code fix']];
  const pair = rows => ['native','leanlink'].map(arm => total(data, rows, arm));
  const [a,b] = pair(data.rows);
  assert.equal(a.calls+b.calls, data.auditedPhysicalTurns);
  assert.deepEqual([a.calls,a.score,a.rounds], [b.calls,b.score,b.rounds]);
  assert.deepEqual([a.calls,a.score,a.rounds], [108,612,54]);
  const line = (task,x,y,bold=false) => {
    assert.equal(x.possible, y.possible);
    const cells = [task, `${x.score}/${x.possible}`, `${number(x.tokens)} → ${number(y.tokens)}`,
      '−'+saved(x.tokens,y.tokens), `${usd(x.cost)} → ${usd(y.cost)}`, '−'+saved(x.cost,y.cost)];
    return '| ' + cells.map(cell => bold ? '**'+cell+'**' : cell).join(' | ') + ' |';
  };
  return [
    '<!-- bench:start -->',
    zh ? `**9 组修订对照，两边均通过 ${a.score} 项检查。LeanLink 少用 ${saved(a.tokens,b.tokens)} 的 Token，估费降低 ${saved(a.cost,b.cost)}。**`
       : `**Across nine revision pairs, both workflows passed all ${a.score} checks. LeanLink used ${saved(a.tokens,b.tokens)} fewer tokens and cut estimated cost by ${saved(a.cost,b.cost)}.**`,
    '',
    zh ? `LangGraph、CrewAI、AutoGen 分别完成网页、演示文稿和代码三类任务。每对从同一份已验收首稿开始，连续修改 6 轮。两组各调用模型 ${a.calls} 次，各完成 ${a.rounds}/${a.rounds} 轮。`
       : `LangGraph, CrewAI and AutoGen each handled web, presentation and code revisions. Each pair started from the same approved draft and ran six revisions. Each workflow made ${a.calls} model calls and completed ${a.rounds}/${a.rounds} rounds.`,
    '',
    zh ? '| 任务 | 两边各通过 | 总 Token，原生 → LeanLink | 减少 | 估费，原生 → LeanLink | 减少 |'
       : '| Task | Checks per arm | Tokens, native → LeanLink | Change | Est. USD, native → LeanLink | Change |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...tasks.map(([id,cn,en]) => {
      const rows = data.rows.filter(r => r.task === id);
      assert.deepEqual(rows.map(r => r.framework).sort(), ['autogen','crewai','langgraph']);
      return line(zh ? cn : en,...pair(rows));
    }),
    line(zh ? '合计' : 'Total',a,b,true),
    '',
    zh ? `两种模型合计提交正文从 ${number(a.bytes)} 降到 ${number(b.bytes)} 字节，减少 **${saved(a.bytes,b.bytes)}**。按实验费率将全部输入改按未命中计价，估费仍低 **${saved(a.cold,b.cold)}**。仅统计修订阶段，首稿另计。`
       : `Across both models, submitted text fell from ${number(a.bytes)} to ${number(b.bytes)} bytes (**−${saved(a.bytes,b.bytes)}**). Pricing every input token as a cache miss still cut estimated cost by **${saved(a.cold,b.cold)}**. These figures exclude the shared draft.`,
    '<!-- bench:end -->',
  ].join('\n');
}

export function renderOverview(data, locale, check) {
  const zh = locale === 'zh';
  const readme = new URL(zh ? '../README.md' : '../README.en.md', import.meta.url);
  const image = new URL('../docs/readme/handoffs.'+locale+'.svg', import.meta.url);
  const load = file => readFileSync(file,'utf8').replaceAll('\r\n','\n');
  const original = load(readme);
  const block = /<!-- bench:start -->[\s\S]*?<!-- bench:end -->/gu;
  assert.equal([...original.matchAll(block)].length,1,'Expected one results table in '+readme.pathname);
  for (const [path, out] of [[readme,original.replace(block,()=>overview(data,zh))],[image,chart(data,zh)]]) {
    if (check) assert.ok(load(path)===out,'Run npm run bench to update '+path.pathname);
    else writeFileSync(path,out);
  }
}
