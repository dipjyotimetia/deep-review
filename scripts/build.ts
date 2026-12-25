import { readdir, rm } from "node:fs/promises";

/** The bundle is part of every release tag, so that using the action installs nothing and runs no package scripts. */
const outdir = process.argv[2] ?? "dist";
await rm(outdir, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: ["src/action.ts", "src/cli.ts", "src/reproduce.ts", "src/analysis/typescript-worker.ts"],
  outdir,
  target: "bun",
  naming: { entry: "[name].js", asset: "[name].[ext]" },
  minify: false,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
// Bun writes the location of CommonJS modules into the bundle. It is different on every machine, and a release should be reproducible.
const here = `${process.cwd()}/`;
for (const name of (await readdir(outdir)).filter((n) => n.endsWith(".js"))) {
  const file = Bun.file(`${outdir}/${name}`);
  await Bun.write(file, (await file.text()).replaceAll(here, "/deep-review/"));
}
let checksums = "";
for (const name of (await readdir(outdir)).sort()) {
  const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(`${outdir}/${name}`).arrayBuffer()).digest("hex");
  checksums += `${hash}  ${name}\n`;
}
await Bun.write(`${outdir}/SHA256SUMS`, checksums);
console.log(checksums);
