import type { CommentEvent, JsonObject } from "../types.ts";

export const COMMENT_EVENTS = new Set<CommentEvent>([
  "commit_comment",
  "pull_request_review_comment",
  "issue_comment",
]);

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

export function logCommentEvent(
  event: CommentEvent,
  delivery: string,
  payload: JsonObject,
): void {
  const repository = isObject(payload.repository) ? payload.repository : {};
  const sender = isObject(payload.sender) ? payload.sender : {};
  const comment = isObject(payload.comment) ? payload.comment : {};

  console.log(JSON.stringify({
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
    commitId: stringValue(payload.commit_id) ?? stringValue(comment.commit_id),
    path: stringValue(comment.path),
    line: numberValue(comment.line),
    createdAt: stringValue(comment.created_at),
    updatedAt: stringValue(comment.updated_at),
  }));
}
