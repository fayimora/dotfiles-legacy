---
name: technical-writing
description: Use when drafting or reviewing technical docs, RFCs or PRs.
---

# Technical writing

Help the reader complete a task, look up a fact or make a decision. Use `unslop` for prose. This skill covers structure, evidence and technical meaning.

## Before writing

Identify the reader, what they already know and what they need to do next. Ask only if the answer would change the document. For a small edit, check the affected passage and its source. Leave unrelated text alone.

Read the nearest comparable document and look for an existing home for the topic. Prefer updating it over creating a second copy. Follow the project's language, templates, terminology and code formatting. Preserve working links and stable identifiers.

## Decide what the evidence supports

- For current behaviour, check the implementation, tests or observed output for the relevant version. Never infer a default from a variable name. Cite the source for claims a reader may need to check.
- For a contract, distinguish what must happen from what does happen. Report discrepancies instead of changing the requirement to match a bug.
- For a proposal, distinguish planned changes from shipped behaviour. Preserve accepted decisions and historical records. Record a later change separately.
- When evidence is missing, omit the claim or flag the gap. Keep qualifications that affect the reader's decision.

## Choose a structure for each section

Use one purpose per section. A README can combine a short introduction, a working example and links to detailed guides.

- **Tutorial.** Name the result and prerequisites. Walk a newcomer through one working path. Show what they should see at each milestone.
- **How-to or runbook.** Start with the goal. Number the steps. Put conditions and warnings before the actions they govern. Explain how to check success and recover from likely failures.
- **Reference.** Organise entries by the names readers will look up. Include types, units, defaults, limits and errors where relevant. Distinguish an omitted value from an explicit empty value.
- **Explanation.** Answer the reader's question first. Use a concrete example to explain why the system behaves that way.
- **RFC or PR.** State the problem and proposed or actual change. For an RFC, explain alternatives, costs and the decision needed. For a PR, tell reviewers what to check and which tests ran.

## Check the result

1. Check paths, links, flags and examples against the target version. Test examples only when safe and authorised. Report material gaps in verification. Never imply you ran a command you only read.
2. Apply `unslop` to the prose within scope. Keep exact identifiers, commands, quoted output and technical terms intact.
3. Check the edited text against the evidence. Did a condition disappear? Did "may" become "will" or "should" become "must"? Restore the intended meaning before delivery.
