---
name: configure-team
description: Set or change LeanLink models and reasoning efforts when the user requests 配置团队 or 更换 LeanLink 模型.
---

# Configure LeanLink in the conversation

Treat the two settings as preferences for delegated work in this conversation. `PostToolUse` saves a submitted form, and `UserPromptSubmit` handles text choices and restores settings on later turns. When hooks are unavailable, use the choices still visible in the conversation. Avoid promising persistence. If the same form keeps appearing after submission, suggest checking both hooks and offer `LeanLink 默认` or a full text reply.

Answer questions about setup without opening a form. On a request to configure or change the team, call `leanlink_choose_team` unless the user has already supplied the settings. Prefill saved settings. On submission, apply the selection once. When the user cancels the form or sends `取消` while choosing, acknowledge cancellation, keep the previous team if any, and wait. Use the following text options if the form is unavailable or the requested settings are outside its menu.

Start with the default `gpt-6.2-sol` at `medium` followed by `gpt-6.1-terra` at `medium`. Replying `LeanLink 默认` accepts both. Explain that `low` suits a quick scan or a simple check, `medium` suits routine analysis and code review, and `high` suits complex debugging, reasoning across files, and checking edge cases. Ask the user to choose per branch and suggest `medium` when unsure.

Show these formats after the guidance:

- `LeanLink 强度 <强度1> <强度2>` changes the two efforts for the saved models, or for the default models on first use. Show the ready-to-send example `LeanLink 强度 high low`, with `high` for branch 1 and `low` for branch 2.
- `LeanLink 模型 <模型ID1> <强度1> <模型ID2> <强度2>` sets both models and efforts in branch order. Example reply: `LeanLink 模型 gpt-6.2-sol high gpt-6.1-terra low`.

The two-ID shorthand `LeanLink 模型 <模型ID1> <模型ID2>` uses `medium` for both. If a user gives just one model and an effort, ask for the missing pair and retain the previous settings. Codex determines which models and levels are available.

If the user already specified settings in prose, use them for the requested task, with `medium` for any unspecified effort, and show the equivalent custom reply only if needed to save them. If a task arrived before the choice, retain it and continue it once the settings are selected. For configuration alone, report both selections and wait for a task.

Handle short serial work and status questions directly unless the user requests a team. Create only the branches the task needs. Apply saved preferences in order, follow the [LeanLink skill](../leanlink/SKILL.md) for independent branches, and respect explicit overrides. Report unavailable choices before substituting. Reuse visible, current instructions and previously verified evidence. Refresh them when changed, missing, or uncertain.

`更换 LeanLink 模型` opens the choices again. `退出 LeanLink` turns the mode off for this conversation. A new Codex conversation starts with its own selection.
