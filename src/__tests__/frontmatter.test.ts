import { describe, expect, it } from 'vitest';

import { PathSafetyError } from '../errors.js';
import {
  formatTimestamp,
  pageFrontmatterSchema,
  parsePage,
  serializePage,
  slugify,
  splitPage,
} from '../frontmatter.js';
import type { PageFrontmatter } from '../types.js';

function janeFrontmatter(overrides: Partial<PageFrontmatter> = {}): PageFrontmatter {
  return {
    title: 'Jane Doe',
    description: 'Friend from the book club',
    created: '2026-01-02T03:04:05Z',
    updated: '2026-01-03T04:05:06Z',
    slug: 'Jane-Doe',
    original_source: 'email',
    aliases: ['Jane', 'J. Doe'],
    staleness: 3,
    tags: ['person', 'friend'],
    ...overrides,
  };
}

describe('serializePage / parsePage', () => {
  it('writes fixed key order, flow arrays, unquoted ISO timestamps, and omits an empty email', () => {
    const text = serializePage(janeFrontmatter({ email: '' }), '# Jane Doe\n');
    expect(text).toBe(
      [
        '---',
        'title: Jane Doe',
        'description: Friend from the book club',
        'created: 2026-01-02T03:04:05Z',
        'updated: 2026-01-03T04:05:06Z',
        'slug: Jane-Doe',
        'original_source: email',
        'aliases: [Jane, J. Doe]',
        'staleness: 3',
        'tags: [person, friend]',
        '---',
        '',
        '# Jane Doe',
        '',
      ].join('\n'),
    );
  });

  it('places a non-empty email between aliases and staleness', () => {
    const text = serializePage(janeFrontmatter({ email: 'jane.doe@example.com', tags: [] }), '');
    expect(text).toContain('aliases: [Jane, J. Doe]\nemail: jane.doe@example.com\nstaleness: 3\ntags: []\n---\n');
  });

  it('round trips and keeps ISO timestamps as strings', () => {
    const frontmatter = janeFrontmatter({ email: 'jane.doe@example.com' });
    const body = '# Jane Doe\n\n- 2026-01-02: Likes hiking\n';
    const parsed = parsePage(serializePage(frontmatter, body));
    expect(parsed).toEqual({ frontmatter, body });
    expect(typeof parsed.frontmatter.created).toBe('string');
    expect(typeof parsed.frontmatter.updated).toBe('string');
  });

  it('round trips special characters, quoting values that need it', () => {
    const frontmatter = janeFrontmatter({
      title: 'Doe: "Jane" #1',
      description: "It's a note: with # and | and\na second line",
      aliases: ['[[People/Sam-Example]]', 'Doe, Jane', 'true', '01234', 'null', 'Zoë'],
      tags: ['a: b', '- dash'],
    });
    const body = 'Text with --- inside\n---\nand a fence-like line\n';
    const text = serializePage(frontmatter, body);
    expect(text).toContain('"[[People/Sam-Example]]"');
    expect(parsePage(text)).toEqual({ frontmatter, body });
  });

  it('round trips empty and leading-blank-line bodies exactly', () => {
    for (const body of ['', '\n', '\n\nIndented start\n', 'No trailing newline']) {
      expect(parsePage(serializePage(janeFrontmatter(), body)).body).toBe(body);
    }
  });

  it('parses hand-written pages: unquoted dates, scalar aliases, missing lists, CRLF', () => {
    const text = [
      '---',
      'title: Sam Example',
      'description: Neighbor',
      'created: 2026-01-02T03:04:05Z',
      'updated: 2026-01-02',
      'slug: Sam-Example',
      'original_source: conversation',
      'aliases: Sam',
      'staleness: 0',
      '---',
      'Body line',
    ].join('\r\n');
    const { frontmatter, body } = parsePage(text);
    expect(frontmatter.created).toBe('2026-01-02T03:04:05Z');
    expect(frontmatter.updated).toBe('2026-01-02');
    expect(frontmatter.aliases).toEqual(['Sam']);
    expect(frontmatter.tags).toEqual([]);
    expect(frontmatter.email).toBeUndefined();
    expect(body).toBe('Body line');
  });

  it('rejects staleness outside the integer range 0-10', () => {
    for (const staleness of [-1, 11, 2.5]) {
      const text = serializePage(janeFrontmatter(), '').replace('staleness: 3', `staleness: ${staleness}`);
      expect(() => parsePage(text)).toThrow(/staleness/);
      expect(() => serializePage(janeFrontmatter({ staleness }), '')).toThrow(/staleness/);
    }
    for (const staleness of [0, 10]) {
      expect(parsePage(serializePage(janeFrontmatter({ staleness }), '')).frontmatter.staleness).toBe(staleness);
    }
  });

  it('rejects missing fences, invalid YAML, and missing required fields', () => {
    expect(() => parsePage('title: Jane Doe\n')).toThrow(/frontmatter/);
    expect(() => parsePage('---\ntitle: [unclosed\n---\n')).toThrow(/YAML/);
    expect(() => parsePage('---\ntitle: A\ntitle: B\n---\n')).toThrow(/YAML/);
    expect(() => parsePage('---\n---\nbody')).toThrow(/title/);
    expect(() => parsePage('---\n- a\n- b\n---\n')).toThrow(/mapping/);
  });

  it('schema coerces a scalar list to one element and a missing list to []', () => {
    const parsed = pageFrontmatterSchema.parse({ ...janeFrontmatter(), aliases: 'Jane', tags: undefined });
    expect(parsed.aliases).toEqual(['Jane']);
    expect(parsed.tags).toEqual([]);
    const mixed = pageFrontmatterSchema.parse({ ...janeFrontmatter(), aliases: ['Jane', null, 2026, ' '] });
    expect(mixed.aliases).toEqual(['Jane', '2026']);
  });
});

