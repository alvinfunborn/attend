import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isLoopbackHost, resolveConfig } from "../src/config.js";
import { scopeIdForRoots } from "../src/core/scope.js";
import { resolveClaudeBin } from "../src/core/vendor/detect.js";

const ENV_KEYS = [
  "ATTEND_VAULTS",
  "ATTEND_PORT",
  "ATTEND_HOST",
  "ATTEND_E2EE_PASSPHRASE",
  "ATTEND_CLAUDE_PROJECTS",
  "ATTEND_CLAUDE_BIN",
  "ATTEND_CODEX_SESSIONS",
  "ATTEND_CODEX_MODELS_CACHE",
  "ATTEND_CODEX_BIN",
  "ATTEND_CURSOR_SESSIONS",
  "ATTEND_CURSOR_PROJECTS",
  "ATTEND_CURSOR_STATE_DB",
  "ATTEND_CURSOR_BIN",
  "ATTEND_ANTIGRAVITY_BRAIN",
  "ATTEND_ANTIGRAVITY_CAPTURED_SESSIONS",
  "ATTEND_ANTIGRAVITY_BIN",
  "ATTEND_COPILOT_SESSIONS",
  "ATTEND_COPILOT_CAPTURED_SESSIONS",
  "ATTEND_COPILOT_BIN",
  "ATTEND_OPENCODE_DATA",
  "ATTEND_OPENCODE_SESSIONS",
  "ATTEND_OPENCODE_BIN",
  "ATTEND_SESSION_INDEX",
  "ATTEND_TAGS",
  "ATTEND_ENGAGEMENT",
];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const k of ENV_KEYS) delete process.env[k];
});

