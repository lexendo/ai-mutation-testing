import { cp, lstat, mkdtemp, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { MutationProposal } from '../model/mutationProposal';
import type { ReportedTestResult } from '../testing/testReport';

type Phase = 'baseline' | 'mutant';
interface MutationRun {
  baseline: ReportedTestResult;
  mutant?: ReportedTestResult;
}
type WorkspaceMutation = MutationProposal & { file?: string };

interface WorkspaceSource {
  file: string;
  source: string;
}

interface WorkspaceRunOptions {
  runTests: (cwd: string, phase: Phase) => Promise<ReportedTestResult>;
  onBaseline?: (result: ReportedTestResult) => void;
  isCancelled?: () => boolean;
  addedTest?: { file: string; original: string; append: string };
}

export const isSupportedSource = (file: string): boolean => /\.[cm]?[jt]sx?$/i.test(file);
export const isTestFile = (file: string): boolean => /(?:^|\.)(?:test|spec)\.[cm]?[jt]sx?$/i.test(file);

export async function runWorkspaceMutation(
  workspace: string,
  selection: WorkspaceSource | readonly WorkspaceSource[],
  options: WorkspaceRunOptions & { propose: (cwd: string) => Promise<WorkspaceMutation> }
): Promise<MutationRun> {
  const { baseline, mutants } = await runWorkspaceMutations(workspace, selection, {
    ...options,
    propose: async (cwd) => [await options.propose(cwd)],
  });
  return mutants.length ? { baseline, mutant: mutants[0] } : { baseline };
}

export async function runWorkspaceMutations<T extends WorkspaceMutation>(
  workspace: string,
  selection: WorkspaceSource | readonly WorkspaceSource[],
  options: WorkspaceRunOptions & {
    propose: (cwd: string) => Promise<readonly T[]>;
    onMutantStart?: (mutation: T, index: number, total: number) => void;
    onMutantResult?: (mutation: T, result: ReportedTestResult, baseline: ReportedTestResult) => void;
  }
): Promise<{ baseline: ReportedTestResult; mutants: ReportedTestResult[] }> {
  // Keep the same parent so references to shared configuration still resolve.
  const root = await realpath(workspace);
  const parent = dirname(root);
  const sources = 'file' in selection ? [selection] : selection;
  const copy = await mkdtemp(join(parent, '.mutation-lens-run-'));

  try {
    const targets = new Map(sources.map(({ file, source }) => {
      const target = resolve(copy, file);
      const localPath = relative(copy, target);
      if (!isInside(localPath) || !isSupportedSource(localPath)) {
        throw new Error('Choose a TypeScript or JavaScript source file inside the workspace.');
      }
      return [file, { target, localPath, source }] as const;
    }));
    await cp(root, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: async (source) => {
        if (options.isCancelled?.()) return false;
        const name = basename(source);
        if (name === '.git' || name.startsWith('.mutation-lens-run-')) return false;
        const info = await lstat(source);
        if (info.isSymbolicLink()) {
          try {
            const link = await readlink(source);
            return !isAbsolute(link)
              && isInside(relative(root, await realpath(source)))
              && isInside(relative(copy, resolve(copy, relative(root, dirname(source)), link)));
          } catch { return false; }
        }
        return info.isDirectory() || info.isFile();
      },
    });

    const mutants: ReportedTestResult[] = [];
    if (options.isCancelled?.()) return { baseline: { status: 'interrupted' }, mutants };
    for (const { target, localPath, source } of targets.values()) {
      await verifySource(copy, target, localPath, source);
    }
    if (options.addedTest) {
      const test = options.addedTest;
      const testPath = resolve(copy, test.file);
      const testLocal = relative(copy, testPath);
      if (!isInside(testLocal) || !isTestFile(testLocal)) {
        throw new Error('The proposed test must target a test file inside the workspace.');
      }
      await verifySource(copy, testPath, testLocal, test.original);
      await writeFile(testPath, test.original + test.append, 'utf8');
    }
    if (options.isCancelled?.()) return { baseline: { status: 'interrupted' }, mutants };
    const baseline = await options.runTests(copy, 'baseline');
    options.onBaseline?.(baseline);
    if (baseline.status !== 'passed' || options.isCancelled?.()) return { baseline, mutants };

    const mutations = await options.propose(copy);
    for (const [index, mutation] of mutations.entries()) {
      if (options.isCancelled?.()) break;
      const selected = targets.get(mutation.file ?? (sources.length === 1 ? sources[0].file : ''));
      if (!selected) throw new Error('The mutation must target one of the selected source files.');
      for (const { target, localPath, source } of targets.values()) {
        await verifySource(copy, target, localPath, source);
      }
      if (options.isCancelled?.()) break;
      await writeFile(selected.target, mutation.updatedSource, 'utf8');
      options.onMutantStart?.(mutation, index + 1, mutations.length);
      const result = await options.runTests(copy, 'mutant');
      mutants.push(result);
      options.onMutantResult?.(mutation, result, baseline);
      if (result.status === 'interrupted' || options.isCancelled?.()) break;
      if (index + 1 < mutations.length) {
        // Verify the path before restoring, since the test command ran in this copy.
        await verifySource(copy, selected.target, selected.localPath, mutation.updatedSource,
          'The test command changed the mutated source. Remaining mutations were skipped.');
        await writeFile(selected.target, selected.source, 'utf8');
      }
    }
    return { baseline, mutants };
  } finally {
    if (dirname(resolve(copy)) === parent) {
      await rm(copy, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

function isInside(path: string): boolean {
  return Boolean(path) && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

export async function assertMutationSourceCurrent(workspace: string, { file, source }: WorkspaceSource): Promise<void> {
  const root = await realpath(workspace);
  const target = resolve(root, file);
  const localPath = relative(root, target);
  const message = `${file} changed or is missing. Save your changes and rerun the mutation before suggesting a test.`;
  if (!isInside(localPath)) throw new Error(message);
  await verifySource(root, target, localPath, source, message);
}

async function verifySource(
  root: string, target: string, localPath: string, expected: string,
  message = 'The source changed. Save the file and select the code again.'
): Promise<void> {
  const directory = await realpath(root);
  try {
    if (relative(directory, await realpath(target)) === localPath && await readFile(target, 'utf8') === expected) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') throw error;
  }
  throw new Error(message);
}
