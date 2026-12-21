# Development Guidelines

- Detect and follow the existing project's architecture, conventions, and tooling.
- Test only meaningful behavior changes where practical.
- Update documentation when changing public APIs or configuration.
- Validate unknown values once at the boundary that owns them, then pass typed values inward. Trust schema, constructor, and internal type guarantees.
- Keep single-use logic inline unless a helper hides a complex boundary or its name clarifies the caller.

- Explain each bug's trigger and impact. Separate speculation from confirmed bugs. Flag credible security and data-loss risks, even if rare.
- Build for current requirements.

## Git commits

- Use a single-line commit subject with no body or attribution trailers (such as `Co-authored-by` or `Generated-by`).

## Plan files

- In commits, PRs, docs, and code comments, describe the change directly. Do not cite plan files, paths, or step numbers.

## Writing rules

For simple answers, confirmations, and status updates, use plain, direct
language without loading a skill.

Before writing substantial prose, documentation, or longer explanations, read
the unslop skill and apply its rules.

When another writing skill is loaded too, unslop decides wording, punctuation
and formatting. Take structure and evidence rules from the other skill, and
rewrite any format it prescribes so that it passes unslop.
