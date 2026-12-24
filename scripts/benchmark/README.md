# Compare Groovy lint performance

Compare two trusted Git commits. The runner measures the baseline, the candidate, and the candidate with `--validatesyntax`.
Use a timing profile to compare equivalent work. Use a demonstration to reproduce invalid fixes without timing them.

## Source archives

Save each archive under the exact filename below. Timing profiles use all three archives.
A demonstration only needs its own archive. The runner does not download dependencies or run the projects' builds.

| `--demo` | Files | Source archive |
| --- | ---: | --- |
| `jenkins` | 327 | [job-dsl-1.93.tar.gz](https://codeload.github.com/jenkinsci/job-dsl-plugin/tar.gz/refs/tags/job-dsl-1.93) |
| `apache-groovy` | 750 | [GROOVY_4_0_33.tar.gz](https://codeload.github.com/apache/groovy/tar.gz/refs/tags/GROOVY_4_0_33) |
| `gradle` | 3,000 | [v9.0.0.tar.gz](https://codeload.github.com/gradle/gradle/tar.gz/refs/tags/v9.0.0) |

## Run

Use macOS or Linux, Node.js 22.13+, JDK 17–25, Git, tar and a POSIX shell.
Timing also requires Hyperfine 2.0+. The candidate must support `/verify-syntax` and `--validatesyntax`.
The benchmark checkout needs installed npm dependencies and both commits. All three lockfiles must match.
The runner executes JavaScript and Java from both commits. Use trusted inputs only.

```sh
# Start in a full clone of vjda/npm-groovy-lint on benchmarks/pr-640-syntax-validation.
npm ci
runner="$PWD/scripts/benchmark/run.js"
baseline=52f0a31158b53eddfccaad0929d3e6f5c0986e74
candidate=57094bd79a8fd555f57dd36a5956efe9489b0d55
cd /path/to/archives
node "$runner" "$baseline" "$candidate" --demo apache-groovy
# Reference timings: Node 24.24.0 and JDK 21.0.13.
node "$runner" "$baseline" "$candidate"
node "$runner" "$baseline" "$candidate" --size jenkins
```

## Reproduce invalid fixes

Run one `--demo` at a time. Each run checks the original files with the candidate's bundled Groovy parser.
It runs baseline `--fix` and candidate `--fix --validatesyntax` once on separate copies.
It checks all baseline outputs with the same parser. It compares each rejected copy byte for byte with the baseline output.
It requires the original bytes for every rejection and the baseline bytes for every other file.

With the revisions above, Jenkins had no invalid outputs, Apache Groovy had four and Gradle had twenty.
These are observations, not hardcoded expectations. The report lists the affected paths.
A verified rejection is a successful demonstration. A mismatch or unavailable verifier fails the run.
This checks syntax and AST conversion, not semantic correctness.

## Measure equivalent work

| `--size` | Jenkins | Apache Groovy | Gradle | Total |
| --- | ---: | ---: | ---: | ---: |
| `small` | 4 | 1 | 5 | 10 |
| `medium` | 20 | 5 | 25 | 50 |
| `large` | 40 | 10 | 50 | 100 |
| `xlarge` | 200 | 50 | 250 | 500 |

Each sample contains the previous one. Timing uses files of at most 2 KiB under `src/main/groovy`, including nested examples and fixtures.
The 4:1:5 split fits the eligible files in the three pinned releases.
This measures scaling by file count for small files, not performance on arbitrary project trees.
Demonstrations retain the original samples, including test and integration sources for Apache Groovy and Gradle.
The timing pool starts with 570 files. We froze the 11 exclusions in `profiles.js` after testing the earlier baseline `2f860ef`.
Ten files alternated between two outputs during repeated formatting passes. Fixing or formatting `Ignore.groovy` produced invalid syntax.
These exclusions apply only to timing. The demonstrations use the original selection without exclusions.
The runner never changes the sample after observing a failure.

Omit `--size` to run all four profiles. Use Node 24 and Java 21 for this reference run.
For the compatibility matrix, run `--size medium` with Node 22.16.0 / Java 17.0.6 and Node 24.24.0 / Java 25.0.5.
Select each runtime pair in your shell. Run one benchmark at a time on an otherwise idle machine.

Use `--size jenkins` separately to reproduce the original 327-file timing and its additional checks.

## Audit the comparison

1. `profiles.js` checks the archive SHA-256. It ranks eligible `.groovy` paths by their SHA-256, then selects the requested count in that order.
2. `run.js` uses committed product files, bundled rules and a private loopback JVM for each mode.
3. The runner compares input and output bytes before timing each workload. It compares default JSON after normalizing temporary paths and JVM object identities in CodeNarc constant ternary warnings. It keeps the constant value. For validated output, it checks diagnostics in order, ignoring IDs, and compares all baseline summary fields. It verifies `updatedSource` against changed files. The separate Jenkins timing profile also checks enum spacing, repeat formatting, format after fix and `--nolintafter`.
4. Hyperfine restores inputs outside the timed interval. Each mode gets four warmups and five measured runs with `--failon none --output none`.

## Read the report

- `Benchmark complete:` means every operation passed (exit 0).
- `Partial benchmark:` means at least one operation failed a comparison, rejected a candidate or exceeded five minutes during a preflight command (exit 1). The runner marks that operation `BLOCKED` for all modes. It does not time it or replace its files. Other operations continue.
- Setup failures, unavailable verification, other process errors and timing failures abort the run. The runner removes incomplete reports.

The chained format check requires a successful fix. If that check fails, it blocks `format`, not `fix`.

For timing, the printed directory contains `environment.json`, one raw JSON file per timed workload and the combined `summary.md`.
Compare modes within a profile. Different profiles can change both file count and source project.
Percentages compare mean wall times. The last column isolates the cost of enabling validation on the candidate.
Peak CLI memory excludes the persistent JVM. These measurements do not test for leaks.

Use only measured rows. A forced interruption can leave processes or files behind.
If a JVM exits early, check the reported port and retained directory before cleanup.

## Add a profile

Add one entry to `profiles` in `profiles.js`, for example `extra: 20`.
Choose a multiple of ten. The runner applies the same project quotas and byte limit to each size.
The runner discovers sizes from the table; the timing code needs no changes.
