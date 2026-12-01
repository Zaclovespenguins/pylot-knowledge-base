import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import pkg from '../../package.json' with { type: 'json' };

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Anchored to statement starts so prose like "from 'x'" inside tool descriptions is ignored.
const IMPORT_RE = /^(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const allowed = new Set([...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies)]);

/** `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

describe('package boundary', () => {
  const files = sourceFiles(srcDir);

  it('has source files to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('never imports outside src/ or an undeclared package', () => {
    const violations: string[] = [];
    for (const file of files) {
      for (const match of readFileSync(file, 'utf8').matchAll(IMPORT_RE)) {
        const specifier = match[1] ?? match[2] ?? match[3];
        if (specifier!.startsWith('.')) {
          if (!resolve(dirname(file), specifier!).startsWith(srcDir)) violations.push(`${relative(srcDir, file)} -> ${specifier}`);
        } else if (!specifier!.startsWith('node:') && !allowed.has(packageName(specifier!))) {
          violations.push(`${relative(srcDir, file)} -> ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
