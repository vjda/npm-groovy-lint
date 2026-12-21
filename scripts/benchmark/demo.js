import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, relative } from "node:path";

// Ask the candidate JVM to parse exact on-disk bytes, independently of CLI diagnostics.
export async function invalidFiles(port, root, files) {
    const sources = Array.from(files, ([id, bytes]) => ({
        id,
        name: id,
        path: join(root, id),
        sha256: createHash("sha256").update(bytes).digest("hex"),
    }));
    const response = await fetch(`http://127.0.0.1:${port}/verify-syntax`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sources }),
        redirect: "error",
        signal: AbortSignal.timeout(120000),
    });
    assert.equal(response.status, 200);
    const { results } = await response.json();
    assert.deepEqual(
        results.map((r) => r.id),
        [...files.keys()],
    );
    for (const { id, status } of results) assert(["valid", "syntax_error"].includes(status), `Verification unavailable: ${id}`);
    return results.filter((r) => r.status === "syntax_error").map((r) => r.id);
}

export async function checkProtection(validated, baseline, base, result) {
    assert.deepEqual(base.before, result.before);
    const invalid = await invalidFiles(validated.port, join(baseline.cwd, "sample"), base.after);
    const rejected = [];
    for (const [file, entry] of Object.entries(result.report.files)) {
        for (const error of entry.errors) {
            if (error.rule !== "NglFixValidationError") continue;
            const id = relative("sample", file);
            const { reason, candidatePath } = error.fixValidation;
            assert.equal(reason, "syntax_error");
            assert(fs.realpathSync(candidatePath).startsWith(validated.tmp + "/"), `Unexpected recovery path: ${file}`);
            assert(fs.readFileSync(candidatePath).equals(base.after.get(id)), `Rejected bytes differ from baseline: ${id}`);
            rejected.push(id);
        }
    }
    assert.deepEqual(rejected.sort(), invalid);
    const expected = new Map(base.after);
    for (const id of invalid) expected.set(id, base.before.get(id));
    for (const [id, bytes] of expected) assert(bytes.equals(result.after.get(id)), `Unexpected validated output: ${id}`);
    return [
        `Valid originals: ${base.before.size}`,
        `Invalid baseline outputs: ${invalid.length}`,
        `Rejected candidates matching baseline: ${rejected.length}`,
        `Originals preserved after rejection: ${rejected.length}`,
        "Invalid files written with validation: 0",
        "",
        ...invalid.map((id) => `- \`${id}\``),
    ];
}
