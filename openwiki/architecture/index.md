# Files

- [Feed Storage and Ingest](feed-storage.md) - How the libsql feed table, tool log and connector cursor state work, how events are deduplicated and stored, how SQLITE_BUSY is handled, and how runIngest polls connectors and advances cursors.
- [Module Architecture Overview](overview.md) - How createKnowledgeBase composes feed storage, the markdown page store, the memory-editor and triage agents, tools, workflows and recall into one Mastra module, including enabled/disabled behavior, lifecycle and the package boundary.
- [Markdown Page Store](page-store.md) - The filesystem page store that holds memory as markdown files with YAML frontmatter, including the folder taxonomy, path safety rules, frontmatter schema, atomic writes, entity resolution, the change log and the generated index.
- [Triage Item Store](triage-store.md) - How the libsql triage_items table stores todos, reminders and important items, how upsert dedupes them, how a patch can clear or keep a field, and how an item is deleted.
