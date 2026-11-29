import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const tests = process.argv.includes("--tests");
const check = process.argv.includes("--check");
const result = await build({
  absWorkingDir: root,
  entryPoints: tests
    ? { protocol: "web/src/protocol.ts", touchpad: "web/src/touchpad.ts", errors: "web/src/errors.ts", transport: "web/src/transport.ts" }
    : { app: "web/src/app.ts", style: "web/style.css" },
  outdir: tests ? "tests/.generated" : "web/dist",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  charset: "utf8",
  minify: !tests,
  legalComments: "none",
  sourcemap: false,
  write: !check,
  metafile: true,
});
for (const output of Object.values(result.metafile.outputs)) {
  if (output.imports.length) throw new Error("The embedded client must be self-contained");
}
if (check) {
  for (const output of result.outputFiles) {
    const committed = await readFile(output.path);
    if (!committed.equals(Buffer.from(output.contents))) {
      throw new Error(`Stale embedded asset: ${output.path}. Run npm run build.`);
    }
  }
} else if (!tests) {
  for (const [path, output] of Object.entries(result.metafile.outputs)) {
    console.log(`${path}: ${output.bytes} bytes`);
  }
}
