#!/usr/bin/env node
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name !== "ExperimentalWarning") console.warn(w);
});
const { recordEntry } = await import("./entry.mjs");
recordEntry();
const { main } = await import("../src/cli.ts");
process.exitCode = await main(process.argv.slice(2));
