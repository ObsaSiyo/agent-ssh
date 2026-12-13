// features/worker/client.ts
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

// utils/line-frames.ts
var MAX_FRAME = 4 * 1024 * 1024;
var LineFrames = class {
  constructor(consume) {
    this.consume = consume;
  }
  consume;
  #buffer = "";
  push(chunk) {
    this.#buffer += chunk;
    let end;
    while ((end = this.#buffer.indexOf("\n")) !== -1) {
      if (end > MAX_FRAME) throw new Error("SSH worker frame exceeds 4 MiB characters");
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      this.consume(JSON.parse(line));
    }
    if (this.#buffer.length > MAX_FRAME)
      throw new Error("SSH worker frame exceeds 4 MiB characters");
  }
  finish() {
    if (this.#buffer.length) throw new Error("SSH worker ended with an incomplete frame");
  }
};

// utils/package-root.ts
var packageRootURL = new URL("../", import.meta.url);

// contracts/worker-responses.ts
import { z } from "zod";
var id = z.string().min(1);
var responseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), version: z.literal(1) }),
  z.object({ type: z.literal("result"), id, result: z.unknown() }),
  z.object({
    type: z.literal("progress"),
    id,
    progress: z.object({
      bytesTransferred: z.number().int().nonnegative(),
      totalBytes: z.number().int().nonnegative().optional()
    })
  }),
  z.object({
    type: z.literal("error"),
    id,
    error: z.object({ name: z.string(), message: z.string(), code: z.string().optional() })
  })
]);

// features/worker/client.ts
var SSHWorkerClient = class {
  constructor(options = {}) {
    this.options = options;
  }
  options;
  #child;
  #pending = /* @__PURE__ */ new Map();
  #closed = false;
  #start() {
    if (this.#child) return this.#child;
    const worker = this.options.worker ?? new URL("src/worker.ts", packageRootURL);
    const child = spawn(
      this.options.bun ?? process.env.AGENT_SSH_BUN ?? "bun",
      [
        "--tsconfig-override",
        fileURLToPath(new URL("tsconfig.json", packageRootURL)),
        fileURLToPath(worker)
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );
    this.#child = child;
    let ready = false;
    let stderr = "";
    const fail = (error) => {
      if (this.#child !== child) return;
      this.#child = void 0;
      for (const pending of this.#pending.values()) {
        pending.cleanup();
        pending.reject(error);
      }
      this.#pending.clear();
      child.kill("SIGKILL");
    };
    const frames = new LineFrames((value) => {
      const message = responseSchema.parse(value);
      if (message.type === "ready") {
        if (ready) throw new Error("Duplicate SSH worker handshake");
        ready = true;
        return;
      }
      if (!ready) throw new Error("SSH worker response arrived before its handshake");
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      if (message.type === "progress") {
        try {
          pending.progress?.(message.progress);
        } catch (error) {
          this.#cancel(message.id, error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
      this.#pending.delete(message.id);
      pending.cleanup();
      if (message.type === "result") pending.resolve(message.result);
      else
        pending.reject(
          Object.assign(new Error(message.error.message), {
            name: message.error.name,
            code: message.error.code
          })
        );
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.stdout.on("data", (chunk) => {
      try {
        frames.push(chunk);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stdin.on("error", (error) => fail(error));
    child.on(
      "error",
      (error) => fail(
        new Error(
          `Cannot start the SSH worker. Install Bun >=1.4.4 or set AGENT_SSH_BUN. ${error.message}`,
          {
            cause: error
          }
        )
      )
    );
    child.on("close", (code, signal) => {
      fail(
        new Error(
          `SSH worker disconnected (${signal ?? code}); operations were not replayed and remote effects may already have occurred.${stderr ? `
${stderr}` : ""}`
        )
      );
    });
    return child;
  }
  #cancel(id2, error) {
    const pending = this.#pending.get(id2);
    if (!pending) return;
    this.#pending.delete(id2);
    pending.cleanup();
    pending.reject(error);
    this.#child?.stdin.write(`${JSON.stringify({ type: "cancel", id: id2 })}
`);
  }
  async call(op, params, options = {}) {
    if (this.#closed) throw new Error("SSH worker client is closed");
    options.signal?.throwIfAborted();
    if (this.#pending.size >= 32) throw new Error("SSH worker client queue is full (32 pending)");
    const timeout = options.timeoutMs ?? 3e4;
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 3e5)
      throw new RangeError("SSH timeout must be 1\u2013300000 ms");
    const id2 = randomUUID();
    const line = JSON.stringify({
      type: "call",
      id: id2,
      op,
      params,
      cwd: options.cwd ?? process.cwd()
    });
    if (line.length > MAX_FRAME) throw new Error("SSH request exceeds the worker frame limit");
    const child = this.#start();
    const { promise, resolve, reject } = Promise.withResolvers();
    const abort = () => this.#cancel(
      id2,
      Object.assign(
        new Error("SSH operation cancelled; remote effects may already have occurred"),
        {
          name: "AbortError"
        }
      )
    );
    const timer = setTimeout(
      () => this.#cancel(
        id2,
        Object.assign(
          new Error(
            "SSH worker response deadline exceeded; remote effects may already have occurred"
          ),
          { name: "TimeoutError" }
        )
      ),
      timeout + 5e3
    );
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    };
    this.#pending.set(id2, { resolve, reject, progress: options.onProgress, cleanup });
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdin.write(`${line}
`);
    return promise;
  }
  async close() {
    this.#closed = true;
    const child = this.#child;
    if (!child) return;
    for (const id2 of this.#pending.keys()) this.#cancel(id2, new Error("SSH worker client closed"));
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5e3);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.end();
    await promise;
  }
};
export {
  SSHWorkerClient
};
