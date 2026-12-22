import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("A Next.js command is required.");
const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nextBin = path.join(clientRoot, "node_modules", "next", "dist", "bin", "next");
const distDir = command === "dev" ? ".next-dev" : ".next-build";
const child = spawn(process.execPath, [nextBin, command, ...args], {
  cwd: clientRoot,
  env: { ...process.env, NEXT_DIST_DIR: distDir },
  stdio: "inherit",
});
child.once("error", error => {
  console.error(error);
  process.exitCode = 1;
});
child.once("exit", code => {
  process.exitCode = code ?? 1;
});
