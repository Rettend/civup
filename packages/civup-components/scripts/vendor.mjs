// Run with Bun or Node. Import only the reviewed files; never copy a checkout wholesale.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../vendor/bge");
const revision = "a57b8c8b51da19753cd7e973cd42aefeb37453f4";
const baseRelease = { tag: "v0.12.0", revision: "0bcb7aff7a1ab891daf3e2866b63211f8428e926" };
const paths = [
  "LICENSE",
  "release/public_key.txt",
  "updater/src/http.rs",
  "updater/src/lib.rs",
  "updater/src/managed.rs",
  "updater/src/managed_profile.rs",
  "updater/src/release.rs",
];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const [mode = "verify", checkout] = process.argv.slice(2);
if (!["verify", "import"].includes(mode) || (mode === "import" && !checkout)) {
  throw new Error("Usage: vendor.mjs verify [source-checkout] | import <source-checkout>");
}
const recordPath = resolve(root, "provenance.json");
const previous = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null;
if (mode === "verify" && previous?.sourceRevision !== revision) throw new Error("Unexpected vendor revision.");
const files = [];
for (const path of paths) {
  const dest = resolve(root, path);
  const recorded = previous?.files.find((file) => file.path === path)?.sha256;
  if (mode === "import" && existsSync(dest) && (!recorded || digest(readFileSync(dest)) !== recorded)) {
    throw new Error(`Preserve local changes before importing: ${path}`);
  }
  const original = checkout ? execFileSync("git", ["-C", checkout, "show", `${revision}:${path}`], { windowsHide: true }) : null;
  if (mode === "import") {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, original);
  }
  const sha256 = digest(readFileSync(dest));
  if (mode === "verify" && (sha256 !== recorded || (original && digest(original) !== sha256))) {
    throw new Error(`Reviewed source differs: ${path}`);
  }
  files.push({ path, sha256 });
}
if (mode === "import") {
  writeFileSync(recordPath, `${JSON.stringify({
    repository: "https://github.com/Goaterino/Civ6-BetterGameExperience",
    sourceRevision: revision,
    baseRelease,
    license: "MIT",
    files,
    packaging: "Library-only Cargo.toml; CLI, game proxies and release binaries excluded.",
    localChanges: [],
  }, null, 2)}\n`);
}
console.log(`Reviewed vendor files ${mode === "import" ? "imported" : "verified"} (${files.length}).`);
