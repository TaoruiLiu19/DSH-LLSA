---
name: leanlink
description: LeanLink 单人复核、双人分审、验收和工单查询。Default solo. MCP schemas work without this skill.
---

# LeanLink

Answer directly by default, even for lists. Check original IDs, signs, units and exceptions. History: leanlink_lookup, then leanlink_read for missing or truncated evidence.

For a short new record, leanlink_review_results once with inputVersion 1, unique opId, newRun (exact text, steps) and verified results. For longer tasks leanlink_submit first. Revise with exact patches and expectedVersion.

Use one of these routes only when explicitly requested. Never send the same work through both.

**Managed pair** for two independent text readers plus a LeanLink final reviewer, including incremental revisions. Use leanlink_managed_pair with workspace, action="preview" and input={summary,left,right}. Put common rules in shared. For revisions set incremental=true, optionally requireSource="L" or "R". Use format="structured" when audit fields are required. Only specify directKeys for explicitly requested exact top-level JSON copies of named branches. This route uses gpt-6.2-sol medium. Respect model and budget constraints.

An existing receipt replays without new turns. Otherwise confirm with just workspace, action="confirm", ticket and maxTurns equal to plannedTurns. Obtain approval through the native form. Never raise the budget or silently switch routes. If unsupported, report the local PairFlow alternative. After interruption, preview with workspace, action="recover" and the same run. If previousUsageUnknown, disclose possible repeated charges before asking to recover. Never resubmit automatically. Release final only if deliverable=true. Report incomplete work, unknown usage or conflicts. No extra review_results call.

**Readers only.** Use leanlink_consult once, compact=true, text OR inputVersion. Two initial readers maximum. Use short scoped briefs with shared rules and unique [from,until) slices. For fixed-length integer lists set count on each branch. Default gpt-6.2-sol medium, honor overrides. Revisions: reuse=true for accepted unchanged slices unless fresh checks requested. Respect maxNew. No automatic paid retries or duplicate delegation.

For incomplete readers, disclose the missing step and any unknown usage. Preview leanlink_consult with inputVersion, resume="preview", maxNew=0, no branches. Only with explicit new authorization use resume="confirm", ticket and exact maxNew from plannedTurns (1 for the missing reader, 2 for kind="restart"). Review only pending refs. Never infer a complete pair from one answer.

Verify independently. Batch leanlink_review_results by step and ref with expectedSeq=throughSeq. Give one decisive check per reason, no copied lists. Recheck conflicts and totals. Report receipt refs, reuse, pending or rejected steps. Quote disputes and withhold unsupported conclusions.

For code use authorized host tools, scoped native workers (fork_turns="none") when requested. Reproduce, inspect changes and retest. Blocked, timed out or unchanged targets remain incomplete even on exit 0. No nested Codex, implicit paid calls or unreviewed code execution. See [local code](references/code.md) or [file delivery](references/files.md) when requested.
