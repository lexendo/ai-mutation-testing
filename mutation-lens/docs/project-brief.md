# Mutation Lens project brief

## Purpose and scope

Mutation Lens is a VS Code extension and master's thesis prototype for targeted, model-assisted mutation testing. It helps developers see whether their existing tests detect a small change in behavior before they commit or submit their code for review. The sidebar is the main interface. The workflow should be easy to set up and give feedback quickly using the project's existing test command.

The first version and its evaluation focus on **TypeScript**. The prototype also accepts supported JavaScript source files. Mutation execution uses a project-provided command, while source analysis and test reporting depend on the language and runner.

## Current workflow

1. **Choose the scope.** Use **Test Code** for an editor selection or **Test Current Changes** for saved changes against HEAD. The Git workflow includes staged and unstaged edits and new, non-ignored TypeScript or JavaScript source files. Its mutation targets are added or modified lines in the current version.
2. **Run the baseline.** Lens remembers the last test command per project. It prepares a temporary copy and runs the command before requesting a mutation. The model run proceeds after a successful baseline.
3. **Request a mutation.** Both entry points share context preparation. Lens groups edits by function and includes surrounding code, along with a short before-and-after snippet for Git changes. Large scopes are split into batches sized to the model's context limit. The current prompt includes all discovered JavaScript and TypeScript test files.
4. **Validate and test mutations.** **Single** tests one mutation by default. **Auto** tests up to ten independently justified mutations. Lens validates the edit range and syntax, skips duplicates, and runs each selected mutation in the temporary copy using the same test command. It restores the source between test invocations and records each outcome separately.
5. **Follow up on the result.** Clicking **Run mutations** again uses the selected mode and excludes exact repeats for the current scope. Users can reopen **Earlier results** from the current workspace session. For a surviving mutation, **Suggest Test** can propose an assertion for a supported Node test file. Lens checks that the source still matches the recorded run and uses the original test command to verify that the assertion passes on the original code and is the identified failure on the mutant. The user can then add the verified test to the workspace.

Test output determines whether a mutation was caught or survived. When a failing command cannot be attributed to a test failure, the result is reported as unverified. A survivor can point to behavior worth testing.

## Development priorities

- Make the sidebar easy to use when a run produces multiple results.
- Refine the prompt using examples from actual runs. Use baseline execution data to choose which tests to send to the model. When the runner provides per-test coverage, prefer executed tests that reach the mutation scope.
- Explore an optional Git comparison base beyond HEAD. Evaluate workspace copy preparation, dependency reuse, and cleanup on larger repositories.

## Thesis evaluation

The prototype and its workflow come first. Evaluation should measure setup effort, time to feedback, model usage, and how often the results reveal a specific gap that a verified test can cover. A later comparison can test whether giving the model relevant test context improves its mutation proposals. The evaluation design and repository sample are open.

Meta's ACH work informs the combination of targeted mutations and tests that catch them. Mutation Lens applies that idea to an interactive review workflow for developer-selected code and local Git changes. Per-test coverage in StrykerJS is a reference for the planned test-context selection.
