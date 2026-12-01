import { Document, parse, visit } from 'yaml';
import { z } from 'zod';

import { PathSafetyError } from './errors.js';
import type { PageFrontmatter } from './types.js';

// Group 1: YAML between the fences (absent for `---\n---`), group 2: everything after the closing fence.
const PAGE_FENCES = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/** ISO 8601 UTC with seconds and no milliseconds, e.g. `2026-01-01T00:00:00Z`. */
export function formatTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const text = z.preprocess((value) => value ?? '', z.string().trim());

/** A list of strings; a scalar becomes a one-element list and a missing value becomes `[]`. */
const stringList = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return [];
    const items = Array.isArray(value) ? value : [value];
    return items
      .filter((item) => item !== null && item !== undefined)
      .map((item) => (typeof item === 'number' || typeof item === 'boolean' ? String(item) : item));
  },
  z.array(z.string().trim()).transform((items) => items.filter((item) => item.length > 0)),
);

const timestamp = z.preprocess(
  (value) => (value instanceof Date ? formatTimestamp(value) : value),
  z.string().trim().refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO 8601 timestamp'),
);

const optionalEmail = z.preprocess(
  (value) => (value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value),
  z.string().trim().optional(),
);

export const pageFrontmatterSchema = z.object({
  title: z.string().trim().min(1),
  description: text,
  created: timestamp,
  updated: timestamp,
  slug: z.string().trim().min(1),
  original_source: text,
  aliases: stringList,
  email: optionalEmail,
  staleness: z.number().int().min(0).max(10),
  tags: stringList,
});

/** Validate and normalize frontmatter data; throws an `Error` naming every invalid field. */
export function validateFrontmatter(data: unknown, source = 'page'): PageFrontmatter {
  const result = pageFrontmatterSchema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new Error(`Invalid frontmatter in ${source}: ${issues.join('; ')}`);
  }
  return result.data;
}

/** Split a page into its raw YAML and the text after the closing fence; null when there are no fences. */
export function splitPage(page: string): { frontmatter: string; body: string } | null {
  const match = PAGE_FENCES.exec(page);
  return match ? { frontmatter: match[1] ?? '', body: match[2] ?? '' } : null;
}

/**
 * Parse a page file. The single blank line `serializePage` puts after the closing fence
 * is removed, so `parsePage(serializePage(fm, body)).body === body`.
 */
export function parsePage(page: string, source = 'page'): { frontmatter: PageFrontmatter; body: string } {
  const parts = splitPage(page);
  if (!parts) throw new Error(`Invalid page ${source}: missing YAML frontmatter fences (---)`);

  let data: unknown;
  try {
    // Default YAML 1.2 core schema: ISO timestamps stay strings (never use version 1.1).
    data = parse(parts.frontmatter) ?? {};
  } catch (error) {
    throw new Error(`Invalid YAML frontmatter in ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Invalid frontmatter in ${source}: expected a YAML mapping`);
  }

  return { frontmatter: validateFrontmatter(data, source), body: parts.body.replace(/^\r?\n/, '') };
}

function orderedFields(frontmatter: PageFrontmatter): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    title: frontmatter.title,
    description: frontmatter.description,
    created: frontmatter.created,
    updated: frontmatter.updated,
    slug: frontmatter.slug,
    original_source: frontmatter.original_source,
    aliases: [...frontmatter.aliases],
  };
  if (frontmatter.email) fields.email = frontmatter.email;
  fields.staleness = frontmatter.staleness;
  fields.tags = [...frontmatter.tags];
  return fields;
}

function stringifyFrontmatter(fields: Record<string, unknown>): string {
  const doc = new Document(fields);
  visit(doc, {
    Seq(_, node) {
      node.flow = true; // aliases: [Jane, J. Doe]
    },
  });
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

/** Render a page file: validated frontmatter in fixed key order, a blank line, then the body verbatim. */
export function serializePage(frontmatter: PageFrontmatter, body: string): string {
  const valid = validateFrontmatter(frontmatter, frontmatter.slug || 'page');
  return `---\n${stringifyFrontmatter(orderedFields(valid))}---\n\n${body}`;
}

/** `Jane Doe` -> `Jane-Doe`. Keeps case; throws `PathSafetyError` when nothing usable remains. */
export function slugify(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s-]+/gu, '')
    .replace(/[\s-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .normalize('NFC'); // recompose scripts (e.g. Hangul) that NFKD split into letters
  if (!slug) {
    throw new PathSafetyError(title, 'cannot build a file name from this title; it needs at least one letter or digit');
  }
  return slug;
}
