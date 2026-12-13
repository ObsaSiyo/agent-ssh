// features/adapters/register.ts
import { Type } from "@sinclair/typebox";
import { z as z2 } from "zod";

// contracts/worker-schema.ts
import { z } from "zod";
var common = z.object({
  host: z.string().min(1).max(255).describe("OpenSSH host alias or hostname"),
  username: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  keyPath: z.string().min(1).optional(),
  configFile: z.string().min(1).optional().describe("Optional agent-ssh JSON host configuration file"),
  hostKeyPolicy: z.enum(["strict", "accept-new", "ssh-config"]).default("strict"),
  transport: z.enum(["shell", "sftp"]).default("shell"),
  timeoutMs: z.number().int().min(1).max(3e5).default(3e4)
});
var remotePath = z.string().regex(/^\/[^\0]*$/, "Use an absolute remote path, including /C:/... for Windows");
var encoding = z.enum(["utf8", "base64"]).default("utf8");
var operationSchemas = {
  read: common.extend({
    path: remotePath,
    maxBytes: z.number().int().min(0).max(1048576).default(65536),
    encoding
  }).strict(),
  write: common.extend({
    path: remotePath,
    content: z.string().max(1398104),
    encoding,
    atomic: z.boolean().default(false)
  }).strict(),
  edit: common.extend({
    path: remotePath,
    content: z.string().max(1398104),
    encoding,
    checksum: z.string().min(1),
    atomic: z.boolean().default(false)
  }).strict(),
  list: common.extend({ path: remotePath }).strict(),
  stat: common.extend({ path: remotePath }).strict(),
  home: common.strict(),
  exec: common.extend({
    command: z.string().min(1).max(32768),
    maxBytes: z.number().int().min(1).max(1048576).default(65536)
  }).strict(),
  upload: common.extend({ path: remotePath, localPath: z.string().min(1), atomic: z.boolean().default(false) }).strict(),
  download: common.extend({ path: remotePath, localPath: z.string().min(1) }).strict()
};
var requestSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("call"),
    id: z.string().min(1),
    op: z.enum(["read", "write", "edit", "list", "stat", "home", "exec", "upload", "download"]),
    params: z.unknown(),
    cwd: z.string().min(1)
  }).strict(),
  z.object({ type: z.literal("cancel"), id: z.string().min(1) }).strict()
]);
var operationRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("read"), params: operationSchemas.read }),
  z.object({ op: z.literal("write"), params: operationSchemas.write }),
  z.object({ op: z.literal("edit"), params: operationSchemas.edit }),
  z.object({ op: z.literal("list"), params: operationSchemas.list }),
  z.object({ op: z.literal("stat"), params: operationSchemas.stat }),
  z.object({ op: z.literal("home"), params: operationSchemas.home }),
  z.object({ op: z.literal("exec"), params: operationSchemas.exec }),
  z.object({ op: z.literal("upload"), params: operationSchemas.upload }),
  z.object({ op: z.literal("download"), params: operationSchemas.download })
]);

// features/adapters/register.ts
var tools = {
  read: {
    approval: "read",
    description: "Read a bounded remote file over OpenSSH. Returns content and a checksum for ssh_edit only when not truncated. Use base64 for binary files; Windows paths use /C:/... ."
  },
  write: {
    approval: "write",
    description: "Write a remote file, without a concurrency check. Use ssh_edit with the checksum from ssh_read to avoid overwriting another writer. Atomic replacement is opt-in and changes file identity."
  },
  edit: {
    approval: "write",
    description: "Replace a remote regular file only if its checksum still matches a complete ssh_read. Refuses conflicts, symlinks and non-regular files. Sends the complete new content, not a patch."
  },
  list: {
    approval: "read",
    description: "List a remote directory over OpenSSH, using POSIX, PowerShell or opt-in SFTP."
  },
  stat: {
    approval: "read",
    description: "Classify a remote path as file, directory, other or missing."
  },
  home: { approval: "read", description: "Resolve the remote account home directory." },
  exec: {
    approval: "exec",
    description: "Execute a command in the remote native login shell. Commands are never retried; errors, cancellation and output limits do not undo remote effects. Use PowerShell syntax on Windows hosts configured with PowerShell."
  },
  upload: {
    approval: "write",
    description: "Stream a local regular file to the remote path using SFTP. Paths are relative to the current local working directory. Never retries an uncertain transfer."
  },
  download: {
    approval: "write",
    description: "Stream a remote file using SFTP into a private local staging file, then atomically replace localPath. Leaves an existing local file unchanged when transfer fails."
  }
};
function registerSSH(host, client) {
  for (const op of Object.keys(tools)) {
    const spec = tools[op];
    host.registerTool({
      name: `ssh_${op}`,
      label: `SSH ${op}`,
      ...spec,
      parameters: Type.Unsafe(
        z2.toJSONSchema(operationSchemas[op], { target: "draft-7", io: "input" })
      ),
      async execute(_id, params, signal, onUpdate, ctx) {
        const result = await client.call(op, params, {
          cwd: ctx.cwd,
          signal,
          timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : void 0,
          onProgress: (progress) => onUpdate?.({
            content: [
              {
                type: "text",
                text: `Transferred ${progress.bytesTransferred} bytes${progress.totalBytes === void 0 ? "" : ` of ${progress.totalBytes}`}`
              }
            ],
            details: progress
          })
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
    });
  }
  host.on("session_shutdown", () => client.close());
}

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
import { z as z3 } from "zod";
var id = z3.string().min(1);
var responseSchema = z3.discriminatedUnion("type", [
  z3.object({ type: z3.literal("ready"), version: z3.literal(1) }),
  z3.object({ type: z3.literal("result"), id, result: z3.unknown() }),
  z3.object({
    type: z3.literal("progress"),
    id,
    progress: z3.object({
      bytesTransferred: z3.number().int().nonnegative(),
      totalBytes: z3.number().int().nonnegative().optional()
    })
  }),
  z3.object({
    type: z3.literal("error"),
    id,
    error: z3.object({ name: z3.string(), message: z3.string(), code: z3.string().optional() })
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

// src/extensions.ts
function extensions(host) {
  registerSSH(host, new SSHWorkerClient());
}
export {
  extensions as default
};
