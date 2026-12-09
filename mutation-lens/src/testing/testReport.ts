import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

interface FailedTestLocation {
  file: string;
  line?: number;
}

export interface TestReport {
  passed: number;
  failedTests: string[];
  failedTestLocations?: (FailedTestLocation | null)[];
  infrastructureFailure: boolean;
}

export type ReportedTestResult =
  | { status: 'passed'; passed?: number; failedTests: [] }
  | { status: 'failed'; passed: number; failedTests: string[]; failedTestLocations?: (FailedTestLocation | null)[] }
  | { status: 'unverified'; exitCode: number }
  | { status: 'interrupted' };

export function parseTapReport(output: string, cwd: string): TestReport | undefined {
  const tap = output.slice(output.lastIndexOf('\nTAP version ') + 1);
  if (!/^TAP version \d+/m.test(tap)) return;
  const passed = /^# pass (\d+)\s*$/m.exec(tap);
  const failed = /^# fail (\d+)\s*$/m.exec(tap);
  if (!passed || !failed) return;
  const failures = [...tap.matchAll(/^[ \t]*not ok \d+ - (.+)\r?$/gm)].map(([line, name], index, matches) => {
    const start = (matches[index].index ?? 0) + line.length;
    const next = /^(?:[ \t]*(?:not )?ok \d+ - |# )/m.exec(tap.slice(start));
    const details = tap.slice(start, next ? start + next.index : undefined);
    return { name: name.trim(), details };
  }).filter(({ details }) => !/failureType:\s*['"]?subtestsFailed\b/.test(details));
  const locations = failures.map(({ details }) => parseTapLocation(details, cwd));
  return {
    passed: Number(passed[1]),
    failedTests: failures.map(({ name }) => name),
    ...(locations.some(Boolean) && { failedTestLocations: locations }),
    infrastructureFailure: failures.length !== Number(failed[1]) || failures.some(({ details }) =>
      /(?:^|\n)\s*exitCode:|failureType:\s*['"]?(?:cancelledByParent|testTimeoutFailure)\b/.test(details)),
  };
}

export function classifyReportedTests(
  exitCode: number | undefined, report: TestReport | undefined
): ReportedTestResult {
  if (exitCode === undefined) return { status: 'interrupted' };
  if (exitCode === 0 && !report) return { status: 'passed', failedTests: [] };
  if (report && !report.infrastructureFailure) {
    const { passed, failedTests, failedTestLocations } = report;
    if (exitCode === 0 && passed > 0 && !failedTests.length) return { status: 'passed', passed, failedTests: [] };
    if (exitCode === 1 && failedTests.length) {
      return { status: 'failed', passed, failedTests, ...(failedTestLocations && { failedTestLocations }) };
    }
  }
  return { status: 'unverified', exitCode };
}

function parseTapLocation(details: string, cwd: string): FailedTestLocation | null {
  let location = /^[ \t]+location:[ \t]+(.+)$/m.exec(details)?.[1].trim();
  if (!location) return null;
  try {
    if (location.startsWith("'") && location.endsWith("'")) {
      location = location.slice(1, -1).replaceAll("''", "'");
    } else if (location.startsWith('"')) {
      const decoded: unknown = JSON.parse(location);
      if (typeof decoded !== 'string') return null;
      location = decoded;
    }
    const coordinates = /:(\d+)(?::\d+)?$/.exec(location);
    const path = coordinates ? location.slice(0, coordinates.index) : location;
    if (!path || path.includes('\0')) return null;
    const absolute = path.startsWith('file:') ? fileURLToPath(path) : resolve(cwd, path);
    const file = relative(cwd, absolute);
    if (!file || file === '..' || file.startsWith('..' + sep) || isAbsolute(file)) return null;
    const line = Number(coordinates?.[1]);
    return { file: file.split(sep).join('/'), ...(Number.isSafeInteger(line) && line > 0 && { line }) };
  } catch {
    return null;
  }
}
