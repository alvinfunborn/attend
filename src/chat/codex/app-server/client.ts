import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { spawnCli } from "../../../core/spawn.js";
import type { AppServerMessage, JsonRpcId } from "./types.js";

// Resume/history responses can be large, but must never approach V8's string limit.
export const MAX_APP_SERVER_MESSAGE_BYTES = 32 * 1024 * 1024;
const OVERSIZED_RESPONSE_DRAIN_TIMEOUT_MS = 30_000;
const EXIT_DRAIN_TIMEOUT_MS = 1_000;
const DISPATCH_BATCH_MESSAGES = 64;
const DISPATCH_BATCH_MS = 8;
// Codex serializes successful replies with the numeric request id before result.
const RESPONSE_HEADER =
  /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(\d+)\s*,\s*"result"\s*:/;

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AppServerRequestOptions {
  timeoutMs?: number;
}

export class AppServerRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

export interface AppServerClientLike {
  start(): Promise<void>;
  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: AppServerRequestOptions,
  ): Promise<T>;
  respond(id: JsonRpcId, result: unknown): void;
  respondError(id: JsonRpcId, message: string): void;
  onMessage(listener: (message: AppServerMessage) => void): () => void;
  shutdown(): void;
}

/** A single initialized JSONL connection to `codex app-server --stdio`. */
export class CodexAppServerClient implements AppServerClientLike {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly events = new EventEmitter();
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private nextId = 1;
  private starting: Promise<void> | null = null;
  private ready = false;
  private stderr = "";
  private stopped = false;
  private closeReader: (() => void) | null = null;

  constructor(private readonly bin = "codex") {}

  start(): Promise<void> {
    if (this.ready && this.child) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.open().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options: AppServerRequestOptions = {},
  ): Promise<T> {
    await this.start();
    const id = this.nextId++;
    const result = this.pendingRequest(id, method, options.timeoutMs);
    try {
      this.write({ method, id, ...(params === undefined ? {} : { params }) });
    } catch (error) {
      this.rejectRequest(id, error instanceof Error ? error : new Error(String(error)));
    }
    return (await result) as T;
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: JsonRpcId, message: string): void {
    this.write({ id, error: { code: -32601, message } });
  }

  onMessage(listener: (message: AppServerMessage) => void): () => void {
    this.events.on("message", listener);
    return () => this.events.off("message", listener);
  }

  shutdown(): void {
    this.stopped = true;
    this.ready = false;
    const child = this.child;
    this.child = null;
    this.closeReader?.();
    this.closeReader = null;
    child?.kill("SIGTERM");
    this.rejectPending(new Error("codex app-server stopped"));
  }

