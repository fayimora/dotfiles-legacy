# Development Guidelines

- Detect and follow the existing project's architecture, conventions, and tooling.
- Test only meaningful behavior changes where practical.
- Update documentation when changing public APIs or configuration.
- Validate unknown values once at the boundary that owns them, then pass typed values inward. Trust schema, constructor, and internal type guarantees.
- Keep single-use logic inline unless a helper hides a complex boundary or its name clarifies the caller.

## Writing rules

For simple answers, confirmations, and status updates, use plain, direct
language without loading a skill.

Before writing substantial prose, documentation, or longer explanations, read
the unslop skill and apply its rules.
