# LeanLink for Codex

[English](README.en.md)

在 Codex 中使用 **LeanLink** 记录多 Agent 的分支结果、验收和原始证据。子 Agent 的结论按引用保存，之后可以取回当时的原文核对。

## 安装

已有 Codex 独立预览包时，解压后在包含 `package` 的目录执行以下两行。已经注册同名市场的用户请先核对市场来源，避免改动其他版本。

```sh
codex plugin marketplace add ./package
codex plugin add leanlink-codex@dsh-llsa-codex
```

安装后新开 Codex 对话，选 LeanLink，输入“只用主 Agent 核对以下内容，核对后一次留档”，再贴材料。要两人分别复核时，请明确说明分工。Windows 也可以直接打开预览包内的 `package/LeanLink.cmd`，使用本机已登录的 Codex。文本菜单和聊天的工单入口分开。

| 想做的事 | Windows 快捷入口 |
| --- | --- |
| 第一次试用 | 输入 `?` 看示例。按回车进入自动模式，粘贴题面，另起一行输入 `/run` 看预计调用次数 |
| 检查代码环境 | 选 `9`，用内置探针分别验证 Node.js 和 Python 的 Windows MXC 隔离，不读取项目、不调用模型。若在受限终端内失败，请从桌面直接打开 `LeanLink.cmd` 再检查 |
| 读取文件 | 选 `8`，粘贴本机 UTF-8 文件绝对路径，可带引号。输入一行要求，或直接回车沿用文件中的问题 |
| 确认预览 | 输入 `/confirm`。两份都需新审时可用 `/serial` 确认串行执行。其他输入取消。已有同一工单时直接取回 |
| 找回结果 | 选 `7` 查看当前工作区最近 10 个文本工单和历史用量，输入编号看详情，留空退出。输入 `r1` 预览第 1 项能否补缺，确认前不会补做 |

文件支持 txt、md、csv、log 和 json，按纯文本读取，正文里的命令不会操作菜单。确认后会发送整份正文和附加要求，合计最多 24,000 个 UTF-8 字节。文件开头的 BOM 会移除，换行和空格保留，文本有变化时可能成为新工单。历史用量只统计能核实的部分，旧回执可能缺少时间。

### 从源码安装

近期 Codex 实测包含尚未发布的本地改动，已发布的 0.4.2 包可能缺少这些功能。请以实际安装版本为准。开发者装好构建依赖后可用 `node scripts/pack-codex-candidate.mjs 0.4.3-integrated.17 --verified` 单独构建预览包。该选项检查 Git 中的 Codex 源码和构建输入，脏文件和遗漏文件会阻止构建，结果记录提交号和 SHA-256。建议在独立干净检出中重建并核对摘要。省略该选项可做开发试打包。已有同版本产物时请使用新的版本号。

需要 Node.js 24.11+ 和支持本地插件的 Codex。确认终端可以运行 `node` 和 `codex`。下载 DSH-LLSA 仓库源码后，在仓库根目录构建并注册本机插件市场。

```sh
node scripts/build-codex-marketplace.mjs
codex plugin marketplace add ./artifacts/codex-marketplace
codex plugin add leanlink-codex@dsh-llsa-codex
```

注册市场后，也可以在 Codex 桌面端的插件目录选择 **DSH-LLSA Codex**，安装 **LeanLink for Codex**。要使用归档工具，在新会话的 `$` 技能菜单中选择 **leanlink-codex:leanlink**。

## 修复小型项目的代码

大型仓库也可以指定少量文件。请从项目根目录选择相对路径，执行时只复制选定的文件。仅支持受限运行时可加载的 Python 或 .mjs 模块。原版基线会检查公开测试和所选本地测试，测试本身的语法错误会阻止生成。菜单会核对预览时的任务、文件角色和本地测试摘要。命令行分步操作可将上一步的 `input` 作为 `--expected-input` 传给下一步。升级后请重新预览获取新摘要。

菜单预览和命令行 `--action preview` 都只核对材料，不启动 MXC，也不调用模型。首次 `/run` 会在隔离环境中复现错误。每个达到 1,536 个 UTF-8 字节的目标文件以及 `/repair` 中的所有目标都使用局部替换，每个文件至多八处。其余短文件仍返回全文。片段必须唯一匹配且互不重叠，遇到歧义就停止，不自动付费重试。模型仍读取选定的完整材料。菜单会展示还原后的完整候选，内容不变时不重复打印。

同一打开的工单可短时复用原版的普通测试失败记录。生成前限 30 秒，候选生成后首次验证限 120 秒，各限一次。文件、验收条件或运行环境变化会使记录失效。通过、超时和环境错误不复用。每次操作最多并行运行两个隔离测试进程。`/apply` 会重新测试原版、候选及多文件逐项撤回的结果。

