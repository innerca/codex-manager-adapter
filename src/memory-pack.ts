import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MemoryPack, MemoryPackEntry } from './types.js';

/**
 * Sources of repo-local context, ordered by priority.
 */
const MEMORY_SOURCES = [
  '.codex/memory/project.md',
  '.codex/memory/decisions.md',
  '.codex/memory/preferences.md',
  '.codex/memory/active-task.md',
  'CLAUDE.md',
  'README.md',
];

/**
 * Build a compact memory/context pack from repo-local sources.
 *
 * Reads known memory files from the repo root. Missing files are silently skipped.
 * Returns a MemoryPack with individual entries and a formatted string suitable for
 * inclusion in worker prompts.
 */
export async function buildMemoryPack(repoPath: string): Promise<MemoryPack> {
  const entries: MemoryPackEntry[] = [];

  for (const source of MEMORY_SOURCES) {
    const content = await tryReadFile(join(repoPath, source));
    if (content !== null && content.trim().length > 0) {
      entries.push({ source, content: content.trim() });
    }
  }

  const formatted = formatPack(entries);
  return { entries, formatted };
}

/**
 * Build a memory pack with only the sources that exist, skipping filesystem.
 * Mainly useful when repo_path is not available.
 */
export function buildMemoryPackFromText(sources: Record<string, string>): MemoryPack {
  const entries: MemoryPackEntry[] = [];

  for (const source of MEMORY_SOURCES) {
    const content = sources[source];
    if (content?.trim()) {
      entries.push({ source, content: content.trim() });
    }
  }

  const formatted = formatPack(entries);
  return { entries, formatted };
}

function formatPack(entries: MemoryPackEntry[]): string {
  if (entries.length === 0) {
    return '(no repo-local context files found)';
  }

  const parts: string[] = [];
  for (const entry of entries) {
    parts.push(`--- ${entry.source} ---`);
    parts.push(entry.content);
    parts.push('');
  }

  return parts.join('\n').trim();
}

async function tryReadFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}
