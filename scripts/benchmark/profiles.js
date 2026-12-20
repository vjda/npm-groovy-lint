import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

const jenkins = {
    archive: "job-dsl-1.93.tar.gz",
    sha256: "cc7cc7b7b3cfb8ed24c56442d4c2f7dab7f9dbd21fc162e98eb8a4bc9c36499b",
    prefix: "job-dsl-plugin-job-dsl-1.93/job-dsl-core/src/main/groovy/",
};
const sourceSets = /\/src\/(main|test|integTest)\/groovy\//;
const groovy = {
    archive: "GROOVY_4_0_33.tar.gz",
    sha256: "bf3939f2ae952e4c02f78773c2c73135bff0bec654495d5d6e60bc0c55dadd65",
    include: sourceSets,
    prefix: "groovy-GROOVY_4_0_33/",
};
const gradle = {
    archive: "v9.0.0.tar.gz",
    sha256: "57acc051ba9f5993335536e34dc365dfb3ae68a6f6682b43dddf67e351cb74df",
    include: sourceSets,
    prefix: "gradle-9.0.0/",
};

export const profiles = {
    small: { source: jenkins, count: 30 },
    medium: { source: jenkins, count: 327, checkJobDsl: true },
    large: { source: groovy, count: 750 },
    xlarge: { source: gradle, count: 3000 },
};

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export function prepareCorpus({ source, count }, destination) {
    const archive = fs.readFileSync(source.archive);
    assert.equal(sha256(archive), source.sha256, "Unexpected archive: " + source.archive);
    const tar = (...args) => execFileSync("tar", args, { input: archive, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    // Rank paths, not contents. Smaller profiles from the same source form nested samples.
    const files = tar("-tzf", "-")
        .split("\n")
        .filter((path) => path.startsWith(source.prefix) && path.endsWith(".groovy"))
        .filter((path) => !source.include || source.include.test(path))
        .map((path) => ({ path, rank: sha256(path) }))
        .sort((a, b) => a.rank.localeCompare(b.rank))
        .slice(0, count)
        .map((file) => file.path);
    assert.equal(files.length, count, "Insufficient Groovy files in " + source.archive);
    const list = destination + ".txt";
    fs.writeFileSync(list, files.join("\n") + "\n");
    fs.mkdirSync(destination);
    tar("-xzf", "-", "-C", destination, "--strip-components=" + (source.prefix.split("/").length - 1), "-T", list);
}