在支持 MXC 的 Windows 桌面直接打开 [LeanLink.cmd](ui/LeanLink.cmd)，选 `4`。输入项目绝对路径、要修改的文件、测试文件、只读依赖和需求。文件填相对路径，多项用 `|` 分开。测试栏可填 `public.mjs|regression.mjs`，第一份为公开测试，后续最多四份只在本地运行。需求、目标、只读依赖和公开测试会发送给模型。不要把本地验收文件另列为依赖。测试需能复现原错误，失败时抛错，成功时最后单独输出 `PASS`。

1. 检查文件清单和大小，确认原项目可信后输入 `/run`。先检查目录、运行时和原版测试。原版已通过或运行环境受阻时停止。成功复现后使用本机已登录的 Codex 生成一次，发送所选源码、测试和需求。
2. 阅读完整候选代码。确认可信且处于受限环境后，输入 `/check` 运行原版和候选测试。失败时不覆盖原文件。可用 `/repair` 再付费修复一次，会发送当前候选、测试、原需求和失败类型。没有自动付费重试。
3. 对多个目标，程序会逐个撤回一份修改并复测。撤回后仍能通过的文件缺少测试证据，程序会阻止写回。使用 `/test` 或命令行 `--action verify --acceptance regression.mjs` 添加独立业务测试，复用现有候选，不增加付费回合。已经绑定的本地测试不能悄悄换掉或移除。重新打开时需提供原来的测试路径。旧版的有限覆盖写回选项已移除。
4. 证据齐全时输入 `/apply` 再测并写回。测试、只读文件或源码变动时停止。普通写入异常时尝试回滚，断电或强杀进程仍可能留下部分改动。请使用有版本管理的项目。其他输入退出，按原参数重新打开可取回候选。

