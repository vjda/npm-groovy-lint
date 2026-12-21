import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, join, relative } from "node:path";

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

export const demos = {
    jenkins: { source: jenkins, count: 327 },
    "apache-groovy": { source: groovy, count: 750 },
    gradle: { source: gradle, count: 3000 },
};

export const profiles = { small: 10, medium: 50, large: 100, xlarge: 500 };

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export function extract({ source, count }, destination, filter = source.include) {
    const archive = fs.readFileSync(source.archive);
    assert.equal(sha256(archive), source.sha256, "Unexpected archive: " + source.archive);
    const tar = (...args) => execFileSync("tar", args, { input: archive, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    // Rank paths, not contents. Smaller profiles from the same source form nested samples.
    const files = tar("-tzf", "-")
        .split("\n")
        .filter((path) => path.startsWith(source.prefix) && path.endsWith(".groovy"))
        .filter((path) => !filter || filter.test(path))
        .map((path) => ({ path, rank: sha256(path) }))
        .sort((a, b) => a.rank.localeCompare(b.rank))
        .slice(0, count)
        .map((file) => file.path);
    if (count !== undefined) assert.equal(files.length, count, "Insufficient Groovy files in " + source.archive);
    const list = destination + ".txt";
    fs.writeFileSync(list, files.join("\n") + "\n");
    fs.mkdirSync(destination);
    tar("-xzf", "-", "-C", destination, "--strip-components=" + (source.prefix.split("/").length - 1), "-T", list);
    fs.unlinkSync(list);
    return files.map((file) => join(destination, file.slice(source.prefix.length)));
}

// Frozen timing exclusions for 2f860ef. Never derive membership from a live benchmark.
const excluded = new Set([
    // Invalid output after --fix and --format.
    "apache-groovy/subprojects/groovy-test/src/main/groovy/groovy/mock/interceptor/Ignore.groovy",
    // The baseline formatter alternates between two different outputs.
    "apache-groovy/src/main/groovy/groovy/cli/OptionField.groovy",
    "apache-groovy/src/main/groovy/groovy/cli/UnparsedField.groovy",
    "apache-groovy/src/main/groovy/groovy/transform/ImmutableProperties.groovy",
    "gradle/platforms/documentation/docs/src/snippets/customModel/languageType/groovy/buildSrc/src/main/groovy/sample/documentation/DocumentationComponent.groovy",
    "gradle/platforms/documentation/docs/src/snippets/customModel/languageType/groovy/buildSrc/src/main/groovy/sample/documentation/TextSourceSet.groovy",
    "gradle/platforms/documentation/docs/src/snippets/groovy/compilationAvoidance/groovy/ast-transformation/src/main/groovy/MyAnnotation.groovy",
    "gradle/platforms/documentation/docs/src/snippets/groovy/compilationAvoidance/kotlin/ast-transformation/src/main/groovy/MyAnnotation.groovy",
    "gradle/platforms/jvm/language-groovy/src/testFixtures/resources/org/gradle/groovy/compile/AbstractGroovyCompilerIntegrationSpec/canUseAstTransformWithAsm/src/main/groovy/GroovyMagicField.groovy",
    "gradle/platforms/jvm/language-groovy/src/testFixtures/resources/org/gradle/groovy/compile/AbstractGroovyCompilerIntegrationSpec/canUseAstTransformWrittenInGroovy/src/main/groovy/GroovyMagicField.groovy",
    "gradle/testing/internal-testing/src/main/groovy/org/gradle/util/GroovyNullMarked.groovy",
]);

export function prepareCorpus(size, destination) {
    fs.mkdirSync(destination);
    // Fixed quotas per ten files. Limit work per file without consulting lint results.
    const weights = { jenkins: 4, "apache-groovy": 1, gradle: 5 };
    for (const [name, weight] of Object.entries(weights)) {
        const root = join(destination, name);
        const pool = root + "-pool";
        const files = extract({ source: demos[name].source }, pool, /\/src\/main\/groovy\//);
        const quota = (profiles[size] / 10) * weight;
        let selected = 0;
        for (const file of files) {
            if (selected === quota) break;
            const id = relative(pool, file);
            if (fs.statSync(file).size > 2048 || excluded.has(join(name, id))) continue;
            const target = join(root, id);
            fs.mkdirSync(dirname(target), { recursive: true });
            fs.renameSync(file, target);
            selected++;
        }
        fs.rmSync(pool, { recursive: true });
        assert.equal(selected, quota, `Insufficient small files in ${name}`);
    }
}
