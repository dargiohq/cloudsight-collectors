import http from "node:http";
import { randomUUID } from "node:crypto";

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_JOBS = 500;
// A bounded per-process envelope. Existing small/medium batches stay unchanged;
// operators can deliberately size this for supported payloads and memory budgets.
const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ACTIVE_JOBS = 4;
const DEFAULT_BODY_TIMEOUT_MS = 30000;

class RequestInputError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function positiveInteger(value, name, ceiling) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > ceiling) {
    throw new RangeError(`${name} must be a positive integer no greater than ${ceiling}`);
  }
  return number;
}

function tooLarge() {
  return new RequestInputError(413, "PAYLOAD_TOO_LARGE", "Collector payload exceeds the configured body limit");
}

export async function readJsonBody(request, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS) {
  const declared = request.headers["content-length"];
  if (declared !== undefined && Number(declared) > maxBodyBytes) throw tooLarge();

  // Use stream events so rejecting a chunk does not implicitly destroy the
  // socket before HTTP 413/408 can be returned to the caller.
  const body = await new Promise((resolve, reject) => {
    let length = 0;
    let settled = false;
    const chunks = [];
    const timer = setTimeout(() => fail(new RequestInputError(408, "REQUEST_TIMEOUT", "Collector request body did not complete before its deadline")), bodyTimeoutMs);
    function cleanup() {
      clearTimeout(timer);
      request.removeListener("data", onData);
      request.removeListener("end", onEnd);
      request.removeListener("aborted", onAborted);
      request.removeListener("error", onError);
    }
    function fail(error) {
      if (settled) return;
      settled = true;
      request.pause();
      cleanup();
      // A peer can disconnect after rejection while the response closes.
      request.once("error", () => {});
      reject(error);
    }
    function onData(chunk) {
      if (chunk.length > maxBodyBytes - length) return fail(tooLarge());
      length += chunk.length;
      chunks.push(chunk);
    }
    function onEnd() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, length).toString("utf8"));
    }
    function onAborted() {
      fail(new RequestInputError(400, "INVALID_REQUEST", "Collector request body was interrupted"));
    }
    function onError() {
      fail(new RequestInputError(400, "INVALID_REQUEST", "Collector request body could not be read"));
    }
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("aborted", onAborted);
    request.on("error", onError);
  });
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw new RequestInputError(400, "INVALID_JSON", "Collector request body must be valid JSON");
  }
}

export function writeJson(response, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload, null, 2);
  response.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...headers
  });
  response.end(body);
}

function rejectRequest(request, response, status, code, message, headers = {}) {
  // Do not continue reading an unadmitted/oversize body. Flush the small error
  // response, then close rather than leave an incomplete request on keepalive.
  if (response.destroyed || response.writableEnded) return;
  request.pause();
  request.once("error", () => {});
  response.once("finish", () => {
    if (!request.complete) request.destroy();
  });
  return writeJson(response, status, { status: code, error: message }, { "Connection": "close", ...headers });
}

function requestOrigin(request) {
  const protocol = request.headers["x-forwarded-proto"] || "http";
  const host = request.headers.host || "localhost";
  return `${protocol}://${host}`;
}

function cleanupJobs(jobs, ttlMs) {
  const cutoff = Date.now() - ttlMs;
  for (const [jobId, job] of jobs.entries()) {
    // Receipt TTL starts when work completes. Never orphan a running job.
    if (job.state === "COMPLETED" && job.completedAtEpochMs < cutoff) {
      jobs.delete(jobId);
    }
  }
}

function reserveJobRecord(jobs, maxJobs) {
  if (jobs.size < maxJobs) return true;
  // Like the previous count cap, terminal history can be compacted under
  // pressure. Choose the oldest completed record, not the oldest admission.
  const completed = [...jobs.values()].filter(job => job.state === "COMPLETED")
    .sort((a, b) => a.completedAtEpochMs - b.completedAtEpochMs);
  for (const job of completed) {
    if (jobs.size < maxJobs) break;
    jobs.delete(job.jobId);
  }
  return jobs.size < maxJobs;
}

function jobPayload(job, origin) {
  const payload = {
    status: job.state,
    state: job.state,
    requestId: job.requestId,
    jobId: job.jobId,
    acceptedAt: job.acceptedAt,
    pollPath: `/status/${job.jobId}`,
    pollUrl: `${origin}/status/${job.jobId}`
  };

  if (job.startedAt) {
    payload.startedAt = job.startedAt;
  }
  if (job.completedAt) {
    payload.completedAt = job.completedAt;
    payload.durationMs = Math.max(0, (job.completedAtEpochMs || 0) - (job.startedAtEpochMs || job.acceptedAtEpochMs || 0));
  }
  if (job.state === "RUNNING" && typeof job.attempt === "number") {
    payload.attempt = job.attempt;
  }
  if (job.state === "COMPLETED") {
    payload.status = job.resultStatus || "SUCCESS";
    payload.result = job.result ?? {};
    if (job.error) {
      payload.error = job.error;
    }
  }
  return payload;
}

