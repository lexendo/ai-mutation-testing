import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { classifyReportedTests, parseTapReport, type ReportedTestResult } from './testReport';

const maxCaptured = 2_000_000;

export async function runWorkspaceTests(
  command: string, cwd: string, phase: 'baseline' | 'mutant',
  token: vscode.CancellationToken, output: vscode.OutputChannel, originalWorkspace?: string
): Promise<ReportedTestResult> {
  const controller = new AbortController();
  const listener = token.onCancellationRequested(() => controller.abort());
  if (token.isCancellationRequested) controller.abort();
  output.appendLine(`\n[${phase}] ${command}`);
  output.show(true);
  try {
    const result = await captureTestCommand(command, cwd, controller.signal, (text) => output.append(text));
    if (originalWorkspace && result.status === 'failed' && result.failedTestLocations) {
      // The runner can report generated files that only exist in the temporary copy.
      result.failedTestLocations = await Promise.all(result.failedTestLocations.map(async (location) =>
        location && (await stat(join(originalWorkspace, location.file)).catch(() => undefined))?.isFile()
          ? location : null));
    }
    return result;
  } finally {
    listener.dispose();
  }
}

export async function captureTestCommand(
  command: string, cwd: string, signal?: AbortSignal, log: (text: string) => void = () => {}
): Promise<ReportedTestResult> {
  if (signal?.aborted) return { status: 'interrupted' };
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // A new command is independent of any parent Node test runner.
    const child = spawn(command, {
      cwd, env, shell: true, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let truncated = false;
    const capture = (text: string): void => {
      log(text);
      if (output.length + text.length <= maxCaptured) output += text;
      else truncated = true;
    };
    child.stdout.setEncoding('utf8').on('data', capture);
    child.stderr.setEncoding('utf8').on('data', log);

    const cancel = (): void => {
      if (!child.pid || child.exitCode !== null) return;
      if (windows) {
        const stop = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore',
        });
        stop.once('error', () => child.kill());
        stop.once('exit', (code) => { if (code !== 0) child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    function cleanup(): void { signal?.removeEventListener('abort', cancel); }
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code) => {
      cleanup();
      resolve(classifyReportedTests(signal?.aborted ? undefined : code ?? undefined,
        truncated ? undefined : parseTapReport(output, cwd)));
    });
  });
}
