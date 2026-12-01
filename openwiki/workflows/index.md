# Files

- [Memory Pipeline](memory-pipeline.md) - The scheduled and remember-triggered memory pipeline as four phases (begin, prepare, edit, finish), its single-flight lock, the finishReason rule that decides whether a batch is marked processed, and how the Mastra workflow wraps those phases.
- [Recall and Remember](recall-and-remember.md) - The main agent's read and write paths into memory, covering the always-on context block, ranked page search, the tagged input processor that injects recall every step, and the remember tool with deduplication.
- [Triage Pipeline](triage-pipeline.md) - The triage pipeline that files feed rows as triage items through four phases (acquire lock, prepare batch, run triage, finish), its attempt counting and give-up notices, and the Mastra workflow that schedules it.
