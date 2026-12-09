import { equal, match, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { findTestLine, findTestTargets, parseTestSuggestion } from '../src/model/testSuggestion';

const file = 'test/pricing.test.ts';
const content = [
  "import { test as check } from 'node:test';",
  "import { strictEqual as equals } from 'node:assert/strict';",
  "import { qualifiesForFreeShipping as free } from '../src/pricing';",
  "",
].join('\n');
const targets = findTestTargets('src/pricing.ts', [{ file, content }]);
const response = { file, title: 'Free shipping at the exact threshold', function: 'free', args: [5000], expected: true };

test('the model can choose a listed test file and the extension renders one assertion', () => {
  const suggestion = parseTestSuggestion(JSON.stringify(response), targets);
  equal(suggestion.file, file);
  equal(suggestion.original, content);
  match(suggestion.code, /equals\(free\(5000\), true\)/);
  match(suggestion.code, /check\("Free shipping at the exact threshold"/);
});

test('a test proposal cannot choose another file, invoke arbitrary code, or duplicate a title', () => {
  for (const edit of [{ file: '../outside.ts' }, { function: 'eval' }, { args: [{ code: 'eval()' }] }]) {
    throws(() => parseTestSuggestion(JSON.stringify({ ...response, ...edit }), targets));
  }
  const duplicates = findTestTargets('src/pricing.ts', [{
    file, content: content + 'check("Free shipping at the exact threshold", () => {});',
  }]);
  throws(() => parseTestSuggestion(JSON.stringify(response), duplicates), /already exists/);
});

test('the added test can be found after formatting changes its line and quotes', () => {
  const saved = '// Reformatted file\r\n' + content + '\r\n\r\n' +
    `check('${response.title}', () => {\r\n  equals(free(5000), true);\r\n});\r\n`;
  equal(findTestLine(file, saved, response.title), 7);
  equal(findTestLine(file, saved, 'Absent'), undefined);
});
