import type { CommentEvent, JsonObject } from "../types.ts";
import { isObject, numberValue, stringValue } from "./comments.ts";

function codeFromDiffHunk(comment: JsonObject): string | undefined {
  const hunk = stringValue(comment.diff_hunk);
  if (!hunk) return undefined;

  const side = stringValue(comment.side) ?? "RIGHT";
  const lines = hunk.split("\n");
  const codeLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("@@")) continue;
    if (line.startsWith("\\") ) continue;

    const prefix = line[0];
    if (prefix === " ") {
      codeLines.push(line.slice(1));
    } else if (side === "RIGHT" && prefix === "+") {
      codeLines.push(line.slice(1));
    } else if (side === "LEFT" && prefix === "-") {
      codeLines.push(line.slice(1));
    }
  }

  const code = codeLines.join("\n").trim();
  return code || undefined;
}

async function fileCodeAtComment(
  repositoryName: string,
  path: string,
  commitSha: string,
  comment: JsonObject,
): Promise<string | undefined> {
  const lineNumber =
    numberValue(comment.line) ??
    numberValue(comment.original_line);

  if (!lineNumber || lineNumber < 1) return undefined;

  const [owner, repository] = repositoryName.split("/");
  if (!owner || !repository || repositoryName.split("/").length !== 2) {
    return undefined;
  }

  const safePath = path
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");

  if (!safePath || path.split("/").some((part) => part === "." || part === "..")) {
    return undefined;
  }

  const url =
    "https://api.github.com/repos/" +
    encodeURIComponent(owner) +
    "/" +
    encodeURIComponent(repository) +
    "/contents/" +
    safePath +
    "?ref=" +
    encodeURIComponent(commitSha);

  const headers = new Headers({
    Accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": "2022-11-28",
  });

  const token = Bun.env.GITHUB_TOKEN;
  if (token) headers.set("Authorization", "Bearer " + token);

  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) return undefined;

  const source = await response.text();
  const lines = source.split("\n");
  const start = Math.max(0, lineNumber - 5);
  const end = Math.min(lines.length, lineNumber + 4);

  return lines.slice(start, end).join("\n").trim() || undefined;
}

export async function getCommentedCode(
  event: CommentEvent,
  payload: JsonObject,
): Promise<string | undefined> {
  const comment = isObject(payload.comment) ? payload.comment : {};

  const diffCode = codeFromDiffHunk(comment);
  if (diffCode) return diffCode;

  const repository = isObject(payload.repository) ? payload.repository : {};
  const repositoryName = stringValue(repository.full_name);
  const path = stringValue(comment.path);
  const commitSha =
    stringValue(comment.commit_id) ??
    stringValue(comment.original_commit_id) ??
    stringValue(payload.commit_id);

  if (!repositoryName || !path || !commitSha) return undefined;

  return fileCodeAtComment(repositoryName, path, commitSha, comment);
}
