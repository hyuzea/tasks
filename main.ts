import { createHmac, timingSafeEqual } from "node:crypto";

type JsonObject = Record<string, unknown>;

type CommentEvent = "commit_comment" | "pull_request_review_comment" | "issue_comment";

interface WebhookConfig {
  secret: string;
  llmUrl: string;
  path?: string;
  maxBodyBytes?: number;
}

const COMMENT_EVENTS = new Set<CommentEvent>([
  "commit_comment",
  "pull_request_review_comment",
  "issue_comment",
]);

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

async function readBody(request: Request, maxBytes: number): Promise<string> {
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("payload_too_large");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(body);
}

function verifySignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;

  const received = Buffer.from(header.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();

  return received.length === expected.length && timingSafeEqual(received, expected);
}

function logCommentEvent(
  event: CommentEvent,
  delivery: string,
  payload: JsonObject,
): void {
  const repository = isObject(payload.repository) ? payload.repository : {};
  const sender = isObject(payload.sender) ? payload.sender : {};
  const comment = isObject(payload.comment) ? payload.comment : {};

  const record = {
    type: "github.webhook.comment",
    event,
    action: stringValue(payload.action) ?? "unknown",
    delivery,
    repository: stringValue(repository.full_name) ?? "unknown",
    repositoryId: numberValue(repository.id),
    sender: stringValue(sender.login) ?? "unknown",
    commentId: numberValue(comment.id),
    commentUrl: stringValue(comment.html_url),
    commentBody: stringValue(comment.body),
    commitId:
      stringValue(payload.commit_id) ??
      stringValue(comment.commit_id),
    path: stringValue(comment.path),
    line: numberValue(comment.line),
    createdAt: stringValue(comment.created_at),
    updatedAt: stringValue(comment.updated_at),
  };

  // Comment text is logged for debugging; never log webhook secrets or the raw payload.
  console.log(JSON.stringify(record));
}

async function forwardCommentToLlm(
  llmUrl: string,
  event: CommentEvent,
  delivery: string,
  payload: JsonObject,
): Promise<Response> {
  const repository = isObject(payload.repository) ? payload.repository : {};
  const sender = isObject(payload.sender) ? payload.sender : {};
  const comment = isObject(payload.comment) ? payload.comment : {};
  const action = stringValue(payload.action) ?? "unknown";
  const repositoryName = stringValue(repository.full_name) ?? "unknown";
  const senderLogin = stringValue(sender.login) ?? "unknown";
  const commentBody = stringValue(comment.body) ?? "";

  const context = [
    `GitHub event: ${event}`,
    `Action: ${action}`,
    `Repository: ${repositoryName}`,
    `Sender: ${senderLogin}`,
    `Comment URL: ${stringValue(comment.html_url) ?? "unknown"}`,
    `Commit: ${stringValue(payload.commit_id) ?? stringValue(comment.commit_id) ?? "unknown"}`,
    `Path: ${stringValue(comment.path) ?? "unknown"}`,
    `Line: ${numberValue(comment.line) ?? "unknown"}`,
    "",
    "Comment:",
    commentBody,
  ].join("\n");

  const endpoint = llmUrl.replace(/\/+$/, "") + "/chat/completion";

  return fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": delivery,
      "x-github-event": event,
    },
    body: JSON.stringify({
      messages: [{ role: "user", content: context }],
      metadata: {
        source: "github",
        event,
        action,
        delivery,
        repository: repositoryName,
        repositoryId: numberValue(repository.id),
        sender: senderLogin,
        commentId: numberValue(comment.id),
        commentUrl: stringValue(comment.html_url),
        commitId: stringValue(payload.commit_id) ?? stringValue(comment.commit_id),
        path: stringValue(comment.path),
        line: numberValue(comment.line),
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
}

export function createWebhookHandler(config: WebhookConfig): (request: Request) => Promise<Response> {
  const secret = config.secret;
  const llmUrl = config.llmUrl.replace(/\/+$/, "");
  const path = config.path ?? "/webhook";
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  if (!secret) throw new Error("GITHUB_WEBHOOK_SECRET is required");
  if (!llmUrl) throw new Error("LLM_URL is required");
  try {
    new URL(llmUrl);
  } catch {
    throw new Error("LLM_URL must be an absolute URL");
  }
  if (!path.startsWith("/")) throw new Error("Webhook path must start with '/'");
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error("maxBodyBytes must be a positive safe integer");
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return request.method === "GET"
        ? json({ ok: true, service: "github-webhook" })
        : json({ error: "method_not_allowed" }, 405);
    }

    if (url.pathname !== path) {
      return json({ error: "not_found" }, 404);
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }

    let rawBody: string;

    try {
      rawBody = await readBody(request, maxBodyBytes);
    } catch (error) {
      if (error instanceof Error && error.message === "payload_too_large") {
        return json({ error: "payload_too_large" }, 413);
      }
      return json({ error: "could_not_read_payload" }, 400);
    }

    if (!verifySignature(
      rawBody,
      request.headers.get("x-hub-signature-256"),
      secret,
    )) {
      return json({ error: "invalid_signature" }, 401);
    }

    const event = request.headers.get("x-github-event");
    const delivery = request.headers.get("x-github-delivery");

    if (!event || !delivery) {
      return json({ error: "missing_github_headers" }, 400);
    }

    let payload: unknown;

    try {
      payload = JSON.parse(rawBody);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }

    if (!isObject(payload)) {
      return json({ error: "invalid_payload" }, 400);
    }

    if (event === "ping") {
      console.log(JSON.stringify({
        type: "github.webhook.ping",
        delivery,
        repository: isObject(payload.repository)
          ? stringValue(payload.repository.full_name)
          : undefined,
      }));
      return json({ ok: true, event });
    }

    if (COMMENT_EVENTS.has(event as CommentEvent)) {
      const commentEvent = event as CommentEvent;
      logCommentEvent(commentEvent, delivery, payload);

      try {
        const llmResponse = await forwardCommentToLlm(llmUrl, commentEvent, delivery, payload);

        if (!llmResponse.ok) {
          console.error(JSON.stringify({
            type: "github.webhook.llm_forward_failed",
            event,
            delivery,
            status: llmResponse.status,
          }));
          return json({ error: "llm_forward_failed" }, 502);
        }

        console.log(JSON.stringify({
          type: "github.webhook.llm_forwarded",
          event,
          delivery,
          status: llmResponse.status,
        }));

        return json({ ok: true, event, forwarded: true });
      } catch (error) {
        console.error(JSON.stringify({
          type: "github.webhook.llm_forward_error",
          event,
          delivery,
          error: error instanceof Error ? error.message : "unknown",
        }));
        return json({ error: "llm_forward_error" }, 502);
      }
    }

    // The endpoint can receive other GitHub events without failing delivery.
    console.log(JSON.stringify({
      type: "github.webhook.ignored",
      event,
      delivery,
      repository: isObject(payload.repository)
        ? stringValue(payload.repository.full_name)
        : undefined,
    }));

    return json({ ok: true, ignored: true, event }, 202);
  };
}

if (import.meta.main) {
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
}
