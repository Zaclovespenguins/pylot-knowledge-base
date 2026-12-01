/**
 * The flat list of top-level memory folders. This is the single extension point:
 * it drives the editor tool's `memory_folder` enum, the prompt's directory section,
 * path validation, and the index generator. Adding a folder is a one-line change.
 */
export const MEMORY_FOLDERS = [
  { name: 'Conversations', description: 'Notable conversations and threads' },
  { name: 'People', description: 'People: family, friends, colleagues, service providers' },
  { name: 'Health', description: 'Medical conditions, medications, fitness, appointments' },
  { name: 'Work', description: 'Projects, employers, work topics' },
  { name: 'Home', description: 'Residence, utilities, appliances, maintenance' },
  { name: 'Travel', description: 'Trips, flights, hotels, places' },
  { name: 'Finances', description: 'Bank accounts, cards, investments, taxes, bills' },
  { name: 'Shopping', description: 'Orders, purchases, products owned, returns, wishlists, subscriptions' },
  { name: 'Education', description: 'Courses, schools, certifications, learning' },
  { name: 'Entertainment', description: 'Books, movies, shows, music, games, hobbies' },
  { name: 'Events', description: 'Conferences, weddings, birthdays, parties, and social gatherings' },
  { name: 'Vehicles', description: 'Cars, bikes, registrations, servicing, insurance' },
  { name: 'Legal', description: 'Contracts, IDs, legal documents, policies' },
  { name: 'Misc', description: "Anything that doesn't fit above" },
] as const;

export type MemoryFolder = (typeof MEMORY_FOLDERS)[number]['name'];

// Mapping over a generic tuple parameter keeps the result a tuple.
type NamesOf<T extends readonly { name: string }[]> = {
  readonly [K in keyof T]: T[K] extends { name: infer N } ? N : never;
};
type FolderNameTuple = NamesOf<typeof MEMORY_FOLDERS>;

/** Folder names as a non-empty readonly tuple, directly usable by `z.enum(FOLDER_NAMES)`. */
export const FOLDER_NAMES = MEMORY_FOLDERS.map((folder) => folder.name) as unknown as FolderNameTuple;

export function isMemoryFolder(name: string): name is MemoryFolder {
  return (FOLDER_NAMES as readonly string[]).includes(name);
}

/** One line per folder, e.g. `- People/ — People: family, friends, ...`. */
export function renderDirectoryStructure(): string {
  return MEMORY_FOLDERS.map((folder) => `- ${folder.name}/ — ${folder.description}`).join('\n');
}