export function createJsonServer(handler, options = {}) {
  const jobs = new Map();
  const jobTtlMs = positiveInteger(options.jobTtlMs ?? DEFAULT_JOB_TTL_MS, "jobTtlMs", 86400000);
  const maxJobs = positiveInteger(options.maxJobs ?? DEFAULT_MAX_JOBS, "maxJobs", 5000);
  const maxActiveJobs = positiveInteger(options.maxActiveJobs ?? process.env.COLLECTOR_MAX_ACTIVE_JOBS ?? Math.min(DEFAULT_MAX_ACTIVE_JOBS, maxJobs), "maxActiveJobs", Math.min(64, maxJobs));
  const maxBodyBytes = positiveInteger(options.maxBodyBytes ?? process.env.COLLECTOR_MAX_BODY_BYTES ?? DEFAULT_MAX_BODY_BYTES, "maxBodyBytes", 32 * 1024 * 1024);
  const bodyTimeoutMs = positiveInteger(options.bodyTimeoutMs ?? process.env.COLLECTOR_BODY_TIMEOUT_MS ?? DEFAULT_BODY_TIMEOUT_MS, "bodyTimeoutMs", 120000);
  // Includes bodies being read/parsed as well as accepted and running jobs.
  let activeAdmissions = 0;

  return http.createServer(async (request, response) => {
    const startedAt = Date.now();
    const requestId = Math.random().toString(36).slice(2, 10);
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const origin = requestOrigin(request);

    try {
      if (options.retired) {
        if (request.method === "GET" && url.pathname === "/health") {
          return writeJson(response, 200, { status: "retired", acceptingEvents: false });
        }
        return writeJson(response, 410, { status: "RETIRED", acceptingEvents: false });
      }
      cleanupJobs(jobs, jobTtlMs);

      if (request.method === "GET" && url.pathname === "/") {
        return writeJson(response, 200, {
          status: "ok",
          mode: "collector",
          method: "POST",
          health: "/health",
          pollTemplate: "/status/{jobId}"
        });
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return writeJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && url.pathname.startsWith("/status/")) {
        const jobId = url.pathname.replace(/^\/status\//, "").trim();
        const job = jobs.get(jobId);
        if (!job) {
          return writeJson(response, 404, {
            status: "NOT_FOUND",
            state: "NOT_FOUND",
            jobId
          });
        }
        const payload = jobPayload(job, origin);
        const code = job.state === "COMPLETED" ? 200 : 202;
        return writeJson(response, code, payload);
      }
      if (request.method !== "POST") {
        return writeJson(response, 405, { error: "Method not allowed" });
      }

      if (activeAdmissions >= maxActiveJobs) {
        return rejectRequest(request, response, 429, "CAPACITY_EXCEEDED", "Collector is at its active job limit", { "Retry-After": "1" });
      }
      activeAdmissions++;
      let body;
      try {
        body = await readJsonBody(request, maxBodyBytes, bodyTimeoutMs);
      } catch (error) {
        activeAdmissions--;
        if (error instanceof RequestInputError) return rejectRequest(request, response, error.status, error.code, error.message);
        throw error;
      }
      if (!reserveJobRecord(jobs, maxJobs)) {
        activeAdmissions--;
        return rejectRequest(request, response, 429, "CAPACITY_EXCEEDED", "Collector job registry is full", { "Retry-After": "1" });
      }
      const jobId = randomUUID();
      const acceptedAt = new Date().toISOString();
      const job = {
        jobId,
        requestId,
        state: "ACCEPTED",
        acceptedAt,
        acceptedAtEpochMs: Date.now()
      };
      jobs.set(jobId, job);

      console.log(`[collector:${requestId}] ${request.method} ${url.pathname} accepted job=${jobId}`);

      void Promise.resolve().then(async () => {
        job.state = "RUNNING";
        job.startedAt = new Date().toISOString();
        job.startedAtEpochMs = Date.now();
        try {
          const result = await handler({ request, body, requestId, jobId });
          job.state = "COMPLETED";
          job.completedAt = new Date().toISOString();
          job.completedAtEpochMs = Date.now();
          job.result = result ?? {};
          job.resultStatus = result?.status || "SUCCESS";
          console.log(`[collector:${requestId}] completed job=${jobId} in ${job.completedAtEpochMs - startedAt}ms with status=${job.resultStatus}`);
        } catch (error) {
          job.state = "COMPLETED";
          job.completedAt = new Date().toISOString();
          job.completedAtEpochMs = Date.now();
          job.resultStatus = "ERROR";
          job.error = error instanceof Error ? error.message : "Unexpected collector failure";
          job.result = {
            status: "ERROR",
            error: job.error
          };
          console.error(`[collector:${requestId}] failed job=${jobId} in ${job.completedAtEpochMs - startedAt}ms`, error);
        } finally {
          activeAdmissions--;
        }
      });

      return writeJson(response, 202, jobPayload(job, origin));
    } catch (error) {
      console.error(`[collector:${requestId}] failed in ${Date.now() - startedAt}ms`, error);
      return writeJson(response, 500, {
        error: error instanceof Error ? error.message : "Unexpected collector failure"
      });
    }
  });
}
