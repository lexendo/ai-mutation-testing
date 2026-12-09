import { deepStrictEqual, equal, match, throws } from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseMutationProposal, requestValidatedProposal } from '../src/model/mutationProposal';
import { prepareMutationBlocks } from '../src/model/mutationContext';
import { buildMutationMessages } from '../src/model/mutationPrompt';
import { classifyReportedTests, parseTapReport } from '../src/testing/testReport';
import { readWorkspaceTestContext } from '../src/testing/testContext';

const source = 'const note = "x >= 5";\nexport function eligible(x: number, premium: boolean) {\n  return x >= 5 || premium;\n}\n';
const start = source.lastIndexOf('return');
const end = source.indexOf(';', start) + 1;
const scope = { file: 'src/example.ts', source, start, end };
const premiumMutation = JSON.stringify({
  original: 'x >= 5 || premium', replacement: 'x >= 5', reason: 'Remove eligibility for premium users below the threshold.',
});

test('the model can replace an entire expression inside the selection', () => {
  const proposal = parseMutationProposal(premiumMutation, scope);
  equal(proposal.updatedSource, 'const note = "x >= 5";\nexport function eligible(x: number, premium: boolean) {\n  return x >= 5;\n}\n');
  equal(proposal.before, '  return x >= 5 || premium;');
  equal(proposal.after, '  return x >= 5;');
});

test('proposals must match one selected fragment and produce valid syntax', () => {
  const payload = (original: string, replacement: string) => JSON.stringify({ original, replacement, reason: 'Change eligibility.' });
  throws(() => parseMutationProposal('try changing the threshold', scope), /valid JSON/);
  throws(() => parseMutationProposal(payload('const note', 'let note'), scope), /inside the allowed edit range/);
  throws(() => parseMutationProposal(payload('x >= 5', 'x > 5'), { ...scope, start: 0 }), /multiple places/);
  throws(() => parseMutationProposal(payload('x >= 5', 'x >= 5'), scope), /must change/);
  throws(() => parseMutationProposal(payload('x >= 5', ')'), scope), /invalid syntax/);
  equal(parseMutationProposal(payload(' || premium', ''), scope).after, '  return x >= 5;');
});

test('a multiline proposal points to the first changed line in the original file', () => {
  const source = 'export function eligible(x: number) {\r\n  const limit = 5;\r\n  return x >= limit;\r\n}\r\n';
  const original = '  const limit = 5;\n  return x >= limit;';
  const response = JSON.stringify({ original, replacement: original.replace('>=', '>'), reason: 'Exclude the boundary.' });
  equal(parseMutationProposal(response, { file: 'src/eligible.ts', source, start: 0, end: source.length }).line, 3);
});

test('a different fragment cannot repeat an already tried mutant', () => {
  const first = parseMutationProposal(premiumMutation, scope);
  const tried = new Set([first.editKey]);
  const sameMutation = '{"original":" || premium","replacement":"","reason":"Remove the override."}';
  const differentMutation = '{"original":"x >= 5","replacement":"x > 5","reason":"Exclude the boundary."}';
  throws(() => parseMutationProposal(sameMutation, scope, tried), /already tried/);
  equal(parseMutationProposal(differentMutation, scope, tried).after, '  return x > 5 || premium;');
});

test('one JSON proposal can be surrounded by prose and a Markdown fence', () => {
  const payload = '{"original":">=","replacement":">","reason":"Check the {boundary}."}';
  const fence = String.fromCharCode(96).repeat(3);
  const response = ['Here is one change:', fence + 'json', payload, fence, 'Use it to test the boundary.'].join('\n');
  equal(parseMutationProposal(response, scope).reason, 'Check the {boundary}.');
  throws(() => parseMutationProposal(payload + '\n' + payload, scope));
});

