import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { MutationInput, MutationRange } from '../model/mutationContext';
import { isSupportedSource, isTestFile } from '../mutation/workspaceMutation';

const exec = promisify(execFile);
const diffOptions = ['--find-renames', '--relative', '--no-ext-diff', '--no-textconv', '--no-color'];

export async function readWorkingTreeChanges(workspace: string, signal?: AbortSignal): Promise<MutationInput[]> {
  const git = async (...args: string[]) => (await exec('git', ['--literal-pathspecs', ...args], {
    cwd: workspace, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, signal,
  })).stdout;
  const [tracked, untracked] = await Promise.all([
    git('diff', ...diffOptions, '--name-status', '--diff-filter=AMR', '-z', 'HEAD', '--', '.'),
    git('ls-files', '--others', '--exclude-standard', '-z', '--', '.'),
  ]);
  const trackedFiles = new Map<string, string[]>();
  const entries = tracked.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length;) {
    const status = entries[i++];
    const previousPath = entries[i++];
    if (status.startsWith('R')) {
      const currentPath = entries[i++];
      trackedFiles.set(currentPath, [previousPath, currentPath]);
    } else {
      trackedFiles.set(previousPath, [previousPath]);
    }
  }
  const files = [...new Set([...trackedFiles.keys(), ...untracked.split('\0').filter(Boolean)])].sort();
  const changes: MutationInput[] = [];
  for (const file of files) {
    signal?.throwIfAborted();
    if (!isSupportedSource(file) || isTestFile(file)) continue;
    const path = join(workspace, file);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info?.isFile()) continue;
    const source = await readFile(path, 'utf8');
    const paths = trackedFiles.get(file);
    const ranges = paths
      ? changedRanges(source, await git('diff', ...diffOptions, '--unified=0', 'HEAD', '--', ...paths), file)
      : [{ start: 0, end: source.length, previous: '' }];
    if (ranges.length && source.trim()) changes.push({ file, source, ranges });
  }
  return changes;
}

function changedRanges(source: string, patch: string, file: string): MutationRange[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  offsets.push(source.length);
  const ranges: MutationRange[] = [];
  let newLine = 0;
  let removed: string[] = [];
  let added: string[] = [];
  const saveHunk = () => {
    if (!added.length) return;
    const start = offsets[newLine - 1];
    const end = offsets[newLine - 1 + added.length];
    if (start === undefined || end === undefined ||
        source.slice(start, end).replace(/\r?\n$/, '').replace(/\r\n/g, '\n') !== added.join('\n')) {
      throw new Error('The saved source changed while reading Git changes in ' + file + '. Run again.');
    }
    ranges.push({ start, end, previous: removed.join('\n') });
  };
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      saveHunk();
      newLine = Number(hunk[1]);
      removed = [];
      added = [];
    } else if (newLine > 0) {
      if (line.startsWith('+')) added.push(line.slice(1));
      if (line.startsWith('-')) removed.push(line.slice(1));
    }
  }
  saveHunk();
  return ranges;
}
