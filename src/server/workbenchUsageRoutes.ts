import { execFile } from "node:child_process";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";

/**
 * `GET /api/workbench/usage[?refresh=1]`: the Workbench provider-usage snapshot (Codex, Claude, Grok, Copilot).
 * Pi Workbench owns fetching and caching (`skills/model-orchestration/scripts/quota-snapshot-cache.mjs`, which reads
 * Pi's sign-ins and caches for ten minutes); this route only runs it from the checkout the Durable host runs from, so
 * credentials never leave the server and the panel and model routing share one cache.
 */
export function registerWorkbenchUsageRoutes(app: FastifyInstance, env: NodeJS.ProcessEnv = process.env): void {
  app.get<{ Querystring: { refresh?: string } }>("/api/workbench/usage", async (request, reply) => {
    const script = usageScript(env);
    if (script === undefined) return reply.code(404).send({ error: "Provider usage needs a Pi Workbench Durable host (PI_WEB_DURABLE_HOST)." });
    const args = request.query.refresh === "1" ? [script, "--force"] : [script];
    const { stdout, stderr } = await run(process.execPath, args);
    try {
      return JSON.parse(stdout) as unknown;
    } catch {
      return reply.code(502).send({ error: `Provider usage snapshot failed: ${stderr.trim() || "no output"}` });
    }
  });
}

/** `<workbench>/packages/durable-pilot/src/chat-host-main.ts` → `<workbench>/skills/model-orchestration/scripts/…`. */
function usageScript(env: NodeJS.ProcessEnv): string | undefined {
  const host = env["PI_WEB_DURABLE_HOST"];
  return host === undefined || host === "" ? undefined : resolve(host, "../../../../skills/model-orchestration/scripts/quota-snapshot-cache.mjs");
}

function run(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((done) => {
    // The script bounds each provider at 15 s; the margin covers a cache lock held by a concurrent refresh.
    execFile(file, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      done({ stdout, stderr: stderr || (error?.message ?? "") });
    });
  });
}
