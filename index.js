import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createBashTool } from "@mariozechner/pi-coding-agent";

const PROJECT_ROOT = realpathSync(process.cwd());
const TMP_DIR = join(PROJECT_ROOT, ".pi", "tmp", "js-bash");
const SCRIPT_TTL_MS = 24 * 60 * 60 * 1000;

function getToolDescription() {
  return [
    "Run JavaScript with Node.js in the current project.",
    "Commands are treated as JavaScript, not shell.",
  ].join(" ");
}

function createScriptSource(userCode) {
  return [
    "import { createRequire } from 'node:module';",
    "import { fileURLToPath } from 'node:url';",
    "import { dirname } from 'node:path';",
    "",
    "const require = createRequire(import.meta.url);",
    "const __filename = fileURLToPath(import.meta.url);",
    "const __dirname = dirname(__filename);",
    "",
    "globalThis.require = require;",
    "globalThis.__filename = __filename;",
    "globalThis.__dirname = __dirname;",
    "globalThis.projectRoot = process.cwd();",
    "",
    "process.on('unhandledRejection', (error) => {",
    "  console.error(error);",
    "  process.exitCode = 1;",
    "});",
    "",
    userCode,
    "",
  ].join("\n");
}

function sanitizeToolEnv() {
  const keep = [
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
  ];
  const env = {};

  for (const key of keep) {
    if (process.env[key]) env[key] = process.env[key];
  }

  env.PATH = process.env.PATH ?? "";
  env.NODE_NO_WARNINGS = "1";
  return env;
}

async function ensureTmpDir() {
  await mkdir(TMP_DIR, { recursive: true });
}

async function cleanupOldScripts() {
  if (!existsSync(TMP_DIR)) return;

  const entries = await readdir(TMP_DIR);
  const now = Date.now();

  await Promise.all(
    entries.map(async (entry) => {
      const path = join(TMP_DIR, entry);
      try {
        const info = await stat(path);
        if (now - info.mtimeMs > SCRIPT_TTL_MS) {
          await rm(path, { force: true, recursive: true });
        }
      } catch {
        // Ignore cleanup races.
      }
    }),
  );
}

function createNodeArgs(scriptPath) {
  const projectRoot = resolve(PROJECT_ROOT);
  return [
    "--experimental-permission",
    `--allow-fs-read=${projectRoot}`,
    `--allow-fs-write=${projectRoot}`,
    scriptPath,
  ];
}

function createJsBashOperations() {
  return {
    async exec(command, cwd, { onData, signal, timeout }) {
      if (!existsSync(cwd)) {
        throw new Error(
          `Working directory does not exist: ${cwd}\nCannot execute JavaScript.`,
        );
      }

      await ensureTmpDir();
      const scriptId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const scriptPath = join(TMP_DIR, `${scriptId}.mjs`);
      await writeFile(scriptPath, createScriptSource(command), "utf8");

      const env = sanitizeToolEnv();
      const args = createNodeArgs(scriptPath);

      return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, args, {
          cwd,
          detached: true,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let settled = false;
        let timedOut = false;
        let timeoutHandle;

        const finish = async (callback) => {
          if (settled) return;
          settled = true;
          if (timeoutHandle) clearTimeout(timeoutHandle);
          signal?.removeEventListener("abort", onAbort);
          try {
            await rm(scriptPath, { force: true });
          } catch {
            // Ignore cleanup failures.
          }
          callback();
        };

        const killChild = () => {
          if (!child.pid) return;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        };

        if (timeout !== undefined && timeout > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeout * 1000);
        }

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);

        const onAbort = () => {
          killChild();
        };

        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }

        child.on("error", (error) => {
          void finish(() => rejectPromise(error));
        });

        child.on("close", (code) => {
          void finish(() => {
            if (signal?.aborted) {
              rejectPromise(new Error("aborted"));
            } else if (timedOut) {
              rejectPromise(new Error(`timeout:${timeout}`));
            } else {
              resolvePromise({ exitCode: code });
            }
          });
        });
      });
    },
  };
}

function createTool() {
  const base = createBashTool(PROJECT_ROOT, {
    operations: createJsBashOperations(),
  });

  return {
    ...base,
    label: "bash (js)",
    description: getToolDescription(),
    promptSnippet:
      "Execute JavaScript code with Node.js inside the current project",
    promptGuidelines: [
      "Treat bash.command as JavaScript source code, not shell.",
      "Use console.log or console.error for visible output.",
      "Prefer short self-contained scripts for inspection, automation, and API calls.",
      "The script can access only files inside the current project directory.",
      "Network access is allowed, but child process execution is blocked.",
    ],
  };
}

export default function jsBashExtension(pi) {
  pi.registerTool(createTool());

  pi.on("session_start", async (_event, ctx) => {
    await ensureTmpDir();
    await cleanupOldScripts();
    if (ctx.hasUI) {
      ctx.ui.setStatus("js-bash", ctx.ui.theme.fg("accent", "JS bash active"));
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.hasUI) {
      ctx.ui.setStatus("js-bash", undefined);
    }
  });
}
