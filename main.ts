import { createWebhookHandler } from "./src/webhook.ts";

const secret = Bun.env.GITHUB_WEBHOOK_SECRET;
const llmUrl = Bun.env.LLM_URL;

if (!secret) {
  console.error("Missing required environment variable: GITHUB_WEBHOOK_SECRET");
  process.exit(1);
}

if (!llmUrl) {
  console.error("Missing required environment variable: LLM_URL");
  process.exit(1);
}

const path = Bun.env.GITHUB_WEBHOOK_PATH ?? "/";
const server = Bun.serve({
  fetch: createWebhookHandler({ secret, llmUrl, path }),
});

console.log(`GitHub webhook listening at http://localhost:${server.port}${path}`);
