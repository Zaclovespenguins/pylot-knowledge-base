/** Thrown when creating a page whose slug is taken or whose entity already has a page. */
export class PageExistsError extends Error {
  /** Link target of the existing page, e.g. `People/Jane-Doe`. */
  readonly existingPath: string;

  constructor(existingPath: string, message?: string) {
    super(message ?? `A page for this already exists: [[${existingPath}]]. Update that page instead of creating a new one.`);
    this.name = 'PageExistsError';
    this.existingPath = existingPath;
  }
}

/** Thrown when updating a page that does not exist. */
export class PageNotFoundError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`Memory page not found: ${path}`);
    this.name = 'PageNotFoundError';
    this.path = path;
  }
}

/** Thrown for any page path or slug that is malformed or would escape the memory dir. */
export class PathSafetyError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`Unsafe memory path ${JSON.stringify(path)}: ${reason}`);
    this.name = 'PathSafetyError';
    this.path = path;
  }
}
