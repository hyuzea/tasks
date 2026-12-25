import type { CommentEvent, JsonObject } from "../types.ts";
import { isObject, numberValue, stringValue } from "./comments.ts";

function codeFromDiffHunk(comment: JsonObject): string | undefined {
  const hunk = stringValue(comment.diff_hunk);
  if (!hunk) return undefined;

  const side = stringValue(comment.side) ?? "RIGHT";
  const targetLine = side === "LEFT"
    ? numberValue(comment.original_line) ?? numberValue(comment.line)
    : numberValue(comment.line) ?? numberValue(comment.original_line);
  const startLine = side === "LEFT"
    ? numberValue(comment.start_line) ?? targetLine
    : numberValue(comment.start_line) ?? targetLine;

  const firstLine = targetLine === undefined
    ? undefined
    : Math.min(startLine ?? targetLine, targetLine);
  const lastLine = targetLine === undefined
    ? undefined
    : Math.max(startLine ?? targetLine, targetLine);

  let oldLine = 0;
  let newLine = 0;
  const selected: string[] = [];

  for (const line of hunk.split("\n")) {
    const header = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }

    if (line.startsWith("\\")) continue;

    const prefix = line[0];
    if (prefix === " ") {
      const currentLine = side === "LEFT" ? oldLine : newLine;
      if (firstLine === undefined || (currentLine >= firstLine && currentLine <= lastLine!)) {
        selected.push(line.slice(1));
      }
      oldLine++;
      newLine++;
    } else if (prefix === "+") {
      if (side === "RIGHT" &&
          (firstLine === undefined || (newLine >= firstLine && newLine <= lastLine!))) {
        selected.push(line.slice(1));
      }
      newLine++;
    } else if (prefix === "-") {
      if (side === "LEFT" &&
          (firstLine === undefined || (oldLine >= firstLine && oldLine <= lastLine!))) {
        selected.push(line.slice(1));
      }
      oldLine++;
    }
  }

  return selected.join("\n").trim() || undefined;
}

function githubHeaders(accept: string): Headers {
  const headers = new Headers({
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
  });

  const token = Bun.env.GITHUB_TOKEN;
  if (token) headers.set("Authorization", "Bearer " + token);

  return headers;
}

async function codeFromCommitPosition(
  repositoryName: string,
  path: string,
  commitSha: string,
  position: number,
): Promise<string | undefined> {
  const parts = repositoryName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;

  const url =
    "https://api.github.com/repos/" +
    encodeURIComponent(parts[0]) +
    "/" +
    encodeURIComponent(parts[1]) +
    "/commits/" +
    encodeURIComponent(commitSha);

  const response = await fetch(url, {
    headers: githubHeaders("application/vnd.github+json"),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) return undefined;

  const data: unknown = await response.json();
  if (!isObject(data) || !Array.isArray(data.files)) return undefined;

  const file = data.files.find((item) =>
    isObject(item) && stringValue(item.filename) === path
  );
  if (!isObject(file)) return undefined;

  const patch = stringValue(file.patch);
  if (!patch) return undefined;

  let insideHunk = false;
  let currentPosition = 0;

  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      insideHunk = true;
      continue;
    }

    if (!insideHunk || line.startsWith("\\")) continue;

    currentPosition++;
    if (currentPosition !== position) continue;

    const prefix = line[0];
    if (prefix === " " || prefix === "+" || prefix === "-") {
      return line.slice(1).trim() || undefined;
    }

    return undefined;
  }

  return undefined;
}

async function codeFromFileLine(
  repositoryName: string,
  path: string,
  commitSha: string,
  comment: JsonObject,
): Promise<string | undefined> {
  const lineNumber =
    numberValue(comment.line) ??
    numberValue(comment.original_line);

  if (!lineNumber || lineNumber < 1) return undefined;

  const parts = repositoryName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;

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
    encodeURIComponent(parts[0]) +
    "/" +
    encodeURIComponent(parts[1]) +
    "/contents/" +
    safePath +
    "?ref=" +
    encodeURIComponent(commitSha);

  const response = await fetch(url, {
    headers: githubHeaders("application/vnd.github.raw+json"),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) return undefined;

  const source = await response.text();
  const lines = source.split("\n");
  const startLine = numberValue(comment.start_line) ?? lineNumber;
  const start = Math.max(0, Math.min(startLine, lineNumber) - 1);
  const end = Math.min(lines.length, Math.max(startLine, lineNumber));

  return lines.slice(start, end).join("\n").trim() || undefined;
}

export async function getCommentedCode(
  event: CommentEvent,
  payload: JsonObject,
): Promise<string | undefined> {
  const comment = isObject(payload.comment) ? payload.comment : {};
  const repository = isObject(payload.repository) ? payload.repository : {};
  const repositoryName = stringValue(repository.full_name);
  const path = stringValue(comment.path);
  const commitSha =
    stringValue(comment.commit_id) ??
    stringValue(comment.original_commit_id) ??
    stringValue(payload.commit_id);

  const diffCode = codeFromDiffHunk(comment);
  if (diffCode) return diffCode;

  if (!repositoryName || !path || !commitSha) return undefined;

  if (event === "commit_comment") {
    const position = numberValue(comment.position);
    if (position && position > 0) {
      const code = await codeFromCommitPosition(
        repositoryName,
        path,
        commitSha,
        position,
      );
      if (code) return code;
    }
  }

  return codeFromFileLine(repositoryName, path, commitSha, comment);
}
