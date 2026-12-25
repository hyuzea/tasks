import type { CommentEvent, JsonObject } from "../types.ts";
import { isObject, numberValue, stringValue } from "../github/comments.ts";

export async function forwardCommentToLlm(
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
