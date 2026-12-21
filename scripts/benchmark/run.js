import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { demos, extract, profiles, prepareCorpus } from "./profiles.js";
import { invalidFiles, checkProtection } from "./demo.js";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));

const loopback = "127.0.0.1";
const [baseRef, candidateRef, option, size] = process.argv.slice(2);
const demo = option === "--demo";
const timedSizes = [...Object.keys(profiles), "jenkins"];
const projects = Object.keys(demos);
const selected = (demo && projects.includes(size)) || (option === "--size" && timedSizes.includes(size));
assert(
    process.argv.length === 4 || (process.argv.length === 6 && selected),
    `Usage: node scripts/benchmark/run.js <baseline> <candidate> [--size ${timedSizes.join("|")} | --demo ${projects.join("|")}]`,
);
const sizes = size ? [size] : Object.keys(profiles);
const modules = join(repo, "node_modules");
assert(fs.existsSync(modules), "Expected existing repository node_modules");
const git = (...args) => execFileSync("git", args, { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
const resolveCommit = (ref) =>
    git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
        .toString()
        .trim();
const baseline = resolveCommit(baseRef);
const candidate = resolveCommit(candidateRef);
const lock = fs.readFileSync(join(repo, "package-lock.json"));
for (const rev of [baseline, candidate]) {
    assert(git("show", rev + ":package-lock.json").equals(lock), "Both revisions must match the benchmark checkout's package-lock.json");
}
const variants = [
    { dir: "baseline", revision: baseline, flags: [] },
    ...(demo ? [] : [{ dir: "default", revision: candidate, flags: [] }]),
    { dir: "validated", revision: candidate, flags: ["--validatesyntax"] },
];
const sandbox = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "ngl-benchmark-")));
const pristine = join(sandbox, "pristine");
const env = { PATH: process.env.PATH, TMPDIR: sandbox, LANG: "en_US.UTF-8", NO_COLOR: "1" };
let reports;
const interrupt = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => interrupt.abort());

async function choosePorts() {
    const sockets = variants.map(() => createServer());
    try {
        return await Promise.all(
            sockets.map(async (socket) => {
                socket.listen(0, loopback);
                await once(socket, "listening");
                return socket.address().port;
            }),
        );
    } finally {
        await Promise.all(sockets.map((socket) => new Promise((resolve) => socket.close(resolve))));
    }
}

function startDaemon({ cwd, port, tmp }) {
    const token = join(tmp, `npm-groovy-lint-server-kill-${port}.token`);
    const child = spawn(
        "java",
        [
            "-Xms256m",
            "-Xmx2048m",
            `-Djava.io.tmpdir=${tmp}`,
            "-jar",
            join(cwd, "product/lib/java/CodeNarcServer.jar"),
            "--server",
            "--port",
            String(port),
            "--tokenfile",
            token,
        ],
        { cwd: tmp, env: { ...env, TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let log = "";
    const { promise: listening, resolve: ready } = Promise.withResolvers();
    for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
            log = (log + chunk).slice(-16000);
            if (log.includes(`Listening on ${loopback}:${port} `)) ready(true);
        });
    child.on("error", (error) => {
        log += error.message;
    });
    const closed = new Promise((resolve) =>
        child.once("close", () => {
            ready(false);
            resolve(true);
        }),
    );
    return {
        async check() {
            assert(await Promise.race([listening, delay(15000, false, { ref: false })]), `Daemon ${port} not ready:\n${log}`);
            assert(child.exitCode === null && child.signalCode === null && fs.existsSync(token), `Lost private daemon ${port}: ${log}`);
            const ping = await fetch(`http://${loopback}:${port}/ping`, { signal: AbortSignal.timeout(3000), redirect: "error" });
            assert.equal(ping.status, 200);
            await ping.body?.cancel();
        },
        async stop() {
            // The CLI can restart a lost JVM. Keep its private token if we no longer own the live process.
            assert(
                child.exitCode === null && child.signalCode === null && child.kill(),
                `Daemon ${port} exited early. Check ${tmp} for a replacement.`,
            );
            assert(await Promise.race([closed, delay(10000, false, { ref: false })]), `Daemon ${port} did not exit`);
        },
    };
}

let cleanupFailed = false;
async function withDaemons(name, workload) {
    const ports = await choosePorts();
    const daemons = [];
    const failures = [];
    let result;
    try {
        for (const [i, variant] of variants.entries()) {
            variant.port = ports[i];
            variant.tmp = join(variant.cwd, `tmp-${name}`);
            fs.mkdirSync(variant.tmp, { mode: 0o700 });
            daemons.push(startDaemon(variant));
        }
        await Promise.all(daemons.map((daemon) => daemon.check()));
        console.log(JSON.stringify({ name, ports }));
        result = await workload();
        await Promise.all(daemons.map((daemon) => daemon.check()));
    } catch (error) {
        failures.push(error);
    } finally {
        const stopped = await Promise.allSettled(daemons.map((daemon) => daemon.stop()));
        for (const result of stopped) {
            if (result.status === "rejected") {
                cleanupFailed = true;
                failures.push(result.reason);
            }
        }
    }
    if (failures.length) throw new AggregateError(failures, `${name} failed`);
    console.log(JSON.stringify({ closedPorts: ports }));
    return result;
}

// Include unexpected files, not just the input glob. Compare Buffers, not decoded text.
function snapshot(root) {
    const files = fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => {
            assert(entry.isFile(), `Unexpected file type: ${entry.name}`);
            return relative(root, join(entry.parentPath, entry.name));
        })
        .sort();
    return new Map(files.map((file) => [file, fs.readFileSync(join(root, file))]));
}

