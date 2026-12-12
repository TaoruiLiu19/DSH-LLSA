---
name: leanlink
description: LeanLink 单人复核、双人分审、验收和工单查询。Default solo. MCP schemas work without this skill.
---

# LeanLink

Answer directly by default, even for lists. Check original IDs, signs, units and exceptions. History: leanlink_lookup, then leanlink_read for missing or truncated evidence.

For a short new record, leanlink_review_results once with inputVersion 1, unique opId, newRun (exact text, steps) and verified results. For longer tasks leanlink_submit first. Revise with exact patches and expectedVersion.

Explicit text pair only: leanlink_consult once, compact=true, text OR inputVersion. Two initial readers maximum. Use short scoped briefs with shared rules and unique [from,until) slices. For fixed-length integer lists set count on each branch. Default gpt-6.2-sol medium, honor overrides. Revisions: reuse=true for accepted unchanged slices unless fresh checks requested. Respect maxNew. No automatic paid retries or duplicate delegation.

Partial pair: disclose the missing step and any unknown usage. Preview leanlink_consult with inputVersion, resume="preview", maxNew=0, no branches. Only after explicit authorization to pay for the missing reader use resume="confirm", ticket and maxNew=1. Review only pending refs. Never infer a complete pair from one answer.

Verify independently. Batch leanlink_review_results by step and ref with expectedSeq=throughSeq. Give one decisive check per reason, no copied lists. Recheck conflicts and totals. Report receipt refs, reuse, pending or rejected steps. Quote disputes and withhold unsupported conclusions.

For code use authorized host tools, scoped native workers (fork_turns="none") when requested. Reproduce, inspect changes and retest. Blocked, timed out or unchanged targets remain incomplete even on exit 0. No nested Codex, implicit paid calls or unreviewed code execution. See [local code](references/code.md) or [file delivery](references/files.md) when requested.
