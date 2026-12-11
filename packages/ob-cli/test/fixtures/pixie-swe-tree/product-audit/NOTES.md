# product-audit — _dummy addenda

The neutrality fixture. `profiles/_dummy/` is a test fixture, not a project. It holds a
static two-screen prototype (`fixtures/proto.html`), two slice tables, an intro, a
priority file with a Confidence section, an override, a probe map and a small previous
audit, so `tests/run.sh` can run every harness script with no real product present.

If the engine resolves to `_dummy` against a real product, a profile is missing and the
fix is to write one. Never publish a report built from these fixtures.

## Using this as a template

A real profile lives at `<repo root>/.pixie-swe/product-audit/` (see "Setting up a
project profile" in SKILL.md). Copy `profile.env` and this file there, replace every
value, and replace this text with the project's own notes:

- **Sources.** Where the PRD, prototype, changelog and decision record live, with the
  version each one carries.
- **Booting the prototype.** The route table the screen list comes from, the selector
  for inert chrome, and the named steps for rows with no fixed label.
- **Baselines.** The latest audit's directory and the counts a rebuild of it gives.
- **Scope and standing decisions.** What is never graded or failed.
- **Security rules.** What the audit may read, what it must never print, and which
  environments it may drive. The audit follows these verbatim.
