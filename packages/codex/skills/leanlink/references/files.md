# Declared file delivery

Use this workflow only within the configured output root. For an existing host plan, reuse its workspace, run, inputVersion and steps. Otherwise call `leanlink_begin_artifact_run` with the exact task, expectedVersion, unique steps, relative paths and checks. For an existing input use `leanlink_plan_artifacts`. Keep interface contracts together and assign each step one writer. Give workers the available tool name and host calling method. Stage each UTF-8 file once with `leanlink_stage_artifact`. Return a short ref and open issues.

Use `leanlink_review_bundle` with [] for status alone. For large files with independent whole-file checks, select the relevant sections or ranges explicitly. Omitting selections starts full review of all staged files. Clear every unread gap with `leanlink_read` using ref, start and bytes before approving. Follow nextStart. A stalled range gives minBytes for retrying that range alone. Check missing and invalid steps. Verify semantics and interactions independently.

When the previous evidence remains in context, pass priorRef for identical sections. To reuse a byte range also provide priorReadToken from the previous read with its actual boundaries. Retrieve evidence again after context loss. Only changed work needs another review unless dependencies changed.

Group concrete failures by owner. Use `leanlink_review_artifacts` for interim approvals and rejections. For a guarded rejection name a declared criterion or current host issue. Requirements marked evidenceRequired need a matching host failure for this exact snapshot. Report discretionary polish separately. Check the remaining repair budget, send one focused correction to the original worker, and await completion. Use `leanlink_patch_artifact` for unique exact edits bound to the current ref and SHA-256. Report unresolved failures when repairs are exhausted.

For full replacements supply the latest baseRef. A host failure blocks approval and delivery. The trusted host must retest the listed criteria against the replacement and attest to its hash. Report any missing host verification.

After verification call `leanlink_finalize_artifacts` with remaining approvals unless the host publishes. Require delivered receipts for all paths. Replays return historical receipts. Check `leanlink_artifact_status` and live.matches for current files. Preserve external edits if drift is reported.
