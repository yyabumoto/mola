# Agent instructions

## Specifications and design decisions

- Every specification and design decision is kept in the repository under `docs/spec/`, not only in pull request descriptions or in working notes outside the repository.
- A change that adds or changes behaviour, a schema or a design decision updates `docs/spec/` in the same pull request.
- `docs/spec/` describes the current state: what the system does, the decisions and the reasons for them. It does not record review history, progress or dates.
- Vendor-neutral requirements go in `docs/spec/overview.md`. Content specific to the current vendor goes in `docs/spec/platform.md` or a document linked from it (for example `docs/spec/database.md`).
- Specifications are written in English.

## Commit messages

- Commit messages are written in English and follow Conventional Commits (type and optional scope, then an imperative summary; the body explains why).
