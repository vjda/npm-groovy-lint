import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));

const corpusPath = "job-dsl-plugin-job-dsl-1.93/job-dsl-core/src/main/groovy";
const enumPaths = [
    "helpers/publisher/CoberturaContext.groovy",
    "helpers/triggers/BuildResultTriggerContext.groovy",
    "views/ListView.groovy",
    "views/portlets/TestTrendChartContext.groovy",
].map((file) => join("javaposse/jobdsl/dsl", file));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const loopback = "127.0.0.1";
const [archivePath, baseRef, candidateRef] = process.argv.slice(2);
assert(process.argv.length === 5, "Usage: node scripts/benchmark/run.js <job-dsl-1.93.tar.gz> <baseline> <candidate>");
const archive = fs.readFileSync(archivePath);
assert.equal(sha256(archive), "cc7cc7b7b3cfb8ed24c56442d4c2f7dab7f9dbd21fc162e98eb8a4bc9c36499b", "Expected pinned Job DSL 1.93 archive");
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
    { dir: "default", revision: candidate, flags: [] },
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
    try {
        for (const [i, variant] of variants.entries()) {
            variant.port = ports[i];
            variant.tmp = join(variant.cwd, `tmp-${name}`);
            fs.mkdirSync(variant.tmp, { mode: 0o700 });
            daemons.push(startDaemon(variant));
        }
        await Promise.all(daemons.map((daemon) => daemon.check()));
        console.log(JSON.stringify({ name, ports }));
        await workload();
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
        timeout: 90000,
        maxBuffer: 64 * 1024 * 1024,
        signal: interrupt.signal,
    }).catch((error) => {
        throw new Error(`${label}/${dir}: exit ${error.code ?? error.signal}, stderr: ${error.stderr || error.message}`);
    });
    assert.equal(result.stderr, "", `${label}/${dir}: stderr: ${result.stderr}`);
    const stdout = result.stdout.replaceAll(`${sample}/`, "sample/");
    const report = JSON.parse(stdout);
    const after = snapshot(sample);
    assert.deepEqual([...after.keys()], [...before.keys()]);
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

