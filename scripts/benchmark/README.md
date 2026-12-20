# Compare Groovy lint performance

Compare two trusted Git commits. The runner measures the baseline, the candidate, and the candidate with `--validatesyntax`.
It runs `lint`, `fix` and `format` separately. Each command starts with a fresh copy of the input.

## Choose a profile

Save the linked archives under the exact names below. Run the benchmark from the directory that contains them.
The runner does not download dependencies or run the projects' builds.

| `--size` | Files | Source archive |
| --- | ---: | --- |
| `small` | 30 | [job-dsl-1.93.tar.gz](https://codeload.github.com/jenkinsci/job-dsl-plugin/tar.gz/refs/tags/job-dsl-1.93) |
| `medium` | 327 | Same archive, complete Job DSL core Groovy source set |
| `large` | 750 | [GROOVY_4_0_33.tar.gz](https://codeload.github.com/apache/groovy/tar.gz/refs/tags/GROOVY_4_0_33) |
| `xlarge` | 3,000 | [v9.0.0.tar.gz](https://codeload.github.com/gradle/gradle/tar.gz/refs/tags/v9.0.0) |

## Run

Use macOS or Linux, Node.js 22.13+, JDK 17–25, Hyperfine 2.0+, Git, tar and a POSIX shell.
The benchmark checkout needs installed npm dependencies and both commits. All three lockfiles must match.
The runner executes JavaScript and Java from both commits. Use trusted inputs only.

```sh
# Start in the benchmark checkout.
runner="$PWD/scripts/benchmark/run.js"
baseline=2f860ef312c8ace064e259e32bc626625e22a079
candidate=c99484e9b93b134f5c9cf3321280170389287af6
cd /path/to/archives
node "$runner" "$baseline" "$candidate" --size small
```

Omit `--size` to run all four profiles. Use Node 24 and Java 21 for this reference run.
For the reduced compatibility matrix, run `--size medium` with Node 22 / Java 17 and Node 24 / Java 25.
Select each runtime pair in your shell. Run one benchmark at a time on an otherwise idle machine.

## Audit the comparison

1. `profiles.js` checks the archive SHA-256. It ranks eligible `.groovy` paths by their SHA-256, then extracts the requested count.
2. `run.js` uses committed product files, bundled rules and a private loopback JVM for each mode.
3. The runner compares input and output bytes before timing each workload. It compares default JSON after normalizing temporary paths and JVM object identities in CodeNarc constant ternary warnings. It keeps the constant value. For validated output, it checks diagnostics in order, ignoring IDs, and compares all baseline summary fields. It verifies `updatedSource` against changed files. The medium profile also checks enum spacing, repeat formatting, format after fix and `--nolintafter`.
4. Hyperfine restores inputs outside the timed interval. Each mode gets four warmups and five measured runs with `--failon none --output none`.

## Read the report

- `Benchmark complete:` means every operation passed (exit 0).
- `Partial benchmark:` means at least one operation failed a comparison, rejected a candidate or exceeded five minutes during a preflight command (exit 1). The runner marks that operation `BLOCKED` for all modes. It does not time it or replace its files. Other operations continue.
- Setup failures, unavailable verification, other process errors and timing failures abort the run. The runner removes incomplete reports.

The chained format check requires a successful fix. If that check fails, it blocks `format`, not `fix`.

The printed directory contains `environment.json`, one raw JSON file per timed workload and the combined `summary.md`.
Compare modes within a profile. Different profiles can change both file count and source project.
Percentages compare mean wall times. The last column isolates the cost of enabling validation on the candidate.
Peak CLI memory excludes the persistent JVM. These measurements do not test for leaks.

Use only measured rows. A forced interruption can leave processes or files behind.
If a JVM exits early, check the reported port and retained directory before cleanup.

## Add a profile

Add one entry to `profiles` in `profiles.js`, for example `tiny: { source: jenkins, count: 10 }`.
For a new archive, define its filename, SHA-256, directory prefix with a trailing slash and optional path filter.
Document its download link above. The runner discovers sizes from the table; the timing code needs no changes.