test('an invalid proposal gets exactly one repair request', async () => {
  const attempts: (string | undefined)[] = [];
  const result = await requestValidatedProposal((answer) => parseMutationProposal(answer, scope), async (validationError) => {
    attempts.push(validationError);
    return validationError ? premiumMutation : 'no JSON';
  });
  deepStrictEqual(attempts, [undefined, 'The model did not return a valid JSON mutation.']);
  equal(result.after, '  return x >= 5;');
});

test('the mutation prompt includes every discovered test file in full', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'mutation-lens-context-'));
  const tests = [
    { file: 'a.test.ts', content: '/* ' + 'x'.repeat(7_000) + ' */\nexport const boundary = 5;' },
    { file: 'b.spec.ts', content: '// second test' },
    { file: 'c.test.js', content: '// third test' },
    { file: 'd.test.ts', content: '// fourth test' },
    { file: 'e.test.ts', content: '// fifth test' },
  ];
  const paths = [...tests.map(({ file }) => file), 'helper.ts'];
  t.after(async () => {
    for (const file of paths) await unlink(join(workspace, file));
    await rmdir(workspace);
  });
  for (const { file, content } of tests) await writeFile(join(workspace, file), content, 'utf8');
  await writeFile(join(workspace, 'helper.ts'), 'export const helper = true;', 'utf8');

  const blocks = prepareMutationBlocks([{ ...scope, ranges: [{ start, end }] }]);
  const [instructions, input] = buildMutationMessages(blocks, await readWorkspaceTestContext(workspace, scope.file), []);
  match(instructions, /contiguous original fragment/);
  const context = JSON.parse(input);
  equal(context.blocks[0].allowed[0].current, source.slice(start, end));
  equal(context.blocks[0].code, 'export function eligible(x: number, premium: boolean) {\n  return x >= 5 || premium;\n}');
  deepStrictEqual(context.tests.map(({ file }: { file: string }) => file), tests.map(({ file }) => file));
  equal(context.tests[0].content, tests[0].content);
});

test('test failures and setup failures produce different outcomes', () => {
  deepStrictEqual(classifyReportedTests(1, {
    passed: 2, failedTests: ['threshold'], infrastructureFailure: false,
  }), { status: 'failed', passed: 2, failedTests: ['threshold'] });
  equal(classifyReportedTests(1, undefined).status, 'unverified');
  deepStrictEqual(classifyReportedTests(0, undefined), { status: 'passed', failedTests: [] });
  equal(classifyReportedTests(1, {
    passed: 0, failedTests: ['file could not load'], infrastructureFailure: true,
  }).status, 'unverified');
  equal(classifyReportedTests(0, {
    passed: 0, failedTests: [], infrastructureFailure: false,
  }).status, 'unverified');
  equal(classifyReportedTests(undefined, undefined).status, 'interrupted');
});

test('TAP locations are relative to the run workspace and skip external files', () => {
  const cwd = resolve(tmpdir(), 'mutation-lens-run');
  const first = join(cwd, 'checks', "threshold one's.test.js");
  const second = pathToFileURL(join(cwd, 'checks', 'other.test.js'));
  const outside = resolve(cwd, '..', 'external.test.js');
  const tap = [
    'TAP version 13',
    'not ok 1 - threshold', "  location: '" + first.replaceAll("'", "''") + ":4:1'",
    'not ok 2 - other case', '  location: ' + JSON.stringify(second.href + ':7:2'),
    'not ok 3 - external test', "  location: '" + outside + ":1:1'",
    'not ok 4 - file only', "  location: '" + join(cwd, 'checks', 'file.test.js') + "'",
    '# pass 0', '# fail 4',
  ].join('\n');
  deepStrictEqual(classifyReportedTests(1, parseTapReport(tap, cwd)), {
    status: 'failed', passed: 0, failedTests: ['threshold', 'other case', 'external test', 'file only'],
    failedTestLocations: [
      { file: "checks/threshold one's.test.js", line: 4 },
      { file: 'checks/other.test.js', line: 7 },
      null,
      { file: 'checks/file.test.js' },
    ],
  });
});
