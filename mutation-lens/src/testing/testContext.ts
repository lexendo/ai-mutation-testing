import { open, readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { isTestFile } from '../mutation/workspaceMutation';

export async function readWorkspaceTestContext(
  workspace: string, sourceFile: string, mode: 'mutation' | 'suggestion' = 'mutation'
): Promise<{ file: string; content: string }[]> {
  const files: string[] = [];
  const pending = [''];
  const directoryLimit = mode === 'suggestion' ? 400 : Infinity;
  for (let visited = 0; visited < pending.length && visited < directoryLimit; visited++) {
    const directory = pending[visited];
    const entries = await readdir(join(workspace, directory), { withFileTypes: true });
    for (const entry of entries) {
      const path = posix.join(directory, entry.name);
      if (entry.isFile() && isTestFile(entry.name) && path !== sourceFile) files.push(path);
      if (entry.isDirectory() && !entry.name.startsWith('.') &&
          !['node_modules', 'dist', 'build', 'coverage', 'vendor'].includes(entry.name)) pending.push(path);
    }
  }
  if (mode === 'mutation') {
    const tests: { file: string; content: string }[] = [];
    for (const file of files.sort((a, b) => a.localeCompare(b))) {
      tests.push({ file, content: await readFile(join(workspace, file), 'utf8') });
    }
    return tests;
  }
  const name = posix.basename(sourceFile, posix.extname(sourceFile));
  const rank = (file: string): number => Number(posix.basename(file).startsWith(name + '.'));
  files.sort((a, b) => rank(b) - rank(a) || a.localeCompare(b));
  return Promise.all(files.slice(0, 4).map(async (file) => {
    const handle = await open(join(workspace, file), 'r');
    try {
      if ((await handle.stat()).size > 64_000) throw new Error(`${file} is too large for test suggestions.`);
      return { file, content: await handle.readFile('utf8') };
    } finally {
      await handle.close();
    }
  }));
}

