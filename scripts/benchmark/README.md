# Reproduce the PR #640 benchmark

Compare a baseline commit with the candidate CLI, with and without `--validatesyntax`.
The benchmark lives on a separate branch. It does not change the product or its dependencies.

## Run from the benchmark checkout

Use macOS or Linux with Node.js 22.13+, JDK 17–25, Hyperfine 2.0+, Git, tar and a POSIX shell.
Use a checkout with installed npm dependencies and both product commits available locally.
Choose trusted commits: the runner executes JavaScript and Java from both revisions.
Both must have the same `package-lock.json` as the benchmark checkout.

1. Download the [Jenkins Job DSL 1.93 archive](https://codeload.github.com/jenkinsci/job-dsl-plugin/tar.gz/refs/tags/job-dsl-1.93) as `job-dsl-1.93.tar.gz`.
2. Set `candidate` to the product commit under review, not the benchmark branch.
3. Run the following commands. The example uses the local PR #640 candidate tested with this runner.

```sh
baseline=2f860ef312c8ace064e259e32bc626625e22a079
candidate=c99484e9b93b134f5c9cf3321280170389287af6
node scripts/benchmark/run.js job-dsl-1.93.tar.gz "$baseline" "$candidate"
```

The runner checks SHA-256 `cc7cc7b7b3cfb8ed24c56442d4c2f7dab7f9dbd21fc162e98eb8a4bc9c36499b`.
It extracts 327 Groovy files from `job-dsl-core/src/main/groovy`.
It uses committed files, not local edits. Each variant uses its own bundled rules and loopback JVM.

## What must pass before timing starts

Eight checks cover lint, fix, format, format after fix, repeat formatting and `--nolintafter`.
Four enum files exercise differences between the first and final formatting passes.
Every mode must exit successfully with empty stderr and produce identical file bytes.
Default JSON must match the baseline after replacing the temporary sample path.
Validated JSON may differ in diagnostic IDs, added summary fields, line counts and `updatedSource`.
The runner checks diagnostic content and order, baseline summary fields and the exact bytes of every changed source.
A validation rejection or a failed comparison stops the run before timing.

## Read the results

Each workload uses four warmups and five measured runs per variant. Hyperfine restores the input outside the timed interval.
`lint`, `fix` and `format` each start from a pristine copy. `full` runs all three commands on one copy.
The CLI uses `--failon none` and keeps the normal control pass. Timed runs use `--output none`.

Wait for `Benchmark complete:`. The printed directory contains environment metadata and Markdown and JSON reports for each workload.
Do not use partial reports. Compare wall times on the same host. Memory figures do not include the persistent JVM.
The runner stops its own JVMs and removes its temporary inputs. A forced interruption can leave processes or files behind.
If a JVM exits early, the runner fails and retains the sandbox. Check the reported port and private directory before cleanup.
