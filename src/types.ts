export type JsonObject = Record<string, unknown>;

export type CommentEvent =
  | "commit_comment"
  | "pull_request_review_comment"
  | "issue_comment";

export interface WebhookConfig {
  secret: string;
  llmUrl: string;
  path?: string;
  maxBodyBytes?: number;
}