describe('splitPage', () => {
  it('handles empty frontmatter, CRLF, and a missing body', () => {
    expect(splitPage('---\n---\nbody')).toEqual({ frontmatter: '', body: 'body' });
    expect(splitPage('---\r\na: 1\r\n---\r\nbody')).toEqual({ frontmatter: 'a: 1', body: 'body' });
    expect(splitPage('---\na: 1\n---')).toEqual({ frontmatter: 'a: 1', body: '' });
    expect(splitPage('---\na: 1\n---body')).toBeNull();
    expect(splitPage('no frontmatter')).toBeNull();
  });
});

describe('formatTimestamp', () => {
  it('is UTC with seconds and no milliseconds', () => {
    expect(formatTimestamp(new Date('2026-01-02T03:04:05.678-07:00'))).toBe('2026-01-02T10:04:05Z');
  });
});

describe('slugify', () => {
  it.each([
    ['Jane Doe', 'Jane-Doe'],
    ['  Jane   Doe  ', 'Jane-Doe'],
    ['Zoë Ñúñez', 'Zoe-Nunez'],
    ['Tom & Jerry', 'Tom-and-Jerry'],
    ['AT&T', 'AT-and-T'],
    ["Sam's Café (Downtown)!", 'Sams-Cafe-Downtown'],
    ['Dr. J. Doe', 'Dr-J-Doe'],
    ['--Jane -- Doe--', 'Jane-Doe'],
    ['Jane_Doe', 'JaneDoe'],
    ['../etc/passwd', 'etcpasswd'],
    ['Order #1234', 'Order-1234'],
  ])('%j -> %j', (title, slug) => {
    expect(slugify(title)).toBe(slug);
  });

  it('throws PathSafetyError when nothing usable remains', () => {
    for (const title of ['', '   ', '!!!', '---']) {
      expect(() => slugify(title)).toThrow(PathSafetyError);
    }
  });
});
