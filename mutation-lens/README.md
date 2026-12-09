# Mutation Lens

Mutation Lens is a VS Code extension for targeted mutation testing. The sidebar
shows the selected code, test command, model proposal, and test results.

## Code layout

- `src/sidebar/` handles editor selections, webview messages, and UI state.
- `src/mutation/` runs model-guided mutations and manages temporary workspace copies.
- `src/model/` builds prompts, validates replies, and calls the VS Code model API.
- `src/testing/` finds test context, runs commands, interprets results, and verifies or adds suggested tests.
- `media/` holds the sidebar template and styles.

## Try it locally

1. Run `npm ci` in `mutation-lens/` with Node.js 18.17 or newer. Use VS Code 1.91 or newer with an available chat model, such as GitHub Copilot.
2. Open either the thesis repository or `mutation-lens/` in VS Code and press **F5** with **Run Mutation Lens**. Open a TypeScript or JavaScript project with tests in the development window.
3. Open `src/pricing.ts` and select the line with `subtotalInCents >= 5_000`.
   Right-click and choose **Mutation Lens: Test Code**.
4. Open **Run settings** using the gear in the sidebar, enter `npm run test`,
   and save. Click **Run mutations**. Keep **Single** for one mutation
   or choose **Auto · up to 10** to test a variable number of candidates. Allow model
   access if VS Code prompts you. The sidebar shows the baseline and each mutation outcome.
5. After a mutation survives, click **Suggest test**. Review the test and its
   destination, then click **Add test** once verification succeeds.
6. Click **Run mutations** again to look for new edits with the current mode.
   Click a result to see its diff in place. Open **Earlier results** to revisit
   previous runs in the current VS Code session. For an earlier survivor, **Suggest test** uses its original
   mutation and test command. If the source file changed, rerun the mutation first.

Click a file and line in the sidebar to jump to the selection, mutation, or added
test in your workspace. Failed test names are clickable when TAP reports a
location that Lens can open in the workspace.

## Test saved Git changes

Choose **Test Current Changes** in the sidebar or **Mutation Lens: Test Current
Changes** from the Command Palette. Open **Show changes** and expand a file to see its changed lines
and click a line number to open it in the editor. Select **Run mutations**
to test the current saved changes. Lens reads
saved changes against `HEAD`, including staged and unstaged edits and new,
non-ignored JS/TS source files. It groups the editable ranges by function and
sends larger selections in batches sized to the model's context limit. It runs
the baseline once and tests the selected mutations in the temporary copy.

If you have a local playground, open it in the extension development window.

Test suggestions use the prompt in `src/model/testSuggestion.ts`. The model
chooses an existing test file from the run and a function it already imports
from the mutated module. Mutation Lens assembles one assertion, confirms it
passes on the original and fails on the mutation, then appends it to the real
file only when you click **Add test**.

Model runs work on supported TypeScript or JavaScript selections in a local
workspace. Enter the repository's existing test command and install its usual
dependencies first. There is no Mutation Lens test helper to add to the project.
Model runs stop on a failed baseline, before contacting the model.
The prompt in `src/model/mutationPrompt.ts` sends the selected or changed code,
the enclosing function when it fits (otherwise the affected block and function
signature where available), and all detected JS/TS test and spec files. Test discovery
skips hidden directories, dependencies and build output. Large test suites may
exceed the selected model's context limit. Each model proposal specifies a local
edit with an original fragment and a replacement. The extension checks that
the fragment occurs once within the selection, validates syntax, and skips
duplicates. It applies one edit at a time in a temporary sibling copy, restores
the edited file between mutations, and removes the copy afterward. Build
output and caches in the copy can be reused by the test command. Lens skips Git metadata and
links that cannot be copied without referencing the original workspace. Commands
that depend on those files may need additional support. The sidebar remembers
the last command per project.

Run `npm run build` from `mutation-lens/` to compile the extension outside
VS Code.
For model runs, the extension captures output under **Output → Mutation Lens**.
It can name failures from Node's TAP output. Other commands still run, but
nonzero exits without a recognized report are unverified. Adding a suggested
test requires a report that identifies that exact failing test.

Run `npm test` in `mutation-lens/` to verify the extension.
