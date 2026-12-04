export type FailureCategory = "git_network" | "github_api" | "transient" | "permanent";

export interface FailureClassification {
  transient: boolean;
  category: FailureCategory;
  statusCode?: number;
  code?: string;
  message: string;
}

const TRANSIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const GIT_NETWORK_PATTERN =
  /could not resolve host|unable to access|failed to connect|the remote end hung up unexpectedly|early eof|rpc failed|ssl_error_syscall|gnutls_handshake|connection reset by peer|operation timed out|connection timed out/i;

const GENERIC_TRANSIENT_PATTERN =
  /econnreset|etimedout|eai_again|enotfound|econnrefused|ehostunreach|enetunreach|esockettimedout|fetch failed|network error|socket hang up|service unavailable|bad gateway|gateway timeout|too many requests|secondary rate limit|rate limit/i;

const TRANSIENT_HTTP_MESSAGE_PATTERN =
  /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*:?\s*(429|5\d\d)\b/i;

function extractErrorDetails(
  error: unknown,
  visited = new Set<unknown>(),
): { messages: string[]; codes: string[]; statuses: number[]; names: string[] } {
  const messages: string[] = [];
  const codes: string[] = [];
  const statuses: number[] = [];
  const names: string[] = [];

  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined || cur === null || visited.has(cur)) continue;
    visited.add(cur);

    if (typeof cur === "string") {
      messages.push(cur);
      continue;
    }

    if (cur instanceof Error) {
      if (cur.name) names.push(cur.name);
      if (cur.message) messages.push(cur.message);
    }

    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      if (typeof rec["message"] === "string" && !(cur instanceof Error)) {
        messages.push(rec["message"]);
      }
      if (typeof rec["code"] === "string") {
        codes.push(rec["code"].toUpperCase());
      }
      for (const key of ["status", "statusCode"] as const) {
        const val = rec[key];
        if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) {
          statuses.push(val);
        }
      }
      if ("cause" in rec && rec["cause"] !== undefined) {
        queue.push(rec["cause"]);
      }
      if ("response" in rec && typeof rec["response"] === "object" && rec["response"] !== null) {
        queue.push(rec["response"]);
      }
    }
  }

  return { messages, codes, statuses, names };
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Classifies worker and webhook errors into transient (retryable with exponential backoff
 * and jitter) vs permanent (dead-letter immediately without burning retry budget).
 */
export function classifyFailure(error: unknown): FailureClassification {
  const { messages, codes, statuses, names } = extractErrorDetails(error);
  const combinedMessage = messages.join(" | ").trim() || String(error);

  const transientStatus = statuses.find(isTransientHttpStatus);
  if (transientStatus !== undefined) {
    return {
      transient: true,
      category: "github_api",
      statusCode: transientStatus,
      message: combinedMessage,
    };
  }

  const httpMatch = TRANSIENT_HTTP_MESSAGE_PATTERN.exec(combinedMessage);
  if (httpMatch?.[1] !== undefined) {
    const parsedStatus = Number(httpMatch[1]);
    return {
      transient: true,
      category: "github_api",
      statusCode: parsedStatus,
      message: combinedMessage,
    };
  }

  const transientCode = codes.find((code) => TRANSIENT_ERROR_CODES.has(code));
  if (transientCode !== undefined) {
    return {
      transient: true,
      category: names.includes("GitCommandError") ? "git_network" : "transient",
      code: transientCode,
      message: combinedMessage,
    };
  }

  if (GIT_NETWORK_PATTERN.test(combinedMessage)) {
    return {
      transient: true,
      category: "git_network",
      message: combinedMessage,
    };
  }

  if (GENERIC_TRANSIENT_PATTERN.test(combinedMessage)) {
    return {
      transient: true,
      category: "transient",
      message: combinedMessage,
    };
  }

  return {
    transient: false,
    category: "permanent",
    message: combinedMessage,
  };
}
