---
name: feature-workflow
description: Approve feature scope, then run workers, integration, reviews, and in-scope fixes. Ask before cleanup.
disable-model-invocation: true
---

# Feature workflow

Start from the feature discussion in this conversation. Follow `pi-herdr-agents`
for host operations and `orchestrate` for review mechanics. This skill sets the
approval gates and review limits.

## Launch policy

Pass a model explicitly using the configured preferences. Use named roles and
verify that each resolved role has `spawning: false`. Stop if it does not.

- Scout: `agent: "scout"`, `thinking: "medium"`, `fork: false`.
- Implementation: `agent: "worker"`, `thinking: "medium"`, `fork: false`.
- Review: `agent: "reviewer"`, `thinking: "high"`.

Ask before raising thinking above the assigned level. Report a blocker if the
selected model does not support it. Record the worktree paths and Herdr or Tern
pane and tab IDs as the run creates them so cleanup can verify ownership.

## 1. Approve scope

Planning and read-only scouting may start before approval. Present the
requirements, scope, integration destination, and worker assignments with their
bases, checks, models, and thinking levels. Group related work and assign one
writer per file.

Ask for approval to launch workers in managed worktrees, commit only their
assigned changes, and carry out the sequence below. Integration, in-scope fixes,
and reviews within these limits need no further approval.

## 2. Integrate, review, and fix

Inspect the committed handoffs, integrate accepted changes, and run the combined
checks. Use `orchestrate` for three reviews of the integrated feature. Include
failed checks as evidence.

- Correctness: requirements, regressions, edge cases, failure handling, tests.
- Design: maintainability, module boundaries, unnecessary complexity. Have the
  reviewer read `simplify` and `codebase-design` as review guidance only.

Apply `orchestrate`'s reviewer launch, evidence, trust, and serious-claim
verification rules to every review, including direct follow-ups. Keep reviewers
report-only. The parent or writer runs checks that modify the checkout. Ask
before retrying or replacing a reviewer.

Count every author family, including the parent's edits and later fixes. Prefer
non-author families. For single-family authorship, use at least one non-author
reviewer when available. Disclose overlap and missing cross-family coverage
before review and in the final report. Same-family fresh reviews are
context-isolated, not cross-family independent. If strict author independence
is required, reserve a non-author family before implementation or arrange human
review.

Explain which findings to fix, defer, or reject. Fix evidenced issues within
the approved requirements or introduced by the feature, without adding
unrelated behavior, dependencies, or broad refactors. For a possibly out-of-scope
fix, pause that fix and ask with its ID, impact, proposed change, and
recommendation. Continue independent in-scope work.

After each batch of fixes, rerun affected checks and launch one fresh reviewer
directly. Give them the original findings, pinned fix diff, changed tests, and
check results. Ask them to verify the fixes and affected callers.

Approval covers the initial review and up to two fix-verification rounds. Use
the second round if further fixes need verification after the first. Required
verification for security, authentication, payments, migrations, or potential
data loss can exceed that limit. Name the risk and reviewers. Fix any further
in-scope defects and rerun checks, but ask before a third ordinary fix-verification
round. This approval does not cover extra plan reviews.

Finish only when combined checks pass and required reviews cover the final
state with no actionable in-scope findings left. Reuse check results only when
their inputs are unchanged, and follow repository pre-commit requirements.
If coverage or findings remain unresolved, report the feature as incomplete
and recommend the next step. Summarize fixes, deferrals, and verification gaps.

Get separate approval to change the destination, edit the user's pre-existing
work, or publish.

## 3. Approve cleanup

Once the final work is committed on the feature branch, list the run's remaining
worktrees and Herdr or Tern panes and tabs. Offer one choice: **Clean up everything
listed** or **Leave everything open**. If approved, use the host's cleanup procedure
for the listed items only. Keep the feature branch, its commits, the parent session,
and unrelated resources. Verify both the worktrees and terminal layout, then report
anything left and why.
