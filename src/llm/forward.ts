export async function forwardCommentToLlm(
  llmUrl: string,
  code: string,
  comment: string,
): Promise<Response> {
  const endpoint = llmUrl.replace(/\\/+$/, "") + "/chat/completion";

  return fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messages: [{
        role: "user",
        content: JSON.stringify({ code, comment }),
      }],
    }),
    signal: AbortSignal.timeout(30_000),
  });
}
