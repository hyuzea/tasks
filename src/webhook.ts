import type { CommentEvent, JsonObject, WebhookConfig } from "./types.ts";
import {
  COMMENT_EVENTS,
  isObject,
  logCommentEvent,
  stringValue,
} from "./github/comments.ts";
import { getCommentedCode } from "./github/code.ts";
import { verifyGitHubSignature } from "./github/signature.ts";
import { forwardCommentToLlm } from "./llm/forward.ts";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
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

export function createWebhookHandler(
  config: WebhookConfig,
): (request: Request) => Promise<Response> {
  const secret = config.secret;
  const llmUrl = config.llmUrl.replace(/\\/+$/, "");
  const path = config.path ?? "/";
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

    if (!verifyGitHubSignature(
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

      const comment = isObject(payload.comment) ? payload.comment : {};
      const commentBody = stringValue(comment.body) ?? "";

      if (!commentBody.trim()) {
        return json({ ok: true, event, forwarded: false, reason: "empty_comment" });
      }

      try {
        const code = await getCommentedCode(commentEvent, payload);

        if (!code) {
          console.warn(JSON.stringify({
            type: "github.webhook.code_context_missing",
            event,
            delivery,
          }));
          return json({
            ok: true,
            event,
            forwarded: false,
            reason: "code_context_missing",
          });
        }

        const llmResponse = await forwardCommentToLlm(llmUrl, code, commentBody);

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
          type: "github.webhook.processing_error",
          event,
          delivery,
          error: error instanceof Error ? error.message : "unknown",
        }));
        return json({ error: "processing_error" }, 502);
      }
    }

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
