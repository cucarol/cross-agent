import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Puts a program with this name in `dir` that runs the given Node source with its own arguments.
// Node would read options such as Claude's -p as its own, so Windows gets a small launcher.
export function fakeProgram(dir, name, source) {
  const script = join(dir, `${name}-fixture.mjs`);
  writeFileSync(script, source);
  if (process.platform !== "win32") {
    const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
    writeFileSync(join(dir, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
    return;
  }
  const launcher = join(dir, `${name}-launcher.cs`);
  const literal = (value) => `@"${value.replaceAll('"', '""')}"`;
  writeFileSync(launcher, `
using System;
using System.Diagnostics;

class Launcher {
  static string Quote(string arg) { return "\\"" + arg.Replace("\\"", "\\\\\\"") + "\\""; }
  static int Main(string[] args) {
    var node = new ProcessStartInfo(${literal(process.execPath)});
    node.UseShellExecute = false;
    node.Arguments = Quote(${literal(script)}) + " " + string.Join(" ", Array.ConvertAll(args, Quote));
    node.EnvironmentVariables["FIXTURE_LAUNCHER_PID"] = Process.GetCurrentProcess().Id.ToString();
    using (var child = Process.Start(node)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
`);
  const csc = join(process.env.SystemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  execFileSync(csc, ["/nologo", "/target:exe", `/out:${join(dir, `${name}.exe`)}`, launcher], { windowsHide: true });
}