  private async open(): Promise<void> {
    this.stopped = false;
    const child = spawnCli(this.bin, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.stderr = (this.stderr + chunk).slice(-8000);
    });
    child.stdin.on("error", (error) => this.fail(child, error));
    child.stdout.on("error", (error) => this.fail(child, error));
    child.stderr.on("error", (error) => this.fail(child, error));
    child.once("error", (error) => this.fail(child, error));
    // readline buffers an unfinished line without a bound, throwing an uncaught
    // RangeError for runaway output. Check each segment before concatenating it.
    const firstRequestId = this.nextId;
    let line = "";
    let bytes = 0;
    let header = "";
    let chunk = "";
    let offset = 0;
    let continuation: ReturnType<typeof setImmediate> | undefined;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    let exitError: Error | undefined;
    let stdoutEnded = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finishDrain = () => {
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      drainTimer = undefined;
    };
    child.stdout.setEncoding("utf8");
    const finishStdout = () => {
      if (this.child !== child) return;
      if (line) this.receive(line);
      this.fail(child, exitError ?? new Error("codex app-server stdout closed"));
    };
    const onReadable = () => {
      if (continuation !== undefined) return;
      const deadline = performance.now() + DISPATCH_BATCH_MS;
      let segments = 0;
      while (this.child === child) {
        if (
          segments > 0 &&
          (segments >= DISPATCH_BATCH_MESSAGES || performance.now() >= deadline)
        ) {
          // Leave unread bytes in the pipe so bursts exert backpressure.
          // Retain only the current chunk and finish its frames in FIFO order.
          continuation = setImmediate(() => {
            continuation = undefined;
            onReadable();
          });
          return;
        }
        if (offset >= chunk.length) {
          chunk = child.stdout.read() ?? "";
          offset = 0;
          if (!chunk) {
            if (stdoutEnded) finishStdout();
            return;
          }
        }
        segments += 1;
        const newline = chunk.indexOf("\n", offset);
        const end = newline < 0 ? chunk.length : newline;
        const segment = chunk.slice(offset, end);
        offset = newline < 0 ? end : end + 1;
        if (drainTimer !== undefined) {
          if (newline >= 0) finishDrain();
          continue;
        }
        if (header.length < 128) header += segment.slice(0, 128 - header.length);
        bytes += Buffer.byteLength(segment, "utf8");
        if (bytes > MAX_APP_SERVER_MESSAGE_BYTES) {
          const message = `codex app-server JSONL message exceeds ${MAX_APP_SERVER_MESSAGE_BYTES} bytes`;
          const id = Number(RESPONSE_HEADER.exec(header)?.[1]);
          if (!Number.isSafeInteger(id) || id < firstRequestId || id >= this.nextId) {
            this.fail(child, new Error(`${message}; connection closed`));
            return;
          }
          const pending = this.pending.get(id);
          const detail = pending ? `${pending.method}, request ${id}` : `request ${id}`;
          this.rejectRequest(id, new Error(`${message} (${detail})`));
          line = "";
          bytes = 0;
          header = "";
          if (newline < 0) {
            drainTimer = setTimeout(() => {
              this.fail(child, new Error(`${message} (${detail}); response did not end`));
            }, OVERSIZED_RESPONSE_DRAIN_TIMEOUT_MS);
            drainTimer.unref?.();
          }
          continue;
        }
        line += segment;
        if (newline >= 0) {
          const complete = line;
          line = "";
          bytes = 0;
          header = "";
          this.receive(complete);
        }
      }
    };
    const onEnd = () => {
      stdoutEnded = true;
      if (continuation === undefined) finishStdout();
    };
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      const detail = this.stderr.trim();
      exitError = new Error(
        `codex app-server exited (${signal ?? String(code ?? "unknown")})${detail ? `: ${detail}` : ""}`,
      );
      // A final reply may still be buffered when exit arrives. A bounded grace
      // period also covers a descendant retaining the inherited stdout pipe.
      const failure = exitError;
      exitTimer = setTimeout(() => {
        if (!stdoutEnded) this.fail(child, failure);
      }, EXIT_DRAIN_TIMEOUT_MS);
      exitTimer.unref?.();
    });
    child.stdout.on("readable", onReadable);
    child.stdout.once("end", onEnd);
    this.closeReader = () => {
      child.stdout.off("readable", onReadable);
      child.stdout.off("end", onEnd);
      if (continuation !== undefined) clearImmediate(continuation);
      if (exitTimer !== undefined) clearTimeout(exitTimer);
      finishDrain();
      line = "";
      chunk = "";
      bytes = 0;
      header = "";
      child.stdout.destroy();
    };

    await this.requestDirect("initialize", {
      clientInfo: { name: "attend", title: "Attend", version: "1.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    if (this.child !== child) throw new Error("codex app-server closed during initialize");
    this.write({ method: "initialized" });
    this.ready = true;
  }

  private requestDirect(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const result = this.pendingRequest(id, method);
    try {
      this.write({ method, id, params });
    } catch (error) {
      this.rejectRequest(id, error instanceof Error ? error : new Error(String(error)));
    }
    return result;
  }

  private pendingRequest(id: JsonRpcId, method: string, timeoutMs?: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { method, resolve, reject };
      if (timeoutMs && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this.pending.get(id) !== pending) return;
          this.pending.delete(id);
          reject(new Error(`codex app-server ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(id, pending);
    });
  }

  private rejectRequest(id: JsonRpcId, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(error);
  }

  private receive(line: string): void {
    let message: AppServerMessage;
    try {
      message = JSON.parse(line) as AppServerMessage;
    } catch {
      return;
    }
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new AppServerRpcError(
            message.error.message ?? "codex app-server request failed",
            message.error.code,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    this.events.emit("message", message);
  }

  private write(message: object): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) throw new Error("codex app-server is not running");
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private fail(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.ready = false;
    this.closeReader?.();
    this.closeReader = null;
    child.kill("SIGTERM");
    this.rejectPending(error);
    if (!this.stopped)
      this.events.emit("message", { method: "transport/error", params: { error } });
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