// Assertion failures block one workload. Infrastructure failures abort the run.
function classifyFailure(error, label, dir) {
    if (error.killed && error.signal === "SIGTERM" && !interrupt.signal.aborted) {
        assert.fail(`${dir}: preflight exceeded five minutes`);
    }
    // A validation rejection is a failed comparison, not a timing sample.
    if (error.code === 1 && !error.stderr && error.stdout?.startsWith("{")) {
        const files = Object.values(JSON.parse(error.stdout).files);
        const failures = files.flatMap((file) => file.errors.filter((e) => e.rule === "NglFixValidationError"));
        if (failures.some((e) => e.fixValidation?.reason !== "syntax_error")) throw new Error(`${label}/${dir}: verification unavailable`);
        if (failures.length && demo && dir === "validated") return error;
        if (failures.length) assert.fail(`${dir}: ${failures.length} syntax rejections`);
    }
    throw new Error(`${label}/${dir}: exit ${error.code ?? error.signal}, stderr: ${error.stderr || error.message}`);
}

async function inspect(variant, label, seed, flags) {
    const { cwd, port, tmp, dir } = variant;
    const sample = join(cwd, "sample");
    if (seed) {
        fs.rmSync(sample, { recursive: true, force: true });
        fs.cpSync(seed, sample, { recursive: true });
    }
    const before = snapshot(sample);
    const args = ["product/lib/index.js", "--files", "sample/**/*.groovy", "--failon", "none", "--output", "json", ...flags, ...variant.flags];
    const result = await run(process.execPath, args, {
        cwd,
        env: { ...env, SERVER_PORT: String(port), TMPDIR: tmp },
        timeout: 300000,
        maxBuffer: 512 * 1024 * 1024,
        signal: interrupt.signal,
    }).catch((error) => classifyFailure(error, label, dir));
    assert.equal(result.stderr, "", `${label}/${dir}: stderr: ${result.stderr}`);
    // CodeNarc embeds a JVM-specific object identity in this warning. Keep the constant value.
    const stdout = result.stdout
        .replaceAll(`${sample}/`, "sample/")
        .replace(
            /("msg":"The ternary expression contains the constant org\.codehaus\.groovy\.ast\.expr\.ConstantExpression@)[0-9a-f]+(?=\[)/g,
            "$1<id>",
        );

    const report = JSON.parse(stdout);
    const after = snapshot(sample);
    assert.deepEqual([...after.keys()], [...before.keys()]);
    if (demo) return { before, after, report };
    const changed = [...after.keys()].filter((id) => !after.get(id).equals(before.get(id)));
    const updated = [];
    for (const [file, entry] of Object.entries(report.files)) {
        const id = relative("sample", file);
        assert(file === `sample/${id}` && after.has(id), `${label}/${dir}: unexpected result path ${file}`);
        if (dir === "validated" && Object.hasOwn(entry, "updatedSource")) {
            assert(after.get(id).equals(Buffer.from(entry.updatedSource)), `Stale updatedSource: ${file}`);
            updated.push(id);
        }
        // IDs can change when active and fixed diagnostics are merged. Compare their contents in order.
        for (const error of entry.errors) {
            assert.notEqual(error.rule, "NglFixValidationError", file);
            delete error.id;
        }
        delete entry.updatedSource;
    }
    if (dir === "validated") assert.deepEqual(updated.sort(), changed);
    return { before, after, changed, stdout, report };
}

async function compare(label, seed, flags, expectedChanges) {
    const base = await inspect(variants[0], label, seed, flags);
    if (expectedChanges !== undefined) assert.equal(base.changed.length, expectedChanges, label);

    for (const variant of variants.slice(1)) {
        const result = await inspect(variant, label, seed, flags);
        const context = label + "/" + variant.dir;
        assert(isDeepStrictEqual(result.before, base.before), context + ": inputs differ");
        assert(isDeepStrictEqual(result.after, base.after), context + ": output files differ");
        if (variant.dir === "default") {
            assert(result.stdout === base.stdout, context + ": JSON differs");
        } else {
            assert(isDeepStrictEqual(result.report.files, base.report.files), context + ": diagnostics differ");
            // Control lint can omit summary fields in the baseline. Compare every field it provides.
            for (const [key, value] of Object.entries(base.report.summary)) {
                assert.deepEqual(result.report.summary[key], value, context + ": " + key);
            }
        }
    }
    console.log(`${label}: parity checks passed; changed files: ${base.changed.length}`);
    return base.after;
}

// Only the complete Job DSL corpus has these known first-pass and final-pass expectations.
async function checkJobDsl() {
    const enumPaths = [
        "helpers/publisher/CoberturaContext.groovy",
        "helpers/triggers/BuildResultTriggerContext.groovy",
        "views/ListView.groovy",
        "views/portlets/TestTrendChartContext.groovy",
    ].map((file) => join("javaposse/jobdsl/dsl", file));
    function checkGaps(files, expected) {
        for (const [index, id] of enumPaths.entries()) {
            const matches = files
                .get(id)
                .toString()
                .matchAll(/\benum [^\n]*\{[^\S\n]*\n(\s*?)(?=\S)/g);
            assert.deepEqual(
                Array.from(matches, (match) => match[1].split("\n").length - 1),
                [expected[index]],
                id,
            );
        }
    }
    const enums = join(sandbox, "enums");
    for (const id of enumPaths) {
        fs.mkdirSync(dirname(join(enums, id)), { recursive: true });
        fs.copyFileSync(join(pristine, id), join(enums, id));
    }
    const stable = [1, 1, 1, 1];
    const singlePass = [6, 5, 3, 4];
    checkGaps(await compare("enum-format", enums, ["--format"], 4), stable);
    checkGaps(await compare("enum-no-change", null, ["--format"], 0), stable);
    checkGaps(await compare("enum-format-nolintafter", enums, ["--format", "--nolintafter"], 4), singlePass);
    checkGaps(await compare("format", pristine, ["--format"], 327), stable);
    checkGaps(await compare("format-nolintafter", pristine, ["--format", "--nolintafter"], 327), singlePass);
}

const workloads = { lint: [], fix: ["--fix"], format: ["--format"] };
async function preflight(profile) {
    const jobDsl = profile === "jenkins";
    const blocked = new Map();
    for (const [task, flags] of Object.entries(workloads)) {
        try {
            if (jobDsl && task === "format") {
                // A failed fix leaves no comparable input for the chained format check.
                if (!blocked.has("fix")) await compare("format-after-fix", null, flags);
                await checkJobDsl();
                continue;
            }
            const expected = { lint: 0, fix: jobDsl ? demos.jenkins.count : undefined };
            await compare(task, pristine, flags, expected[task]);
        } catch (error) {
            if (!(error instanceof assert.AssertionError)) throw error;
            blocked.set(task, error.message.split("\n")[0]);
            console.error("%s/%s blocked: %s", profile, task, error.message);
        }
    }
    return blocked;
}

async function measure(name, flags) {
    const enter = 'cd "./$BENCH_VARIANT"';
    const report = join(reports, name + ".json");
    const args = ["--shell", "sh", "--warmup", "4", "--runs", "5", "--show-output", "--export-json", report];
    args.push("--prepare", `${enter} && rm -rf sample && cp -R ../pristine sample`);
    args.push("--cleanup", `${enter} && rm -rf sample`);
    const cli = `"$BENCH_NODE" product/lib/index.js --files 'sample/**/*.groovy' --failon none --output none`;
    for (const variant of variants) {
        const command = [cli, ...variant.flags, ...flags].join(" ");
        args.push("--env", `BENCH_VARIANT=${variant.dir} SERVER_PORT=${variant.port}`);
        args.push("-n", `${name}: ${variant.dir} ${variant.revision.slice(0, 10)}`, `${enter} && export TMPDIR="$PWD/tmp-${name}" && ${command}`);
    }
    const child = spawn("hyperfine", args, {
        cwd: sandbox,
        env: { ...env, BENCH_NODE: process.execPath },
        stdio: "inherit",
        timeout: 3600000,
        signal: interrupt.signal,
    });
    const [status, signal] = await once(child, "close");
    assert.equal(status, 0, `${name}: Hyperfine failed (${signal ?? status})`);
    return JSON.parse(fs.readFileSync(report, "utf8")).results;
}

function reportRows(profile, workload, results) {
    const means = Object.fromEntries(results.map((r) => [r.environment.BENCH_VARIANT, r.summary.time_wall_clock.mean]));
    const delta = (value, ref) => ((value / ref - 1) * 100).toFixed(2) + "%";
    return results.map(({ environment, summary }) => {
        const mode = environment.BENCH_VARIANT;
        const { mean, median, stddev } = summary.time_wall_clock;
        const stats = [mean, median, stddev].map((seconds) => seconds.toFixed(3));
        const peak = (summary.memory_peak_resident.max / 2 ** 20).toFixed(1);
        const cost = mode === "validated" ? delta(mean, means.default) : "—";
        return [profile, workload, mode, ...stats, peak, delta(mean, means.baseline), cost].join(" | ");
    });
}

async function benchmark(profile) {
    console.log("Checking", profile);
    if (demo || profile === "jenkins") extract(demos[profile], pristine);
    else prepareCorpus(profile, pristine);
    const files = snapshot(pristine);
    assert.equal(files.size, profiles[profile] ?? demos[profile].count);
    const validated = variants.at(-1);
    const checks = await withDaemons(profile + "-preflight", async () => {
        assert.deepEqual(await invalidFiles(validated.port, pristine, files), [], "Invalid original sources");
        if (!demo) return preflight(profile);
        const base = await inspect(variants[0], "fix", pristine, workloads.fix);
        const result = await inspect(validated, "fix", pristine, workloads.fix);
        return checkProtection(validated, variants[0], base, result);
    });
    if (demo) return checks;
    const blocked = checks;
    const rows = [];
    for (const [task, flags] of Object.entries(workloads)) {
        if (blocked.has(task)) {
            process.exitCode = 1;
            rows.push(`${profile} | ${task} | BLOCKED: ${blocked.get(task)} | — | — | — | — | — | —`);
            continue;
        }
        const name = profile + "-" + task;
        const results = await withDaemons(name, () => measure(name, flags));
        rows.push(...reportRows(profile, task, results));
    }
    fs.rmSync(pristine, { recursive: true });
    return rows;
}

try {
    const java = spawnSync("java", ["-version"], { cwd: sandbox, env, timeout: 10000, encoding: "utf8" });
    const version = java.stderr?.match(/version "((\d+)[^"]*)"/);
    assert(java.status === 0 && version && Number(version[2]) >= 17 && Number(version[2]) <= 25, `Expected Java 17–25: ${java.stderr ?? java.error}`);
    for (const variant of variants) {
        variant.cwd = join(sandbox, variant.dir);
        fs.mkdirSync(variant.cwd);
        const product = join(variant.cwd, "product");
        fs.mkdirSync(product);
        execFileSync("tar", ["-xf", "-", "-C", product], { input: git("archive", variant.revision, "lib", "package.json"), cwd: sandbox });
        fs.symlinkSync(modules, join(product, "node_modules"));
        fs.copyFileSync(join(product, "lib/.groovylintrc-recommended.json"), join(variant.cwd, ".groovylintrc.json"));
        fs.copyFileSync(join(product, "lib/.groovylintrc-format.json"), join(variant.cwd, ".groovylintrc-format.json"));
    }
    const hyperfine = demo ? undefined : execFileSync("hyperfine", ["--version"], { cwd: sandbox, env, encoding: "utf8" }).trim();
    const metadata = {
        baseline,
        candidate,
        node: process.version,
        java: version[1],
        hyperfine,
        platform: process.platform,
        arch: process.arch,
        profiles: sizes.map((name) => ({ name, count: profiles[name] ?? demos[name].count })),
        archives: Object.entries(demos)
            .filter(([name]) => !size || !Object.hasOwn(demos, size) || name === size)
            .map(([, { source }]) => ({ archive: source.archive, sha256: source.sha256 })),
    };
    console.log(metadata);
    reports = fs.mkdtempSync(join(tmpdir(), "ngl-reports-"));
    fs.writeFileSync(join(reports, "environment.json"), JSON.stringify(metadata, null, 2));
    const rows = demo
        ? []
        : ["Size | Task | Mode | Mean s | Median s | SD s | Peak CLI MiB | vs base | vs default", "---|---|---|---:|---:|---:|---:|---:|---:"];
    for (const profile of sizes) rows.push(...(await benchmark(profile)));
    const status = demo ? "Demonstration complete" : "Benchmark complete";
    const heading = process.exitCode ? "Partial benchmark" : status;
    fs.writeFileSync(join(reports, "summary.md"), "# " + heading + "\n\n" + rows.join("\n") + "\n");
    if (demo) console.log(rows.join("\n"));
    console.log(heading + ":", reports);
} catch (error) {
    if (reports) fs.rmSync(reports, { recursive: true, force: true });
    throw error;
} finally {
    if (cleanupFailed) console.error(`Retained sandbox: ${sandbox}`);
    else {
        fs.rmSync(sandbox, { recursive: true, force: true });
        console.log(JSON.stringify({ scratchRemoved: sandbox }));
    }
}