编程入口强制要求 [Windows MXC](https://learn.chatgpt.com/docs/windows/windows-sandbox)。每次执行先在独立进程核验临时目录外的读写被拒绝，权限配置禁止联网，仅开放最小系统路径、运行时和当前测试副本的读取。隔离不支持、无法确认或嵌套启动失败时会停止。没有裸进程降级路径。其他平台仍可使用文本复核。仅用于受信任的项目和已审阅代码。支持 Node 24 的本地 ES 模块、内置 assert、buffer，或 Python 3.10+ 的有限标准库与内存 SQLite。测试和源码同一种语言，1 至 8 个修改目标、最多 16 个只读文件，目标都需有变化。请求编码后最多 32,768 字节，更新后材料含验收最多 65,536 字节。隔离启动和执行分别计时，默认 20 秒和 7.5 秒，输出上限 32 KiB。Python 没有额外内存硬上限。测试通过只代表所选断言通过。

插件目录的 `node ui/code.mjs --help` 可查看命令行。默认 `probe` 只检查可读写性和固定运行时探针。`--action baseline` 执行原项目，`generate` 只付费生成一次，不执行项目代码。`show` 查看待审代码，核对后用 `--candidate` 传它的完整指纹，再选 `verify`、`repair` 或 `apply`。相同工单复用记录，另指定 `--run` 可能重新计费。工单和候选代码存入本机归档库的独立表，项目移动后可用 `node ui/code.mjs --history 工单编号` 查询回执。此流程不提供任意命令执行工具，也不会自动接管普通聊天。

## 控制文本复核用量

在 Windows 双击 [LeanLink.cmd](ui/LeanLink.cmd)。选 `1`，粘贴问题和材料，另起一行输入 `/run` 再按回车。单人复核最多发起一个 Codex 回合。选 `2` 会并行分审两段，再汇总一次。以下文本可用两种模式试用。

选 `5` 可自动分流。`/run` 先离线显示选择理由和预计新增调用上限，需要付费时再输入 `/confirm`。有匹配工单时优先取回。两段要各有至少 5 行不同内容，每段去重后至少 80 个字母、汉字或数字，两段不重复且预算够，才推荐双人。请保证每段能独立理解。长度只能粗估工作量。明确单人和双人仍选 `1` 或 `2`。命令行用 `node leanlink/quick.mjs --auto --preview --file task.txt` 查看计划。去掉 `--preview` 即授权按计划执行，最多三回合。`--max-turns 1` 可限制为最多一次新调用，`0` 只取回执。

并行模式在第一名的请求获接收后启动第二名。已发出的两次请求可能都计费。可用 `--pair --serial` 串行分审，第一项不完整时仍可提前停止。双人命令行还支持 `--pair --count 12`，要求两段各给 12 个整数和简短依据，接受独占行的 `【a】`、`【b】` 或 `[[a]]`、`[[b]]`。仅显式双人可用后者。相同正文改动 count 会形成不同任务。

聊天中的 `leanlink_consult` 支持分支独立指定 `count`（1 至 256）。整数个数、类型或依据不合规时拒收，保留已知用量，不自动重试。结构通过仍须复核业务含义。使用 `compact:true` 精简主对话中的调用回执，保留证据、引用、失败、复用和总用量。完整线程信息保存在本地，原请求改用 `compact:false` 可取回完整回执。用 `serial:true` 可关闭并行。默认仍须明确要求双人，自动模式不会因粘贴材料自行开启。

```text
请逐项判定并汇总，保留编号和正确值。
【amount】
00019 原价 2400 分，退款 5.01 元。提交值 18.99 元是否正确？
【flag】
00028 的 approved=false。提交结论为「已批准」，是否正确？
```

双人模式必须写两个独占一行的分段标记，每段都要包含独立的问题和材料。分审只看各自段落，汇总可以看全文。单人可不分段。使用本机已登录的 Codex 账号，固定 GPT-6.2 Sol、中等推理，消耗该账号额度。文本会发给 Codex，原文、回执和用量保存在本机。无联网检索、项目文件访问或工具执行。最多 24,000 个 UTF-8 字节，分审结果过长或汇总材料超限会停止。回合数限制不保证固定金额。

也可在插件目录运行 `node leanlink/quick.mjs --file task.txt`，加 `--pair` 开启双人，省略文件则读标准输入。默认工作区为 `quick`，已绑定工作区时沿用绑定值。相同工作区、模式和原文默认复用工单，换行、空格或另设 `--run` 会改变匹配。中断、失败或用量不明也不会自动重付。先按工作区和工单号查看原记录，确认需要重新付费后再用新工单号。回执的 `newTurns` 是本次发起的回合数，`calls` 是原任务用量。查看每项判定，完成复核可能包含退回。

双人模式验收的是两份分审答案。汇总者要退回某项时，必须摘录相应分段的原文。无法匹配原文时不提交验收，双方有分歧时不发布总结果。引用匹配只验证出处，不能证明推理无误。单人复核原始主张时，正确退回错误主张也可以完成任务。

## 接入已有双人复核流程

把插件中的 leanlink 目录加入 Python 导入路径。需要 Python 3.10 以上和 Node.js 24.11 以上。[Python 接口](leanlink/pair_flow.py)和 [Node.js 入口](leanlink/flow.mjs)通过本机已登录的 Codex 执行双人文本分审。可以作为现有异步工作流中的一个步骤。下面的预览不会调用模型。

```python
from pair_flow import PairFlow

async def preview():
    async with PairFlow("orders-v1") as flow:
        return await flow.preview(dict(
            summary="按需求减供应计算缺货量，最低为零",
            shared="只加总已确认记录",
            left="核算供应量\n已确认 12 件", right="核算需求量\n已确认 15 件"))
```

Windows 受限环境中，如果 `asyncio.run()` 在进入协程前卡住，可以直接使用同步入口。预览只访问本地存档，无需事件循环。两个入口使用相同的预算和回执，`SyncPairFlow.dispatch` 接受同步的 `native` 回调。

```python
from pair_flow import SyncPairFlow

task = dict(summary="计算缺货量", left="确认供应 12 件", right="确认需求 15 件")
with SyncPairFlow("orders-v1") as flow:
    plan = flow.preview(task)
    print(plan["plannedTurns"])
```

异步入口确认预览后可执行 `await flow.run(task, expected=plan, max_turns=plan["plannedTurns"])`。仅在 `deliverable` 为真时使用 `final`。同权限、同类任务使用稳定的工作区 ID。影响分审的规则写到 `shared`，变更后两侧都重新计算。只有汇总方式写在 `summary`，修改后可复用两侧。自动选择格式时，两个估算共享一次本地只读快照。提交模型请求前会再次核对绑定的分组数据和复用来源，变更后停止派工。

**离线估算与自动分流**　当宿主可以用相同模型、一次调用完成同一目标时，先比较单人和双人审核的预计 Token。预览根据材料大小、可复用证据和本地历史回执估算输入与输出，首次使用时采用默认估值。估值不能代替实际账单或质量判断。

```python
async with PairFlow("orders-v1") as flow:
    plan = await flow.estimate(task, recurring=True, max_turns=3)
    print(plan["cost"])  # solo、managed、route、reason、samples
    # 已获授权后，可由宿主提供单次调用的异步函数 original_job
    answer = await flow.dispatch(task, native=original_job, recurring=True,
                                 auto_cost=True, max_turns=3)
```

Node 用 `flow.estimate(task, {recurring: true, maxTurns: 3})` 和 `autoCost: true`。需要双人独立审核时指定 `require_pair=True`（Node 为 `requirePair: true`）。强制归档或独立审核时，预算不足会停止。自动分流需要显式启用。默认由宿主按原规则调度，宿主负责管理原生回调的费用和权限。

**结构化分审（可选）**　任务参数 `structured=True`（Node 为 `structured: true`）或命令行 `--pair --structured`。每侧的 `answer` 必须包含所需事实、单位、顺序和引用。本地存档保留完整 `check`。主审会收到答案、未逐行重复的核算依据和全部 `exceptions`。旧版分审没有核验这些依据，改动任务后需重新预览。相同工单只回放原回执。主审核查事实和例外，最终交付遵循用户指定格式。回执中 `communication` 记录候选答案传输前后的字节数。该选项不能和定长向量 `count` 同用。短任务的结构字段可能增加总开销。只在需要可查依据或重复使用的场景启用。

**自动选择通信格式**　把双分支任务的 `structured` 设为 `"auto"`，在 `flow.preview` 或 `flow.estimate` 的 `format` 字段查看选择及两种开销估算。两种格式都有回执时优先使用仍有效且已通过的结果。若两份已通过的最终答案不同，自动模式以 `OP_CONFLICT` 停止，查看历史后可明确指定 `true` 或 `false`。未完成的工单不会因切换格式而自动重发。没有可复用记录时按本地估算选择，估算相同则用普通文本。定长向量保留原协议，历史成本按向量长度单独统计。需要逐项核查依据时仍应显式选 `true`。此选项只决定通信格式，独立审核人数由宿主控制。

**按组更新表格（Node）**　仅适用于基于合计和行数的任务。宿主先统一单位、去重并处理版本、状态和映射。以下示例在内存中维护一个以分为单位的明细表。

```js
import {createPairFlow, createRowTotals} from './leanlink/flow.mjs'
const flow = createPairFlow({workspace:'stores'})
const table = createRowTotals([
  {id:'T1', group:'A', amount:1200},
  {id:'T2', group:'B', amount:900}
])
const task = {
  summary:'比较两店净额，给出差额', shared:'单位为分',
  left:table.branch('A 店净额', ['A']), right:table.branch('B 店净额', ['B']),
  incremental:true, structured:'auto'
}
table.apply({upsert:[{id:'T1', group:'A', amount:1100}]})
const plan = flow.preview(task)
flow.close()
```

`table.branch()` 在本地绑定指定分组。修改数据后可复用同一个任务对象，执行前需重新预览。若所选组的合计或行数在执行期间改变，后续尚未派发的调用会停止，旧答案不会交付。已启动的调用仍可能计费。未选中的组不影响结果。原生回调会收到当次解析好的任务快照。绑定仅适用于同一 Node 进程，不能序列化。需要固定文本或跨进程传输时使用 `table.brief()`，改表后重新生成文本。

用 `remove:['T2']` 删除行。按唯一 ID 更新，只触及变更行的新旧分组。金额和小计须是安全整数。组名、总额和行数相同的快照可复用，行 ID 和原始明细留在宿主。涉及全局排名、跨组筛选时省略分组参数以提供全部小计。需要追查单笔交易时请传入原始明细。

**增量审核（可选）**　当两侧能独立核算、汇总只依赖各自的完整答案时，给任务加 `incremental=True`（Node 用 `incremental: true`）。首次仍读全文。修订时，主审收到新目标、共同规则、全部答案，以及新算分支的原始材料。已验收的重复材料可以省略。主审仍须核查新目标、跨分支约束和总计。材料过短或无法缩减时保留全文。

```python
# 使用上次的 task 和同一工作区。以下预览都不调用模型。
revision = dict(task, summary="按门店列出缺货量，降序排列", incremental=True)
plan = await flow.preview(revision)
# 追查供应明细时要求主审重读左侧原文，仍可复用左侧核算答案。
detail = dict(revision, summary="列出缺货量，并核对供应单号", requireSource="L")
detail_plan = await flow.preview(detail)
```

命令行可用 `node leanlink/quick.mjs --pair --incremental --preview --file task.txt`。共同规则写入每个有关分段。加 `--require-source L` 可保留指定标题对应的原文。两侧都需重读时使用默认完整审核。两种审核模式的整单回执互相隔离，切换前应重新预览。回执的 `aggregation.mode` 和 `aggregation.omitted` 记录实际模式与省略原文的分支，`fullBytes`、`sentBytes` 只计主审材料字节。证据不足时不交付，不自动重试。若原审核失效，依赖该审核的旧结果仅供历史查询。

已获授权的工作流可用 `await flow.dispatch(task, native=原有异步函数, recurring=True, native_parallel=True, max_turns=3)`。参数由宿主设置，原生回调不带参数并自行管理预算。默认一次性任务、已有可靠缓存的任务（`verified_cache=True`）、需要重新审阅的任务（`fresh=True`）直接走原生路径，不启动 Node。原流程能并行时请声明 `native_parallel=True`，三回合预算下若仍需分审和汇总就保留原生路径，只在能跳过整轮分审时接管。原生回调不会自动写入 Quick 库。首次需留档时明确使用 `require_archive=True`，后续优先省用量时可设 `max_turns=2` 限制托管复核。托管任务失败不会切回原生重跑。每个实例串行处理托管任务，并发时为各工作进程保留独立实例。

经常修订同一份材料、允许本地留档且希望少用 Token 时，可以从首稿起持续开启 `require_archive=True`。仅设置 `recurring=True` 和 `native_parallel=True` 时，空库可能一直走原生并行，后续没有已验收结果可复用。下面的示例需要宿主已授权本次最多 3 次模型调用。

```python
async def revise(task, original_job):
    async with PairFlow("orders-v1", patient=True) as flow:
        return await flow.dispatch(
            task, native=original_job, recurring=True, native_parallel=True,
            require_archive=True, max_turns=3,
        )
```

遇到已受理但长时间没有输出的任务，可在 Python 的 `PairFlow` 或 `SyncPairFlow` 设置 `patient=True`，在 Node.js 的 `createPairFlow` 设置 `patient: true`，或在 Quick 命令行加 `--patient`。该模式取消较短的空闲截止，分审和主审每次最多等待 210 秒，含启动时间。显式指定的底层超时优先。等待不会增加调用预算，也不会自动重试。原生回调和宿主自己的超时仍由宿主管理。若回执显示已受理但用量未知，请保留工单核对，避免再次计费。

可在单机本地盘显式设置 `local_wal=True` 或 `CODEX_LEANLINK_LOCAL_WAL=1`，在支持的 SQLite 版本上启用 WAL 并保留 FULL 同步。模式切换会持久保存在该库中，网络共享目录请勿使用。有锁导致无法切换时保留原模式。复制存档前先关闭全部连接，或使用 SQLite 备份接口。

## 恢复分审或主审

用菜单 `6` 输入本地双人工单 ID，先查看原文摘要、已保留分支、缺失分支和预计调用次数。只有输入 `/confirm` 后才会补做缺少的一份，并单独汇总。最多新增两次模型调用，已经发出的旧请求仍可能收费。重开原工单不会自动补缺。Quick 需要明确的部分回执。保留侧可以是本单独立结果，也可以是仍能核验来源、版本、批准记录和正文的复用结果。聊天补缺仍要求保留侧由本单独立生成。没有确认回执、两侧均失败、保留侧已退回或验收有争议时不适用。

菜单 `6` 或 `7` 预览补缺后，输入 `/confirm` 使用默认等待时限，输入 `/confirm patient` 确认同一份计划并允许每次最多等待 210 秒。延长等待不会增加模型调用次数。

若两份分审都已完成，Quick 主审在提交前明确失败、超时或返回无效结果，预览核验通过后显示 `kind=main`。确认后只新增 1 次主审，重新检查完整证据。`mainSetup` 标明主审尚未提交，不计入原调用数。已受理的原请求可能仍计费，`recovery.previousKnownUsage` 和 `previousUsageUnknown` 保留已有记录。主审拒绝候选属于验收争议，不能用恢复绕过。

命令行预览用 `node leanlink/quick.mjs --resume 工单ID --preview`。确认后用 `node leanlink/quick.mjs --resume 工单ID --ticket 预览返回的ticket --max-turns N`。N 使用预览的 `plannedTurns`，恢复主审为 1，补一个分支和汇总为 2，读取已恢复的回执为 0。与原工单使用同一工作区。每个输入版本仅一次补缺机会，结果不明也不重复派工。原回执在本地存档。补缺回执的用量只计算本次新增调用。

聊天中的双人分审用原工作区和工单号调用 `leanlink_consult`，提供原 `inputVersion`、`resume:"preview"`、`maxNew:0`，无需重传正文或分支。明确授权补缺后将 `resume` 改为 `"confirm"`，传入预览的 `ticket` 和 `maxNew:1`。只发原来缺失的请求，主对话另计。已验收侧沿用原引用，仅验收尚未决定的引用。部分回执不能视为完整交付。

默认单个分审的总时限为 110 秒，接收请求后连续 80 秒没有进展也会停止。仅本回合的非空输出增量和首次完整答复可以重置空闲计时。若完成通知先于答案或用量到达，默认模式从首次完成通知起最多留 2 秒接收剩余消息，不会缩短原等待时间，也不能延长总时限。清理子进程时保留已核实的计量。MCP 工具超时为 230 秒，显式传入的总时限仍然有效。回执中的 `deadlineStage` 标明超时发生在启动、接收、推理、结束通知、计量或清理阶段。旧回执缺少这些信息时无法反推原因。精简回执中 `usage:null` 表示用量不完整，`knownUsage` 只覆盖有记录的分支。无法核实的请求不会自动重发。

## 只传变化的内容

双人模式 `2` 自动在当前工作区查找已验收、问题和材料逐字相同的分段。步骤名、模型和推理强度也须相同。原题的总要求只用于汇总，共用规则必须放进每个相关分段。修改一段时一般只需两次新回合，只改总要求时一般只需一次。默认汇总按新版全文验收。旧版整单回执仍可取回，分段索引从新版开始建立。

选 `3` 再粘贴修订后的完整题面，最多使用两个回合。没有可复用分段就直接停止。需要重新独立检查时用 `node leanlink/quick.mjs --pair --no-reuse --run 新的英文工单号 --file task.txt`。同一工单不重复付费。加 `--max-turns 0` 仅取原回执，`1` 允许重新汇总，`2` 还允许一名新审阅者。回执的 `reused` 提供来源，`calls` 只计原工单发起的回合。回合限制不等于积分上限。

在聊天工具中，修订可以用 `leanlink_submit` 的 `patches` 替代全文。传入当前 `expectedVersion` 和一至十二条 `{"before":"原文","after":"新文"}`，原文必须唯一且互不重叠。用 `leanlink_consult` 在同一工单上指定 `reuse:true` 才允许复用未改分审。保持分段边界、问题和共享规则明确。可传 `maxNew:0`、`1` 或 `2` 限制本次新审阅者数，主对话用量另计。

文本审阅进程关闭嵌套派工。针对本机支持的 GPT-6.2 Sol 工具目录，只在临时目录精简代码工具说明，保留模型名称、指令、推理和只读隔离。无法识别目录时保留默认工具配置。设置 `CODEX_LEANLINK_STANDARD_TOOLS=1` 可禁用临时目录精简。普通 Codex 主会话的工具保持原样。

## 在 Codex 聊天中复核

少量核算、布尔值或编号检查，推荐选用下面的提示，接着填写工作区、工单和题面。无需先配置团队。

> 请用 $leanlink-codex:leanlink 轻量复核，只用主 Agent，核对后一次留档。

明确要求双人文本分审时，技能优先调用 `leanlink_consult`，每个工单输入版本最多派两名审阅者。主对话独立验收，另计用量。工具可能需要 Codex 审批。无交互环境无法审批时可使用上面的文本入口。在 MCP 进程设置 `CODEX_LEANLINK_DISABLE_CONSULT=1` 可关闭此工具。需要读写项目、检索或原生 Agent 时用普通聊天，其总回合数由 Codex 控制。Windows 上若技能文件读取失败，在新对话的技能菜单明确选择 LeanLink，或使用已提供的 MCP 工具。

## 试一个多 Agent 任务

输入「配置团队」可选择两个子 Agent 的模型和推理强度。也可发送 `LeanLink 默认`。在 Codex 的 Hooks 设置中检查 LeanLink 的 `PostToolUse` 和 `UserPromptSubmit`，按对话保存及恢复设置需要这两个钩子。再次输入「配置团队」可改选，输入「退出 LeanLink」可结束本对话的协作模式。

简单串行任务由主 Agent 处理。独立分支只接收需要的材料、要求和工具名。明确指定的团队和任务分工优先。长证据由分支保存一次并返回引用，主 Agent 按需取证。

在 Codex 输入以下请求。

> 使用两个子 Agent，各自检查一个独立模块。先保存本轮输入，对每个分支记录简短结论和原始证据引用。对照证据验收后汇总。最后展示其中一个分支的历史引用。

忘记工单名时，告诉 Codex「列出 LeanLink 工作区 demo 最近的工单」。`leanlink_lookup` 只传 `workspace` 时按最后写入顺序列出工单名、版本和序号，默认 12 条，最多 50 条。指定 `run` 后可查步骤和验收决定。需要原文时再用 `leanlink_read` 读取引用。

### 一次验收多个分支

新工单的短任务可以先独立核对各项结论，再用一次 `leanlink_review_results` 保存原题、计划、结果和决定。使用下例的参数，额外传入 `"newRun": {"text":"用户的完整原文","steps":["amount","approval"]}`。必须使用输入版本 1 和内联正文，原题与结果合计最多 1 MiB。已有同名工单时会拒绝创建。回执含 `inputRef` 和每个步骤的引用。若需派工前留档或任务可能跨轮，请先提交工单。

在 `leanlink_submit` 的 `steps` 中声明本版计划，例如 `["amount","approval"]`。主 Agent 核对原始证据后，一次调用 `leanlink_review_results`，传入下列格式的参数。

```json
{
  "workspace": "demo", "run": "audit", "inputVersion": 1, "opId": "review-1",
  "results": [
    {"step":"amount","text":"11.99 元","decision":"accepted","reason":"原始金额 1199 分，换算正确。"},
    {"step":"approval","text":"已批准","decision":"rejected","reason":"原始 approved=false，须更正为未批准。"}
  ]
}
```

已有 `kind: "result"` 的归档结果时，用同一步骤的最新 `ref` 代替 `text`。每批最多 12 项，新正文合计最多 1 MiB。批内任一条失败会整批回滚。重试同一写入可复用 `opId`，修订需用新 ID。旧请求回放会返回当时的覆盖情况。

声明计划后，批量验收和 `leanlink_lookup` 都会返回 `coverage`。上例应显示 `rejected: ["approval"]`。未验收的步骤列入 `pending`。只有全部计划分支的最新结果均已通过，`complete` 才为真。语义质量仍由审阅者判断。修订题面时默认沿用上版计划，所有步骤重新等待验收。传入 `steps: []` 可取消计划。

并发处理已有工单时，将最近核对的 `seq` 或 `throughSeq` 原样传入批审的 `expectedSeq`。若其他人已写入，系统会返回 `SEQ_CONFLICT`。查阅变化并重新核对后再提交。为兼容旧客户端，省略该字段时仍允许追加。

## 验收并交付文件

省略 `leanlink_review_bundle` 的 `selections` 时，默认整份审阅所有待审文件，首屏共用 12,288 字节。截断时，按步骤的 `unread` 给出的 `start` 和 `bytes` 继续调用 `leanlink_read`。未补齐时批准会返回 `ARTIFACT_REVIEW_INCOMPLETE`。范围预算不足一个字符时，单独重试该范围并将预算调至至少 `minBytes`。回执只能证明该引用的字节已返回，无法证明谁读过或是否理解。长文件已另做整体验证时，可一开始就显式选章节或范围定向核对。传 `[]` 仅取状态。

如需让宿主交付文件，在构建本机市场前设置 `CODEX_LEANLINK_WORKSPACE` 为专用工作区 ID，并将 `CODEX_LEANLINK_ARTIFACT_ROOT` 指向你授权的绝对目录。较适合把该目录专用于此工作流，避免其他进程同时编辑将交付的路径。构建后按上面的命令安装本机插件。

父 Agent 用 `leanlink_begin_artifact_run` 一次保存原始题面、声明输出相对路径和可检查的规则。宿主同时固定输入版本和文件基线，成功后返回输入引用。子 Agent 通过 `leanlink_stage_artifact` 暂存正文。结构检查可以确认标题、列表、链接数量和 JSON 必填字段。来源是否支持结论、内容是否满足任务，由父 Agent 实施语义验收。

当宿主已固定工作区并启用产物功能时，`leanlink_stage_artifact` 可省略 `workspace`，由宿主补入固定值；显式传入不同工作区仍会被拒绝。`run`、`inputVersion`、`step`、`opId` 和 `text` 等必填项仍须提供。未配置固定工作区及产物目录时，不能依赖这一补全行为。

派工时请一并提供当前宿主实际展示的 LeanLink 工具名和调用方式。直接调用的工具可能不会出现在代码模式的工具列表中；列表为空时应先核对直接工具清单。若工具确实不可用，子 Agent 应报告阻塞，并仅使用宿主允许的替代方式，保留验收和交付核验。

声明式暂存目前接受 UTF-8 文本，每个文件上限 1 MiB，每次计划最多 12 个文件。PPTX 和图片等二进制产物需要使用工作流的文件交付路径，并单独核验实际成品。

对使用固定交付模板的编排器，宿主可以在启动模型前调用同一个工具。把原始题面直接存档，并把当前版本、各步骤和待交付路径交给父 Agent。

交付模板可为每项产物配置 `repair`。例如 `repair: {limit: 1, criteria: [{id: "output-contract", description: "满足约定输出格式"}]}`。第一次暂存后，后续替换需要当前宿主校验失败或对应已登记标准的拒绝。拒绝时给出 `criterion` 和失败细节。预算耗尽时保留未通过状态与旧证据。已通过的文件可记录后续润色建议，继续用相同引用交付。重复提交同一操作不会多计一次替换。

可确定性验证的条件可以设为 `requiresEvidence: true`。受信任的宿主检查器通过 `archive.artifacts.recordArtifactFailure` 登记失败后，当前快照禁止批准和发布。即使先前已批准，也只能在预算内修复后再次验收。新快照会列出 `retest`，宿主独立复验通过后调用 `archive.artifacts.recordArtifactPass({workspace, run, inputVersion, ref, criterion, sha256})`，提供新引用和实际验证的摘要。两种凭证都只能由宿主登记。首次验证仍需自行接入检查器，单独设置该标志不会运行测试。

整份替换时建议在 `leanlink_stage_artifact` 中指定最新 `baseRef`。已批准且未设置修复策略的文件必须提供该引用。旧审批不会移交给新内容。已交付后按原操作 ID 重试仍会取回历史回执。检查当前文件请用 `leanlink_artifact_status` 查看 `live.matches` 和 `changedSteps`。磁盘内容变化或文件丢失时，新交付操作会返回 `ARTIFACT_DRIFT` 并保留外部修改。

`leanlink_review_artifacts` 可一次记录多项验收决定。待全部获批后，`leanlink_deliver_artifacts` 将已验收的内容写入授权目录，返回文件路径、字节数和 SHA-256。发布遇到文件冲突时，宿主保留已落盘的记录并返回错误。排除冲突后，用同一个操作 ID 重试。用户可随时通过旧引用核对当时的内容。

用 `leanlink_review_bundle` 在一次调用中读取产物状态和验收证据。每个文件可按步骤选择 Markdown 章节 `sections` 或 UTF-8 字节范围 `range`。短页的 `nextStart` 可用于继续读取。已核对过旧版章节时，附上旧引用，宿主会标明字节完全相同的章节。对已定位的错误，用 `leanlink_patch_artifact` 提交当前引用、SHA-256 和确切的替换片段。宿主保留上一份原文，校验新内容并生成待审核的新引用。

范围读取返回的 `readToken` 可用于后续修订。在相同步骤选择同一范围，并同时提交旧引用 `priorRef` 和对应的 `priorReadToken`。宿主核对旧回执覆盖的实际返回范围及两个版本的字节，仅在完全一致时返回 `unchanged` 和旧引用。调用方需要确认当前上下文仍保留原文后再请求复用，若上下文已压缩或不确定，应不传旧回执并重新读取。缺少或不匹配的回执会回退为返回正文。已复用范围也会返回可供下次使用的 `readToken`。

使用 `leanlink_read` 读取已暂存文件时，非空页也会返回覆盖实际字节范围的 `readToken`。修订后可在 `leanlink_review_bundle` 中提交该页的引用、范围和凭证。普通归档记录及未启用产物功能时，读取响应保持原有格式。

主 Agent 复核全部产物后，可用 `leanlink_finalize_artifacts` 一次记录剩余验收决定并取得交付回执。主子分工由工作流约定，宿主校验的是引用、结果和目标文件。临时写入故障可用原操作 ID 续跑。发布途中发生外部改写时，当前工单保持锁定，直到恢复该冲突文件的预期版本。

使用 Codex CLI 或 App Server 自建界面时，可从 `continuation/artifact-decision.mjs` 加载 `artifactDecisionSchema` 作为末轮输出契约。编排器确认回合正常结束后，将 Sol 的结构化验收决定交给 `completeArtifactDecision`，工作区、工单、版本和操作 ID 由宿主提供。界面以宿主返回的交付回执为准。失败或部分发布的状态可用于诊断和恢复。

## 从工作流续接同一工单

已有编排程序可通过本机标准输入输出调用 Codex 续接适配器。它使用已登录的 Codex CLI，把同一工单的后续问题提交到已核验的原线程。

```sh
node packages/codex/continuation/coordinator-session.mjs ./codex-work-orders --model gpt-6.2-sol --effort high
```

编排程序逐行写入 JSON，逐行读取响应。首轮传 `id`、`scope`、`prefix`、`suffix`、`schema`。后续轮提供完整的初始授权材料 `prefix` 供本机校验，将上一份已验收回复的请求 ID 写入 `prior_key`。初始材料、输出约定或权限范围变化时，使用新的范围及请求 ID 重新提交。工单范围由编排程序绑定到用户、工单与授权版本。

已授权的新增材料可在持久化续接中通过 `evidence_append` 提交。请求仍须提供原始 `prefix` 和最新的 `prior_key`，新增文本会随本轮问题发给模型。宿主记录材料及请求的哈希，并在后续续接时核查这些输入仍在原线程可见历史中。历史被压缩或超出可核查范围时，续接会被拒绝，需要重新提交完整的已授权材料。新的权限范围或输出约定应使用新工单。

在已连接的最新线程中，宿主直接核验可见历史。协调器重启后会恢复线程并重新核验。请求审计记录连接、检查点读取和模型回合的阶段耗时，方便定位等待发生的位置。

查询原请求时复用原 ID 和输入并设置 `replay_only: true`。该模式会查找已知的原回执，查询不会启动推理。适配器在状态目录保存本机 SQLite 回执和审计日志。费用以供应商回执中的 `usage` 为准，`null` 表示用量未知。

可用离线工具按模型汇总 `requests.jsonl`，查看逐轮输入、缓存、输出及参考估费。价格文件中的金额单位为每百万 token，来源由使用者填写。

```json
{"gpt-6.2-sol":{"currency":"USD","source":"示例费率","input":2,"cachedInput":0.1,"output":10}}
```

```sh
node packages/codex/continuation/usage-report.mjs ./codex-work-orders/requests.jsonl ./prices.json
```

工具将用量缺失和缓存写入数量未知标为部分估算，将缺少费率标为未定价。估费基于填写的费率，不代表实际账单。
如供应商对长上下文使用不同费率，可同时配置 `longInputThreshold`、`longInputMultiplier` 和 `longOutputMultiplier`。超过阈值的单次请求会按配置倍率计算，并在逐轮报告中标记。

## 权限与本机数据

- LeanLink 只归档明确传给其工具的内容。对话正文、工具参数和工具结果留在原会话。
- 默认数据目录为 `~/.leanlink-codex/`。如需更换，在构建市场和启动 Codex 时设置同一个绝对目录 `CODEX_LEANLINK_HOME`。
- 审批在 Codex 中完成。本插件不读取模型内部推理，也不代替宿主记录用量。

## Codex 实测

对账与发布保留计划各独立复跑三次。旧版和新版 LLSA 均正式交付 **24/24** 份文件，严格得分 **202/204 → 201/204**。计入实测缓存折扣后，合计估费 **−4.35%**，按全未命中重算 **+0.85%**。逐任务涨跌与用量可在报告中核对。[双语报告与图表](../../bench/codex-stability/README.md) · [逐次记录](../../bench/codex-stability/results.json)

另用四个固化证据场景测试协调器续接，各重复两次。与在同一线程反复发送证据快照相比，只发本轮问题的估费 **−64.33%**，全未命中估费 **−55.28%**，严格得分均为 **144/144**。[三组对照与用量](../../bench/codex-stability/README.md#同线程续接)

## 本地验证

在 `packages/codex` 下运行 `node --test` 执行离线测试。安装本机 Codex CLI 后，在仓库根目录运行 `node scripts/smoke-codex-plugin.mjs`。隔离测试通过 Codex App Server 验证安装、技能、模拟表单提交、分支覆盖率、原文回查及文件交付，无需启动模型。

可视化浮窗已独立发布，见 [@dsh-llsa/hud](https://github.com/TaoruiLiu19/dsh-hud)。