describe("isLoopbackHost", () => {
  it("accepts loopback names and the complete IPv4 loopback range", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("api.localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.12.34.56")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
  });

  it("rejects wildcard, LAN, and public bindings", () => {
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("192.168.1.2")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});

describe("resolveConfig precedence", () => {
  it("falls back to platform defaults (no scope, port 5050, localhost)", () => {
    const c = resolveConfig({ positionals: [] });
    expect(c.port).toBe(5050);
    expect(c.host).toBe("127.0.0.1");
    expect(c.scopeRoots).toEqual([]); // no dirs → list every session
    expect(c.scopeId).toBe("scope:v1:all");
    expect(c.open).toBe(true);
  });

  it("uses positional dirs as scope roots over env/defaults", () => {
    process.env.ATTEND_VAULTS = "/should/be/ignored";
    const c = resolveConfig({ positionals: ["foo", "bar"] });
    expect(c.scopeRoots).toEqual([path.resolve("bar"), path.resolve("foo")]);
    expect(c.scopeId).toBe(scopeIdForRoots(c.scopeRoots));
  });

  it("never treats a duplicated e2ee passphrase as a positional scope root", () => {
    const root = path.join(os.tmpdir(), "attend-safe-scope");
    const c = resolveConfig({
      positionals: ["do-not-project-this-secret", root],
      e2eePassphrase: "do-not-project-this-secret",
    });
    expect(c.scopeRoots).toEqual([path.resolve(root)]);
    expect(c.scopeRoots.join("\n")).not.toContain("do-not-project-this-secret");
  });

  it("canonicalizes duplicate, descendant, and symlinked scope roots", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "attend-scope-"));
    const child = path.join(root, "packages", "app");
    const link = `${root}-link`;
    fs.mkdirSync(child, { recursive: true });
    fs.symlinkSync(root, link, "dir");
    try {
      const combined = resolveConfig({ positionals: [child, root, root, link] });
      const parentOnly = resolveConfig({ positionals: [root] });
      expect(combined.scopeRoots).toEqual([path.resolve(root)]);
      expect(combined.scopeId).toBe(parentOnly.scopeId);
    } finally {
      fs.unlinkSync(link);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scopes from ATTEND_VAULTS when no positional dirs are given", () => {
    process.env.ATTEND_VAULTS = ["/a", "/b"].join(path.delimiter);
    const c = resolveConfig({ positionals: [] });
    expect(c.scopeRoots).toEqual([path.resolve("/a"), path.resolve("/b")]);
  });

  it("env beats config file; CLI beats env for port", () => {
    process.env.ATTEND_PORT = "6001";
    expect(resolveConfig({ positionals: [] }).port).toBe(6001);
    expect(resolveConfig({ positionals: [], port: "7002" }).port).toBe(7002);
  });

  it("reads a config file when given, but CLI/env still win", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "attend-cfg-"));
    const cfg = path.join(dir, "attend.config.json");
    fs.writeFileSync(
      cfg,
      JSON.stringify({
        port: 8123,
        host: "0.0.0.0",
      }),
      "utf-8",
    );
    try {
      const c = resolveConfig({ positionals: [], config: cfg });
      expect(c.port).toBe(8123);
      expect(c.host).toBe("0.0.0.0");
      expect(resolveConfig({ positionals: [], config: cfg, port: "9000" }).port).toBe(9000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--no-open disables auto-open", () => {
    expect(resolveConfig({ positionals: [], noOpen: true }).open).toBe(false);
  });

  it("resolves the tag store path from env", () => {
    process.env.ATTEND_TAGS = "/tmp/attend-tags.json";
    expect(resolveConfig({ positionals: [] }).tags).toBe(path.resolve("/tmp/attend-tags.json"));
  });

  it("uses the concrete system Claude CLI by default and never the SDK bundle", () => {
    expect(resolveConfig({ positionals: [] }).claudeBin).toBe(resolveClaudeBin());
  });

  it("allows overriding the Claude executable used by the Agent SDK", () => {
    process.env.ATTEND_CLAUDE_BIN = "/opt/claude/current/claude";
    expect(resolveConfig({ positionals: [] }).claudeBin).toBe("/opt/claude/current/claude");
  });

  it("allows pinning a Windows npm Codex shim", () => {
    process.env.ATTEND_CODEX_BIN = "D:\\Scoop\\persist\\npm\\codex.cmd";
    expect(resolveConfig({ positionals: [] }).codexBin).toBe("D:\\Scoop\\persist\\npm\\codex.cmd");
  });

  it("uses the active Codex home and shares an index only for matching session directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "attend-codex-home-"));
    try {
      vi.stubEnv("CODEX_HOME", undefined);
      const defaults = resolveConfig({ positionals: [] });
      vi.stubEnv("CODEX_HOME", root);
      const custom = resolveConfig({ positionals: [] });
      expect(custom.codexSessions).toBe(path.join(root, "sessions"));
      expect(custom.sessionIndex).not.toBe(defaults.sessionIndex);
      expect(resolveConfig({ positionals: ["/another-vault"] }).sessionIndex).toBe(
        custom.sessionIndex,
      );

      const sessions = path.join(root, "sessions");
      const aliasHome = path.join(root, "alias");
      fs.mkdirSync(sessions);
      fs.mkdirSync(aliasHome);
      fs.symlinkSync(sessions, path.join(aliasHome, "sessions"), "junction");
      vi.stubEnv("CODEX_HOME", aliasHome);
      expect(resolveConfig({ positionals: [] }).sessionIndex).toBe(custom.sessionIndex);

      vi.stubEnv("ATTEND_CODEX_SESSIONS", defaults.codexSessions);
      expect(resolveConfig({ positionals: [] })).toMatchObject({
        codexSessions: defaults.codexSessions,
        sessionIndex: defaults.sessionIndex,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows overriding Cursor CLI, native projects, and captured sessions", () => {
    process.env.ATTEND_CURSOR_BIN = "/opt/cursor/cursor-agent";
    process.env.ATTEND_CURSOR_PROJECTS = "/tmp/cursor-projects";
    process.env.ATTEND_CURSOR_SESSIONS = "/tmp/attend-cursor-sessions";
    const config = resolveConfig({ positionals: [] });
    expect(config.cursorBin).toBe("/opt/cursor/cursor-agent");
    expect(config.cursorProjects).toBe(path.resolve("/tmp/cursor-projects"));
    expect(config.cursorSessions).toBe(path.resolve("/tmp/attend-cursor-sessions"));
  });

  it("allows overriding Antigravity and Copilot CLI transcript locations", () => {
    process.env.ATTEND_ANTIGRAVITY_BIN = "/opt/bin/agy";
    process.env.ATTEND_ANTIGRAVITY_BRAIN = "/tmp/antigravity-brain";
    process.env.ATTEND_ANTIGRAVITY_CAPTURED_SESSIONS = "/tmp/antigravity-captured";
    process.env.ATTEND_COPILOT_BIN = "/opt/bin/copilot";
    process.env.ATTEND_COPILOT_SESSIONS = "/tmp/copilot-native";
    process.env.ATTEND_COPILOT_CAPTURED_SESSIONS = "/tmp/copilot-captured";
    const config = resolveConfig({ positionals: [] });
    expect(config.antigravityBin).toBe("/opt/bin/agy");
    expect(config.antigravityBrain).toBe(path.resolve("/tmp/antigravity-brain"));
    expect(config.antigravityCapturedSessions).toBe(path.resolve("/tmp/antigravity-captured"));
    expect(config.copilotBin).toBe("/opt/bin/copilot");
    expect(config.copilotSessions).toBe(path.resolve("/tmp/copilot-native"));
    expect(config.copilotCapturedSessions).toBe(path.resolve("/tmp/copilot-captured"));
  });

  it("allows overriding OpenCode CLI, native data, and mirror locations", () => {
    process.env.ATTEND_OPENCODE_BIN = "/opt/bin/opencode";
    process.env.ATTEND_OPENCODE_DATA = "/tmp/opencode-data";
    process.env.ATTEND_OPENCODE_SESSIONS = "/tmp/opencode-mirror";
    const config = resolveConfig({ positionals: [] });
    expect(config.opencodeBin).toBe("/opt/bin/opencode");
    expect(config.opencodeData).toBe(path.resolve("/tmp/opencode-data"));
    expect(config.opencodeSessions).toBe(path.resolve("/tmp/opencode-mirror"));
  });

  it("keeps tags global when the session list is directory-scoped", () => {
    const root = path.join(os.tmpdir(), "attend-vault-tags");
    const c = resolveConfig({ positionals: [root] });
    expect(c.tags).toBe(path.join(os.homedir(), ".attend", "tags.json"));
  });

  it("uses one global data home independently of the directory filters", () => {
    vi.stubEnv("CODEX_HOME", undefined);
    const root = path.join(os.tmpdir(), "attend-vault-state");
    const c = resolveConfig({ positionals: [root] });
    expect(c.overrides).toBe(path.join(os.homedir(), ".attend", "overrides.json"));
    expect(c.engagement).toBe(path.join(os.homedir(), ".attend", "engagement.json"));
    expect(c.uiState).toBe(path.join(os.homedir(), ".attend", "ui-state.json"));
    expect(c.chatQueue).toBe(path.join(os.homedir(), ".attend", "chat-queues.json"));
    expect(c.workEvents).toBe(path.join(os.homedir(), ".attend", "attend.sqlite3"));
    expect(c.sessionIndex).toBe(path.join(os.homedir(), ".attend", "index-v3.sqlite3"));
    expect(c.daemonRegistry).toBe(path.join(os.homedir(), ".attend", "daemons.json"));
    expect(c.analysisCache).toBe(path.join(os.homedir(), ".attend", "analysis.json"));
  });

  it("keeps the legacy global tag path when no vault root is set", () => {
    const c = resolveConfig({ positionals: [] });
    expect(c.tags).toBe(path.join(os.homedir(), ".attend", "tags.json"));
  });

  it("resolves the engagement store path from env", () => {
    process.env.ATTEND_ENGAGEMENT = "/tmp/attend-engagement.json";
    expect(resolveConfig({ positionals: [] }).engagement).toBe(
      path.resolve("/tmp/attend-engagement.json"),
    );
  });
});