async function compare(label, seed, flags, expectedChanges, gaps) {
    const results = [];
    for (const variant of variants) results.push(await inspect(variant, label, seed, flags));
    const [base, standard, validated] = results;
    for (const [i, result] of results.entries()) {
        const context = `${label}/${variants[i].dir}`;
        assert.deepEqual([...result.before.keys()], [...base.before.keys()]);
        for (const [id, bytes] of base.after) {
            assert(result.before.get(id).equals(base.before.get(id)), `${context}: input differs: ${id}`);
            assert(result.after.get(id).equals(bytes), `${context}: disk differs: ${id}`);
        }
        if (expectedChanges !== undefined) assert.equal(result.changed.length, expectedChanges, context);
        if (gaps) {
            const actual = enumPaths.map((id) =>
                [
                    ...result.after
                        .get(id)
                        .toString()
                        .matchAll(/\benum [^\n]*\{[^\S\n]*\n(\s*?)(?=\S)/g),
                ].map((match) => (match[1].match(/\n/g) ?? []).length),
            );
            assert.deepEqual(
                actual,
                gaps.map((gap) => [gap]),
            );
        }
    }
    assert(standard.stdout === base.stdout, label + ": default JSON differs from baseline");
    assert.deepEqual(validated.report.files, base.report.files, label + ": diagnostics differ");
    // Control lint can omit summary fields in the baseline. Compare every field it provides.
    for (const [key, value] of Object.entries(base.report.summary)) {
        assert.deepEqual(validated.report.summary[key], value, label + ": " + key);
    }
    console.log(
        JSON.stringify({
            label,
            changed: base.changed.length,
            diskMatches: true,
            defaultJsonMatches: true,
            validatedJsonMatches: validated.stdout === base.stdout,
        }),
    );
}

async function preflight() {
    const enums = join(sandbox, "enums");
    for (const id of enumPaths) {
        fs.mkdirSync(dirname(join(enums, id)), { recursive: true });
        fs.copyFileSync(join(pristine, id), join(enums, id));
    }
    const stable = [1, 1, 1, 1];
    const singlePass = [6, 5, 3, 4];
    await compare("enum-format", enums, ["--format"], 4, stable);
    await compare("enum-no-change", null, ["--format"], 0, stable);
    await compare("enum-format-nolintafter", enums, ["--format", "--nolintafter"], 4, singlePass);
    await compare("format", pristine, ["--format"], 327, stable);
    await compare("format-nolintafter", pristine, ["--format", "--nolintafter"], 327, singlePass);
    // These are also the three successive states of the timed full workload.
    await compare("lint", pristine, [], 0);
    await compare("fix", null, ["--fix"], 327);
    await compare("format-after-fix", null, ["--format"]);
}

async function measure(name) {
    const enter = 'cd "./$BENCH_VARIANT"';
    const report = join(reports, `${name}.md`);
    const args = [
        "--shell",
        "sh",
        "--warmup",
        "4",
        "--runs",
        "5",
        "--show-output",
        "--prepare",
        `${enter} && rm -rf sample && cp -R ../pristine sample`,
        "--cleanup",
        `${enter} && rm -rf sample`,
        "--export-markdown",
        report,
        "--export-json",
        join(reports, `${name}.json`),
    ];
    for (const { dir, revision, port, flags } of variants) {
        const lint = [`"$BENCH_NODE" product/lib/index.js --files 'sample/**/*.groovy' --failon none --output none`, ...flags].join(" ");
        const fix = `${lint} --fix`;
        const format = `${lint} --format`;
        const command = { lint, fix, format, full: `${lint} && ${fix} && ${format}` }[name];
        args.push("--env", `BENCH_VARIANT=${dir} SERVER_PORT=${port}`);
        args.push("-n", `${name}: ${dir} ${revision.slice(0, 10)}`, `${enter} && export TMPDIR="$PWD/tmp-${name}" && ${command}`);
    }
    const child = spawn("hyperfine", args, {
        cwd: sandbox,
        env: { ...env, BENCH_NODE: process.execPath },
        stdio: "inherit",
        timeout: 1800000,
        signal: interrupt.signal,
    });
    const [status, signal] = await once(child, "close");
    assert.equal(status, 0, `${name}: Hyperfine failed (${signal ?? status})`);
    console.log(fs.readFileSync(report, "utf8"));
}

try {
    const java = spawnSync("java", ["-version"], { cwd: sandbox, env, timeout: 10000, encoding: "utf8" });
    const version = java.stderr?.match(/version "((\d+)[^"]*)"/);
    assert(java.status === 0 && version && Number(version[2]) >= 17 && Number(version[2]) <= 25, `Expected Java 17–25: ${java.stderr ?? java.error}`);
    fs.mkdirSync(pristine);
    execFileSync("tar", ["-xzf", "-", "-C", pristine, "--strip-components=5", corpusPath], { input: archive, cwd: sandbox });
    assert.equal([...snapshot(pristine).keys()].filter((id) => id.endsWith(".groovy")).length, 327);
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
    const hyperfine = execFileSync("hyperfine", ["--version"], { cwd: sandbox, env, encoding: "utf8" }).trim();
    const metadata = {
        baseline,
        candidate,
        node: process.version,
        java: version[1],
        hyperfine,
        platform: process.platform,
        arch: process.arch,
        corpus: sha256(archive),
    };
    console.log(metadata);
    await withDaemons("preflight", preflight);
    reports = fs.mkdtempSync(join(tmpdir(), "ngl-reports-"));
    console.log("Reports:", reports);
    fs.writeFileSync(join(reports, "environment.json"), JSON.stringify(metadata, null, 2));
    for (const name of ["lint", "fix", "format", "full"]) await withDaemons(name, () => measure(name));
    console.log("Benchmark complete:", reports);
} finally {
    if (cleanupFailed) console.error(`Retained sandbox: ${sandbox}`);
    else {
        fs.rmSync(sandbox, { recursive: true, force: true });
        console.log(JSON.stringify({ scratchRemoved: sandbox }));
    }
}
