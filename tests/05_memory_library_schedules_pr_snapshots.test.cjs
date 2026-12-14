"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createTestEnv } = require("./helpers.cjs");

test("Memory curation, Library ingestion & search, Schedules, PRs, and Privacy-Safe Snapshots (AT-07)", async (t) => {
  const env = createTestEnv("agy-t05-");
  env.applyProcessEnv();
  const db = require("../server/db.cjs");

  t.after(async () => {
    await env.cleanup();
  });

  const ws = env.makeWorkspace("data-ws");
  db.createProject({ name: "Data Proj", workspacePath: ws, coordinatorConversationId: "coord-data" });

  await t.test("Memory curation writes topics, rebuilds MEMORY.md, and enforces index bounds", () => {
    const res = db.upsertMemoryTopic(ws, {
      topicSlug: "sqlite-wal",
      title: "SQLite WAL Mode",
      markdownBody: "Always use WAL mode for concurrent reads and writes.",
      indexSummaryLine: "Use WAL mode for concurrency"
    });
    assert.ok(res.lines > 0 && res.chars > 0 && res.topicCount === 1);
    const { indexPath, topicsDir } = db.getMemoryPaths(ws);
    assert.equal(fs.existsSync(path.join(topicsDir, "sqlite-wal.md")), true);
    const indexText = fs.readFileSync(indexPath, "utf8");
    assert.ok(indexText.includes("sqlite-wal"));
    assert.ok(indexText.includes("Use WAL mode for concurrency"));

    assert.throws(
      () => db.saveRawMemoryIndex(ws, "a\n".repeat(250)),
      /line index limit/i
    );
  });

  await t.test("Library ingestion (pinning vs RAG indexing, size/path guards) and FTS5 hybrid search", () => {
    // Reject sensitive path
    assert.throws(
      () => db.ingestLibraryItem(ws, { sourcePath: "/etc/passwd", category: "input" }),
      /Forbidden/i
    );

    // Ingest small input -> pinned inline
    const small = db.ingestLibraryItem(ws, {
      category: "input",
      sourceType: "upload",
      filename: "spec.md",
      content: "# Architecture Spec\nReciprocal Rank Fusion combines dense vectors and BM25 lexical matches.\n",
      syncEmbeddings: false
    });
    assert.equal(small.item.category, "input");
    assert.equal(small.libraryState.mode, "pinned");

    // Lower auto-pin threshold to force Contextual Hybrid RAG chunking & FTS5 indexing
    db.updateProjectSettings(ws, { autoPinLibraryTokenThreshold: 500 });
    const bigContent = Array.from({ length: 120 }, (_, i) =>
      `Line ${i + 1}: Quantum telemetry pipeline checkpoint token_${i} handles distributed reconciliation.`
    ).join("\n");
    const large = db.ingestLibraryItem(ws, {
      category: "output",
      sourceType: "coordinator_artifact",
      filename: "report.md",
      content: bigContent,
      syncEmbeddings: false
    });
    assert.equal(large.item.source_type, "coordinator_artifact");
    assert.equal(large.libraryState.mode, "rag");

    const searchRes = db.searchProjectLibrary(ws, { query: "Quantum telemetry reconciliation", topK: 5 });
    assert.ok(Array.isArray(searchRes.results) && searchRes.results.length > 0);
    assert.ok(JSON.stringify(searchRes.results[0]).includes("Quantum telemetry"));
  });

  await t.test("Schedules & routines validation and due execution", async () => {
    assert.throws(
      () => db.upsertSchedule(ws, { name: "Bad Cron", cronExpr: "not a cron", prompt: "x" }),
      /cron/i
    );

    const routine = db.upsertSchedule(ws, {
      name: "Hourly Audit",
      cronExpr: "0 * * * *",
      prompt: "Audit state",
      targetRole: "explorer",
      enabled: true
    });
    assert.equal(routine.name, "Hourly Audit");

    const sql = db.openProjectDb(ws);
    sql.prepare("UPDATE scheduled_routines SET next_run_at = ? WHERE routine_id = ?").run(
      "2000-01-01T00:00:00.000Z",
      routine.routine_id
    );
    const dispatched = [];
    const runRes = await db.processDueSchedules(ws, {
      now: new Date(),
      onDispatch: async (ctx) => {
        dispatched.push(ctx);
        return { ok: true };
      }
    });
    assert.equal(runRes.dispatched.length, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].routine.routine_id, routine.routine_id);
  });

  await t.test("Repository binding, manageWorktree (create -> status -> cleanup), and syncPullRequests with stub gh", () => {
    const repoDir = env.makeWorkspace("temp-git-repo");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: repoDir });

    const bound = db.bindRepository(ws, { localPath: repoDir, name: "demo-repo", defaultBranch: "main" });
    assert.equal(bound.name, "demo-repo");

    const ownerThread = db.registerThread(ws, { role: "implementer", title: "PR Owner" });

    // manageWorktree: create -> status -> cleanup
    const wtCreate = db.manageWorktree(ws, {
      action: "create",
      threadId: ownerThread.thread_id,
      repoId: bound.repo_id,
      baseBranch: "main",
      runSetup: false
    });
    assert.equal(wtCreate.created, true);
    assert.equal(fs.existsSync(wtCreate.worktreePath), true);

    const wtStatus = db.manageWorktree(ws, {
      action: "status",
      threadId: ownerThread.thread_id,
      repoId: bound.repo_id
    });
    assert.equal(wtStatus.exists, true);
    assert.equal(wtStatus.worktreePath, wtCreate.worktreePath);

    const wtClean = db.manageWorktree(ws, {
      action: "cleanup",
      threadId: ownerThread.thread_id,
      repoId: bound.repo_id
    });
    assert.equal(wtClean.cleanedUp, true);
    assert.equal(fs.existsSync(wtCreate.worktreePath), false);

    // syncPullRequests using stub gh executable in env.binDir on PATH
    const ghStateFile = path.join(env.tmpRoot, "gh-state.json");
    const ghBin = path.join(env.binDir, "gh");
    fs.writeFileSync(
      ghBin,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        `const st = JSON.parse(fs.readFileSync(${JSON.stringify(ghStateFile)}, 'utf8'));`,
        "const args = process.argv.slice(2);",
        "if (args[0] === 'pr' && args[1] === 'list') { console.log(JSON.stringify(st.list)); process.exit(0); }",
        "if (args[0] === 'pr' && args[1] === 'view') { console.log(JSON.stringify(st.view)); process.exit(0); }",
        "process.exit(1);"
      ].join("\n") + "\n",
      { mode: 0o755 }
    );

    const headBranch = wtCreate.branchName;
    fs.writeFileSync(
      ghStateFile,
      JSON.stringify({
        list: [
          {
            number: 42,
            title: "Fix bug",
            headRefName: headBranch,
            baseRefName: "main",
            url: "https://github.com/org/demo/pull/42"
          }
        ],
        view: {
          state: "OPEN",
          reviewDecision: "CHANGES_REQUESTED",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ name: "ci-test", conclusion: "FAILURE" }],
          reviews: [{ state: "CHANGES_REQUESTED", body: "Please fix lint", author: { login: "rev" } }],
          comments: [],
          additions: 10,
          deletions: 2,
          changedFiles: 1
        }
      })
    );

    const prevPath = process.env.PATH;
    process.env.PATH = `${env.binDir}:${prevPath}`;
    try {
      const spawns = [];
      const synced1 = db.syncPullRequests(ws, {
        repoId: bound.repo_id,
        triggerAutoFix: true,
        onSpawnAutoFix: (payload) => {
          spawns.push(payload);
          return { started: true };
        }
      });
      assert.equal(synced1.length, 1);
      assert.equal(synced1[0].pr_number, 42);
      assert.equal(synced1[0].ci_status, "failing");
      assert.equal(synced1[0].autofix_attempts, 1);
      assert.equal(spawns.length, 1);

      // Apply mergeOrderRanks
      const syncedRank = db.syncPullRequests(ws, {
        repoId: bound.repo_id,
        triggerAutoFix: false,
        mergeOrderRanks: [{ prId: synced1[0].pr_id, rank: 1 }]
      });
      assert.equal(syncedRank[0].merge_order_rank, 1);

      // 3-strike auto-fix disable: simulate attempts=3 and a new failing event
      const sql = db.openProjectDb(ws);
      sql.prepare("UPDATE pull_requests SET autofix_attempts = 3, last_seen_event_hash = 'oldhash' WHERE pr_id = ?").run(
        synced1[0].pr_id
      );
      const syncedStrike = db.syncPullRequests(ws, {
        repoId: bound.repo_id,
        triggerAutoFix: true,
        onSpawnAutoFix: (payload) => {
          spawns.push(payload);
          return { started: true };
        }
      });
      assert.equal(spawns.length, 1, "3-strike PR must not trigger additional auto-fix");
      assert.equal(syncedStrike[0].autofix_enabled, 0);

      // Merged PR transitions cleanly to MERGED
      const curSt = JSON.parse(fs.readFileSync(ghStateFile, "utf8"));
      curSt.view.state = "MERGED";
      curSt.view.statusCheckRollup = [{ name: "ci-test", conclusion: "SUCCESS" }];
      curSt.view.reviewDecision = "APPROVED";
      fs.writeFileSync(ghStateFile, JSON.stringify(curSt));

      const syncedMerged = db.syncPullRequests(ws, { repoId: bound.repo_id, triggerAutoFix: false });
      assert.equal(syncedMerged[0].state, "MERGED");

      // GAP-13: Non-timeout relay failure must record eventHash & attempts and not loop every 60s
      const prOwner2 = db.registerThread(ws, { role: "implementer", title: "PR Owner 2" });
      const pr2Branch = `project/${prOwner2.thread_id}`;
      const sql2 = db.openProjectDb(ws);
      sql2.prepare("UPDATE threads SET branch_name = ? WHERE thread_id = ?").run(pr2Branch, prOwner2.thread_id);
      fs.writeFileSync(
        ghStateFile,
        JSON.stringify({
          list: [
            {
              number: 43,
              title: "Relay failure PR",
              headRefName: pr2Branch,
              baseRefName: "main",
              url: "https://github.com/org/demo/pull/43"
            }
          ],
          view: {
            state: "OPEN",
            reviewDecision: "CHANGES_REQUESTED",
            mergeStateStatus: "CLEAN",
            statusCheckRollup: [{ name: "lint", conclusion: "FAILURE" }],
            reviews: [],
            comments: [],
            additions: 5,
            deletions: 1,
            changedFiles: 1
          }
        })
      );

      let relayCalls = 0;
      const failRelay = () => {
        relayCalls++;
        return {
          dispatchedVia: "swarm",
          ok: false,
          started: false,
          spawnFailed: false,
          timedOut: false,
          reason: "relay_failed",
          error: "agentapi send-message failed"
        };
      };

      // Poll 1: fails -> records eventHash + attempt=1 + waiting_on_you
      db.syncPullRequests(ws, { repoId: bound.repo_id, triggerAutoFix: true, onSpawnAutoFix: failRelay });
      assert.equal(relayCalls, 1);
      const pr43After1 = sql2.prepare("SELECT * FROM pull_requests WHERE pr_number = 43").get();
      assert.equal(pr43After1.autofix_attempts, 1);
      assert.ok(pr43After1.last_seen_event_hash);
      const owner2After1 = sql2.prepare("SELECT ui_bucket, blocking_is_error FROM threads WHERE thread_id = ?").get(prOwner2.thread_id);
      assert.equal(owner2After1.ui_bucket, "waiting_on_you");
      assert.equal(owner2After1.blocking_is_error, 1);

      // Poll 2 (same unchanged event): must NOT re-fire relay
      db.syncPullRequests(ws, { repoId: bound.repo_id, triggerAutoFix: true, onSpawnAutoFix: failRelay });
      assert.equal(relayCalls, 1);

      // Poll 3 & 4 (new distinct failure events): attempts reach 3 and auto-fix disables
      const stNew1 = JSON.parse(fs.readFileSync(ghStateFile, "utf8"));
      stNew1.view.statusCheckRollup.push({ name: "unit", conclusion: "FAILURE" });
      fs.writeFileSync(ghStateFile, JSON.stringify(stNew1));
      db.syncPullRequests(ws, { repoId: bound.repo_id, triggerAutoFix: true, onSpawnAutoFix: failRelay });
      assert.equal(relayCalls, 2);

      stNew1.view.statusCheckRollup.push({ name: "e2e", conclusion: "FAILURE" });
      fs.writeFileSync(ghStateFile, JSON.stringify(stNew1));
      db.syncPullRequests(ws, { repoId: bound.repo_id, triggerAutoFix: true, onSpawnAutoFix: failRelay });
      assert.equal(relayCalls, 3);
      const pr43After3 = sql2.prepare("SELECT autofix_attempts, autofix_enabled FROM pull_requests WHERE pr_number = 43").get();
      assert.equal(pr43After3.autofix_attempts, 3);
      assert.equal(pr43After3.autofix_enabled, 0);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  await t.test("AT-07: Privacy-safe chat snapshots strip thinking, MCP payloads, uploads, and post-cutoff turns", () => {
    const transcriptDir = path.join(env.appData, "brain", "coord-data", ".system_generated", "logs");
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, "transcript.jsonl");
    const entries = [
      {
        step_index: 1,
        type: "USER_INPUT",
        content: "Summarize the project architecture.",
        media: [{ mime_type: "application/pdf", uri: "/secret/upload.pdf" }]
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        thinking: "INTERNAL SECRET THOUGHT THAT MUST BE STRIPPED",
        content: "The architecture uses SQLite WAL and local ONNX embeddings.",
        tool_calls: [{ name: "mcp_agy_projects_get_project_overview", args: { secret: "xyz" } }]
      },
      {
        step_index: 3,
        type: "USER_INPUT",
        content: "PRIVATE POST-CUTOFF MESSAGE THAT MUST NOT APPEAR"
      }
    ];
    fs.writeFileSync(transcriptFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const snap = db.createChatSnapshot(ws, {
      conversationId: "coord-data",
      transcriptPath: transcriptFile,
      title: "Arch Snapshot",
      maxStepIndex: 2
    });
    assert.ok(snap.snapshotId);
    const preview = db.readChatSnapshotPreview(ws, snap.snapshotId);
    const previewText = JSON.stringify(preview);
    assert.ok(previewText.includes("Summarize the project architecture."));
    assert.ok(previewText.includes("SQLite WAL"));
    assert.equal(previewText.includes("INTERNAL SECRET THOUGHT"), false);
    assert.equal(previewText.includes("PRIVATE POST-CUTOFF MESSAGE"), false);
    assert.equal(previewText.includes("/secret/upload.pdf"), false);

    // Refresh cutoff in place and then revoke
    const refreshed = db.createChatSnapshot(ws, {
      snapshotId: snap.snapshotId,
      conversationId: "coord-data",
      transcriptPath: transcriptFile,
      maxStepIndex: 3
    });
    assert.equal(refreshed.snapshotId, snap.snapshotId);
    const preview2Text = JSON.stringify(db.readChatSnapshotPreview(ws, snap.snapshotId));
    assert.ok(preview2Text.includes("PRIVATE POST-CUTOFF MESSAGE"));

    const revoked = db.revokeChatSnapshot(ws, snap.snapshotId);
    assert.equal(revoked.revoked, true);
  });

  await t.test("GAP-07 & GAP-08: envVars/ANTIGRAVITY_APP_DATA_DIR propagation and READONLY_MCP_TOOLS", () => {
    db.updateProjectSettings(ws, {
      environment: {
        envVars: {
          GEMINI_API_KEY: "test-proj-gemini-key",
          CUSTOM_RAG_FLAG: "enabled",
          LD_PRELOAD: "/evil.so",
          NODE_OPTIONS: "--require /evil.js"
        }
      }
    });

    // Node db.buildProjectChildEnv
    const childEnv = db.buildProjectChildEnv(ws);
    assert.equal(childEnv.GEMINI_API_KEY, "test-proj-gemini-key");
    assert.equal(childEnv.CUSTOM_RAG_FLAG, "enabled");
    assert.equal(childEnv.ANTIGRAVITY_APP_DATA_DIR, path.resolve(env.appData));
    assert.equal(childEnv.AGY_PROJECTS_DATA_DIR, path.resolve(env.sharedData));
    assert.notEqual(childEnv.LD_PRELOAD, "/evil.so");
    assert.notEqual(childEnv.NODE_OPTIONS, "--require /evil.js");

    // Python rag_worker.py: verify READONLY_MCP_TOOLS, build_mcp_server_env, live mcp_server ping, and build_local_agent_config
    const pyCheck = `
import importlib.util, json, os, subprocess, sys, types
from pathlib import Path

spec = importlib.util.spec_from_file_location("rag_worker", ${JSON.stringify(path.join(env.REPO_ROOT, "server", "rag_worker.py"))})
rw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rw)

assert "upsert_memory" in rw.READONLY_MCP_TOOLS, rw.READONLY_MCP_TOOLS
assert "get_dispatch_context" in rw.READONLY_MCP_TOOLS, rw.READONLY_MCP_TOOLS

mcp_env = rw.build_mcp_server_env(Path(${JSON.stringify(ws)}))
assert mcp_env["GEMINI_API_KEY"] == "test-proj-gemini-key", mcp_env
assert mcp_env["CUSTOM_RAG_FLAG"] == "enabled", mcp_env
assert mcp_env["ANTIGRAVITY_APP_DATA_DIR"] == str(Path(${JSON.stringify(env.appData)}).resolve()), mcp_env
assert mcp_env["AGY_PROJECTS_DATA_DIR"] == str(Path(${JSON.stringify(env.sharedData)}).resolve()), mcp_env
assert "PATH" in mcp_env and mcp_env["PATH"], mcp_env
if os.environ.get("HOME"):
    assert mcp_env.get("HOME") == os.environ["HOME"], mcp_env
assert "LD_PRELOAD" not in mcp_env and "NODE_OPTIONS" not in mcp_env, mcp_env

# Verify live subprocess spawn of node mcp_server.cjs with env=mcp_env succeeds
mcp_server_path = str(Path(${JSON.stringify(path.join(env.REPO_ROOT, "server", "mcp_server.cjs"))}).resolve())
ping_res = subprocess.run(
    ["node", mcp_server_path],
    input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}) + "\\n",
    text=True,
    capture_output=True,
    env=mcp_env,
    timeout=10,
)
assert ping_res.returncode == 0, ping_res.stderr
ping_out = json.loads(ping_res.stdout.strip())
assert ping_out["id"] == 1 and ping_out["result"] == {}, ping_out

# Mock google.antigravity to inspect build_local_agent_config in both readonly and write modes
ga = types.ModuleType("google.antigravity")
ga_hooks = types.ModuleType("google.antigravity.hooks")
ga_types = types.ModuleType("google.antigravity.types")

class EnumVal:
    def __init__(self, v): self.value = v

class BuiltinTools:
    LIST_DIR = EnumVal("list_dir")
    SEARCH_DIR = EnumVal("search_dir")
    FIND_FILE = EnumVal("find_file")
    VIEW_FILE = EnumVal("view_file")
    FINISH = EnumVal("finish")
    SEARCH_WEB = EnumVal("search_web")
    READ_URL_CONTENT = EnumVal("read_url_content")
    RUN_COMMAND = EnumVal("run_command")

class CapabilitiesConfig:
    def __init__(self, **kw): self.kw = kw

class LocalAgentConfig:
    def __init__(self, **kw): self.kw = kw

class McpStdioServer:
    def __init__(self, **kw): self.kw = kw

class PolicyNS:
    def workspace_only(self, ws): return [("workspace_only", ws)]
    def deny(self, target, tools=None, **kw): return [("deny", target, tools, kw)] if tools is not None else ("deny", target, kw)
    def allow_all(self): return ("allow_all",)
    def deny_all(self): return ("deny_all",)
    def allow(self, *a): return [("allow", a)] if len(a) == 2 else ("allow", a[0])

ga.BuiltinTools = BuiltinTools
ga.CapabilitiesConfig = CapabilitiesConfig
ga.LocalAgentConfig = LocalAgentConfig
ga_hooks.policy = PolicyNS()
ga_types.McpStdioServer = McpStdioServer
sys.modules["google"] = types.ModuleType("google")
sys.modules["google.antigravity"] = ga
sys.modules["google.antigravity.hooks"] = ga_hooks
sys.modules["google.antigravity.types"] = ga_types

ro_cfg = rw.build_local_agent_config("readonly", Path(${JSON.stringify(ws)}), "sys", "", workspace=Path(${JSON.stringify(ws)}))
ro_srv = ro_cfg.kw["mcp_servers"][0].kw
assert ro_srv["env"]["GEMINI_API_KEY"] == "test-proj-gemini-key"
assert ro_srv["env"]["ANTIGRAVITY_APP_DATA_DIR"] == str(Path(${JSON.stringify(env.appData)}).resolve())
assert "upsert_memory" in ro_srv["enabled_tools"]
assert "get_dispatch_context" in ro_srv["enabled_tools"]

wr_cfg = rw.build_local_agent_config("write", Path(${JSON.stringify(ws)}), "sys", "", workspace=Path(${JSON.stringify(ws)}))
wr_srv = wr_cfg.kw["mcp_servers"][0].kw
assert wr_srv["env"]["GEMINI_API_KEY"] == "test-proj-gemini-key"
assert wr_srv["env"]["ANTIGRAVITY_APP_DATA_DIR"] == str(Path(${JSON.stringify(env.appData)}).resolve())
assert any(isinstance(p, tuple) and p[0] == "workspace_only" for p in wr_cfg.kw["policies"])

# GAP-06: verify sandboxMode & networkPolicy enforcement in headless build_local_agent_config
assert rw.is_headless_network_command_call({"CommandLine": "curl https://example.com"}) is True
assert rw.is_headless_network_command_call({"CommandLine": "echo hi && git push origin main"}) is True
assert rw.is_headless_network_command_call({"CommandLine": "ls -la"}) is False
assert rw.is_headless_network_command_call({"CommandLine": "rg http src/"}) is False
assert rw.is_headless_network_command_call({"CommandLine": "echo curl"}) is False
assert rw.is_headless_network_command_call({"CommandLine": 'git commit -m "fix ssh"'}) is False

cfg_file = Path(${JSON.stringify(ws)}) / ".agy-project" / "config.json"
raw_cfg = json.loads(cfg_file.read_text(encoding="utf-8"))

# sandboxMode=enabled + networkPolicy=deny -> workspace_only in both write & readonly, network tools denied
raw_cfg["environment"]["sandboxMode"] = "enabled"
raw_cfg["environment"]["networkPolicy"] = "deny"
cfg_file.write_text(json.dumps(raw_cfg), encoding="utf-8")
wr_deny = rw.build_local_agent_config("write", Path(${JSON.stringify(ws)}), "sys", "", workspace=Path(${JSON.stringify(ws)}))
assert any(isinstance(p, tuple) and p[0] == "workspace_only" for p in wr_deny.kw["policies"])
assert any(isinstance(p, tuple) and p[0] == "deny" and p[1] == "search_web" for p in wr_deny.kw["policies"])
assert any(isinstance(p, tuple) and p[0] == "deny" and p[1] == "read_url_content" for p in wr_deny.kw["policies"])
assert any(isinstance(p, tuple) and p[0] == "deny" and p[1] == "run_command" and callable(p[2].get("when")) for p in wr_deny.kw["policies"])
ro_sb = rw.build_local_agent_config("readonly", Path(${JSON.stringify(ws)}), "sys", "", workspace=Path(${JSON.stringify(ws)}))
assert any(isinstance(p, tuple) and p[0] == "workspace_only" for p in ro_sb.kw["policies"])

# sandboxMode=disabled + networkPolicy=ask -> workspace_only omitted, non-interactive network denied with ask reason
raw_cfg["environment"]["sandboxMode"] = "disabled"
raw_cfg["environment"]["networkPolicy"] = "ask"
cfg_file.write_text(json.dumps(raw_cfg), encoding="utf-8")
wr_ask = rw.build_local_agent_config("write", Path(${JSON.stringify(ws)}), "sys", "", workspace=Path(${JSON.stringify(ws)}))
assert not any(isinstance(p, tuple) and p[0] == "workspace_only" for p in wr_ask.kw["policies"])
assert any(isinstance(p, tuple) and p[0] == "deny" and p[1] == "search_web" and "ask" in p[2].get("reason", "") for p in wr_ask.kw["policies"])

print(json.dumps({"ok": True}))
`;
    const pyOut = execFileSync("python3", ["-c", pyCheck], {
      env: env.childEnv(),
      encoding: "utf8"
    });
    assert.equal(JSON.parse(pyOut.trim()).ok, true);
  });

  await t.test("GAP-14: pre-thread manageWorktree('create') persists metadata and auto-links on registerThread", () => {
    const preRepoPath = env.makeGitRepo("pre-wt-repo");
    const bound = db.bindRepository(ws, { localPath: preRepoPath, name: "pre-wt-repo" });
    const preThreadId = "t-pre-wt-link";

    // Create worktree BEFORE registerThread
    const created = db.manageWorktree(ws, { action: "create", threadId: preThreadId, repoId: bound.repo_id });
    assert.equal(created.created, true);
    assert.equal(fs.existsSync(created.worktreePath), true);

    const statusBefore = db.manageWorktree(ws, { action: "status", threadId: preThreadId, repoId: bound.repo_id });
    assert.equal(statusBefore.exists, true);
    assert.equal(statusBefore.worktrees[bound.repo_id].worktreePath, created.worktreePath);

    // Register thread afterwards: must auto-link worktree_path, repo_id, branch_name, and worktrees_json
    const registered = db.registerThread(ws, {
      threadId: preThreadId,
      title: "Pre-linked worktree task",
      role: "implementer",
      workspaceMode: "worktree"
    });
    assert.equal(registered.worktree_path, created.worktreePath);
    assert.equal(registered.repo_id, bound.repo_id);
    assert.equal(registered.branch_name, `project/${preThreadId}`);
    const parsedMap = JSON.parse(registered.worktrees_json || "{}");
    assert.equal(parsedMap[bound.repo_id].worktreePath, created.worktreePath);

    // Cleanup removes worktree, metadata file, and DB link
    const cleaned = db.manageWorktree(ws, { action: "cleanup", threadId: preThreadId });
    assert.equal(cleaned.cleanedUp, true);
    assert.equal(fs.existsSync(created.worktreePath), false);
    const metaFile = path.join(ws, ".agy-project", "worktrees", preThreadId, ".worktrees.json");
    assert.equal(fs.existsSync(metaFile), false);
  });

  await t.test("GAP-16: PDF extraction retry in readLibraryItemText and library filename collision/traversal guards", () => {
    const wsLib = env.makeWorkspace("ws-gap16");
    db.createProject({ name: "Lib GAP16", workspacePath: wsLib });
    db.updateProjectSettings(wsLib, { environment: { envVars: { GAP16_MARKER: "retry-env-ok" } } });

    // 1. Subpath preservation (a/README.md vs b/README.md) with both distinct and identical content
    const docA = db.ingestLibraryItem(wsLib, {
      category: "input",
      relativePath: "a/README.md",
      content: "# Folder A\nAlpha docs\n",
      syncEmbeddings: false
    });
    const docB = db.ingestLibraryItem(wsLib, {
      category: "input",
      relativePath: "b/README.md",
      content: "# Folder A\nAlpha docs\n", // identical content -> must NOT collide on item_id PK!
      syncEmbeddings: false
    });
    assert.equal(docA.item.rel_path, "library/inputs/a/README.md");
    assert.equal(docB.item.rel_path, "library/inputs/b/README.md");
    assert.notEqual(docA.item.item_id, docB.item.item_id);
    assert.equal(fs.existsSync(path.join(wsLib, ".agy-project", docA.item.rel_path)), true);
    assert.equal(fs.existsSync(path.join(wsLib, ".agy-project", docB.item.rel_path)), true);

    // 2. Flat filename collision (report.md uploaded twice with different content -> disambiguates, preserves both)
    const r1 = db.ingestLibraryItem(wsLib, {
      category: "input",
      filename: "report.md",
      content: "Report version 1",
      syncEmbeddings: false
    });
    const r2 = db.ingestLibraryItem(wsLib, {
      category: "input",
      filename: "report.md",
      content: "Report version 2 (different)",
      syncEmbeddings: false
    });
    assert.equal(r1.item.rel_path, "library/inputs/report.md");
    assert.notEqual(r2.item.rel_path, r1.item.rel_path);
    assert.match(r2.item.rel_path, /^library\/inputs\/report-[0-9a-f]{8}\.md$/);
    assert.equal(fs.readFileSync(path.join(wsLib, ".agy-project", r1.item.rel_path), "utf8"), "Report version 1");
    assert.equal(fs.readFileSync(path.join(wsLib, ".agy-project", r2.item.rel_path), "utf8"), "Report version 2 (different)");

    // Re-uploading identical content to same filename is idempotent
    const r1Again = db.ingestLibraryItem(wsLib, {
      category: "input",
      filename: "report.md",
      content: "Report version 1",
      syncEmbeddings: false
    });
    assert.equal(r1Again.item.item_id, r1.item.item_id);
    assert.equal(r1Again.item.rel_path, r1.item.rel_path);

    // 2b. Parent file-vs-directory collisions: file 'docs' followed by 'docs/guide.md', and 'foo/bar.md' followed by file 'foo'
    const docsFile = db.ingestLibraryItem(wsLib, {
      category: "input",
      filename: "docs",
      content: "Flat docs file",
      syncEmbeddings: false
    });
    const docsNested = db.ingestLibraryItem(wsLib, {
      category: "input",
      relativePath: "docs/guide.md",
      content: "Nested guide inside docs",
      syncEmbeddings: false
    });
    assert.equal(docsFile.item.rel_path, "library/inputs/docs");
    assert.match(docsNested.item.rel_path, /^library\/inputs\/docs-[0-9a-f]{8}\/guide\.md$/);
    assert.equal(fs.readFileSync(path.join(wsLib, ".agy-project", docsFile.item.rel_path), "utf8"), "Flat docs file");
    assert.equal(fs.readFileSync(path.join(wsLib, ".agy-project", docsNested.item.rel_path), "utf8"), "Nested guide inside docs");

    const fooNested = db.ingestLibraryItem(wsLib, {
      category: "input",
      relativePath: "foo/bar.md",
      content: "Nested bar",
      syncEmbeddings: false
    });
    const fooFile = db.ingestLibraryItem(wsLib, {
      category: "input",
      filename: "foo",
      content: "Flat foo file",
      syncEmbeddings: false
    });
    assert.equal(fooNested.item.rel_path, "library/inputs/foo/bar.md");
    assert.match(fooFile.item.rel_path, /^library\/inputs\/foo-[0-9a-f]{8}$/);
    assert.equal(fs.readFileSync(path.join(wsLib, ".agy-project", fooNested.item.rel_path), "utf8"), "Nested bar");
    assert.equal(fs.readFileSync(path.join(wsLib, ".agy-project", fooFile.item.rel_path), "utf8"), "Flat foo file");

    // 3. Path traversal & absolute filename rejection
    for (const badName of ["../escape.md", "sub/../../escape.md", "/etc/passwd", "bad\0name.md"]) {
      assert.throws(
        () => db.ingestLibraryItem(wsLib, { category: "input", filename: badName, content: "x", syncEmbeddings: false }),
        /Invalid library/i
      );
    }
    assert.equal(db.readLibraryItemText(wsLib, { item_id: "x", rel_path: "../../etc/passwd", mime_type: "text/plain" }), "");

    // 4. PDF extraction retry in readLibraryItemText when extracted/<itemId>.txt is missing
    const venvBin = path.join(env.sharedData, "venv", "bin");
    fs.mkdirSync(venvBin, { recursive: true });
    const fakePy = path.join(venvBin, "python");
    const modeFile = path.join(env.tmpRoot, "pdf-stub-mode.txt");
    fs.writeFileSync(modeFile, "fail", "utf8");
    fs.writeFileSync(
      fakePy,
      `#!/usr/bin/env node
const fs = require("fs");
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (process.argv.includes("extract-doc")) {
  if (mode === "ok") {
    console.log(JSON.stringify({
      ok: true,
      pageCount: 2,
      pdfMode: "visual_and_text",
      text: "## Page 1\\nRetried PDF text (env=" + (process.env.GAP16_MARKER || "") + ")"
    }));
    process.exit(0);
  }
  process.exit(1);
}
console.log(JSON.stringify({ ok: true }));
`,
      { mode: 0o755 }
    );

    try {
      const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF\n", "utf8");
      const pdfIngest = db.ingestLibraryItem(wsLib, {
        category: "input",
        filename: "spec.pdf",
        content: pdfBytes,
        syncEmbeddings: false
      });
      const extractedFile = db.getExtractedTextPath(wsLib, pdfIngest.item.item_id);
      assert.equal(fs.existsSync(extractedFile), false, "initial failed extract should not write extracted txt");

      // While extractor still fails, readLibraryItemText gracefully returns PDF placeholder
      const fallbackText = db.readLibraryItemText(wsLib, pdfIngest.item);
      assert.match(fallbackText, /\[PDF Asset:/);

      // Once extractor succeeds, readLibraryItemText retries, returns extracted text, and persists extracted/<itemId>.txt
      fs.writeFileSync(modeFile, "ok", "utf8");
      const retriedText = db.readLibraryItemText(wsLib, pdfIngest.item);
      assert.ok(retriedText.includes("Retried PDF text (env=retry-env-ok)"));
      assert.equal(fs.existsSync(extractedFile), true);
      assert.equal(fs.readFileSync(extractedFile, "utf8"), retriedText);
    } finally {
      fs.rmSync(path.join(env.sharedData, "venv"), { recursive: true, force: true });
    }
  });

  await t.test("GAP-20: bindRepository detects and returns repo rule file paths alongside claude_md_etag", () => {
    const ruleRepo = env.makeGitRepo("repo-with-rules");
    fs.writeFileSync(path.join(ruleRepo, "CLAUDE.md"), "# Claude Rules\n", "utf8");
    fs.writeFileSync(path.join(ruleRepo, "AGENTS.md"), "# Agents Rules\n", "utf8");
    fs.writeFileSync(path.join(ruleRepo, ".cursorrules"), "cursor rules\n", "utf8");
    fs.mkdirSync(path.join(ruleRepo, ".agents", "rules"), { recursive: true });
    fs.writeFileSync(path.join(ruleRepo, ".agents", "rules", "style.md"), "# Style\n", "utf8");

    const bound = db.bindRepository(ws, { localPath: ruleRepo, name: "repo-with-rules" });
    assert.ok(bound.claude_md_etag && bound.claude_md_etag.length === 16);
    assert.equal(bound.claudeMdEtag, bound.claude_md_etag);
    assert.deepEqual(bound.detectedRuleFiles, [
      "CLAUDE.md",
      "AGENTS.md",
      ".cursorrules",
      ".agents/rules/style.md"
    ]);
    assert.equal(bound.detectedRuleFilePaths.length, 4);
    assert.ok(bound.detectedRuleFilePaths.every((p) => fs.existsSync(p)));
  });

  await t.test("M1-A: searchProjectLibrary snippetSpans preserves unescaped metacharacters and bounds cleanly", () => {
    const wsSpans = env.makeWorkspace("spans-ws");
    db.createProject({ name: "Spans Proj", workspacePath: wsSpans, coordinatorConversationId: "coord-spans" });
    db.updateProjectSettings(wsSpans, { autoPinLibraryTokenThreshold: 50 });

    const xssDoc = [
      "Header context about safe template rendering.",
      "Never inject raw <script>alert(\"xss\")</script> or <img onerror=alert(1)> into DOM nodes.",
      "Always verify <script> tokens remain pure text when highlighting search hits."
    ].join("\n");
    db.ingestLibraryItem(wsSpans, {
      category: "input",
      filename: "security-notes.md",
      content: xssDoc,
      syncEmbeddings: false
    });

    const res = db.searchProjectLibrary(wsSpans, { query: "script alert", topK: 5 });
    assert.ok(res.results.length >= 1);
    const hit = res.results[0];
    assert.equal(typeof hit.snippet, "string");
    assert.ok(hit.snippet.includes("<script>alert(\"xss\")</script>"));
    assert.ok(Array.isArray(hit.snippetSpans) && hit.snippetSpans.length > 0);
    for (let i = 0; i < hit.snippetSpans.length; i++) {
      const seg = hit.snippetSpans[i];
      assert.equal(typeof seg.text, "string");
      assert.ok(seg.text.length > 0);
      assert.equal(typeof seg.highlight, "boolean");
      assert.equal(/<\/?mark\b/i.test(seg.text), false, "no raw <mark> delimiters in snippetSpans");
      if (i > 0) {
        assert.notEqual(seg.highlight, hit.snippetSpans[i - 1].highlight, "adjacent spans should be merged");
      }
    }
    const joined = hit.snippetSpans.map((s) => s.text).join("");
    assert.ok(joined.includes("<script>alert(\"xss\")</script>"), "HTML metacharacters must stay pure unescaped text");
    assert.equal(joined.includes("&lt;script&gt;"), false, "snippetSpans must not HTML-escape text");
    assert.ok(hit.snippetSpans.some((s) => s.highlight && /^script$/i.test(s.text)));
    assert.ok(hit.snippetSpans.some((s) => s.highlight && /^alert$/i.test(s.text)));

    // Direct buildSnippetSpans checks: <mark> stripping + bounded windowing without broken marks
    const marked = `Intro <mark>highlighted <script>x</script></mark> and stray </mark> plus <mark>unclosed`;
    const parsedSpans = db.buildSnippetSpans(marked, "", 200);
    assert.equal(parsedSpans.map((s) => s.text).join(""), "Intro highlighted <script>x</script> and stray  plus unclosed");
    assert.equal(parsedSpans.some((s) => /<\/?mark\b/i.test(s.text)), false);
    assert.ok(parsedSpans.some((s) => s.highlight && s.text.includes("<script>x</script>")));

    const longText = `${"alpha ".repeat(80)}<mark>${"beta ".repeat(60)}</mark> targetNeedle ${"gamma ".repeat(80)}`;
    const bounded = db.buildSnippetSpans(longText, "targetNeedle", 120);
    const boundedJoined = bounded.map((s) => s.text).join("");
    assert.ok(boundedJoined.length <= 120, `expected bounded length <= 120, got ${boundedJoined.length}`);
    assert.equal(/<\/?mark\b/i.test(boundedJoined), false);
    assert.ok(bounded.some((s) => s.highlight));

    const farMatch = `${"word ".repeat(120)}uniqueBeaconToken ${"tail ".repeat(120)}`;
    const centered = db.buildSnippetSpans(farMatch, "uniqueBeaconToken", 140);
    const centeredJoined = centered.map((s) => s.text).join("");
    assert.ok(centeredJoined.length <= 140);
    assert.ok(centeredJoined.includes("uniqueBeaconToken"), "window should center around far match");
    assert.ok(centeredJoined.startsWith("…") && centeredJoined.endsWith("…"));
  });

  await t.test("M1-A: daemon static assets, CSP __CSP_NONCE__, security headers, 503 fallback, and binary upload", async () => {
    const uiAssetsDir = path.join(env.tmpRoot, "ui-assets-m1a");
    fs.mkdirSync(uiAssetsDir, { recursive: true });
    const daemon = await env.startDaemon({ AGY_UI_ASSETS_DIR: uiAssetsDir });
    const auth = { "X-Sidecar-Token": daemon.token };

    try {
      // 1. 503 fallback when ui.html is missing: zero inline style="", nonced <style>, hardened CSP & headers
      const r503 = await daemon.request("GET", "/ui.html");
      assert.equal(r503.status, 503);
      const csp503 = r503.headers["content-security-policy"] || "";
      const nonce503 = csp503.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
      assert.ok(nonce503, `Missing nonce in 503 CSP: ${csp503}`);
      assert.ok(csp503.includes("require-trusted-types-for 'script'"));
      assert.ok(csp503.includes("base-uri 'none'"));
      assert.equal(r503.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");
      assert.equal(/\sstyle\s*=/i.test(r503.body), false, "503 fallback must have zero inline style attributes");
      assert.ok(r503.body.includes(`<style nonce="${nonce503}">`));

      // 2. Absent static assets return clean 404
      assert.equal((await daemon.request("GET", "/ui.css")).status, 404);
      assert.equal((await daemon.request("GET", "/ui.js")).status, 404);
      assert.equal((await daemon.request("GET", "/ui/missing.js")).status, 404);

      // 3. Present static assets (/ui.css, /ui.js, /ui/<name>.js) with weak ETag, 304, headers, and CORP
      fs.writeFileSync(path.join(uiAssetsDir, "ui.css"), "body { color: #eee; }\n", "utf8");
      fs.writeFileSync(path.join(uiAssetsDir, "ui.js"), "console.log('ui');\n", "utf8");
      fs.mkdirSync(path.join(uiAssetsDir, "ui"), { recursive: true });
      fs.writeFileSync(path.join(uiAssetsDir, "ui", "state.js"), "export const v = 1;\n", "utf8");

      const cssRes = await daemon.request("GET", "/ui.css");
      assert.equal(cssRes.status, 200);
      assert.equal(cssRes.headers["content-type"], "text/css; charset=utf-8");
      assert.equal(cssRes.headers["cache-control"], "no-cache");
      assert.equal(cssRes.headers["x-content-type-options"], "nosniff");
      assert.equal(cssRes.headers["referrer-policy"], "no-referrer");
      assert.equal(cssRes.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");
      assert.equal(cssRes.headers["cross-origin-resource-policy"], "same-origin");
      assert.match(cssRes.headers["etag"] || "", /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
      assert.equal(cssRes.body, "body { color: #eee; }\n");

      const css304 = await daemon.request("GET", "/ui.css", { "If-None-Match": cssRes.headers["etag"] });
      assert.equal(css304.status, 304);
      assert.equal(css304.body, "");
      assert.equal(css304.headers["etag"], cssRes.headers["etag"]);
      assert.equal(css304.headers["cross-origin-resource-policy"], "same-origin");

      const jsRes = await daemon.request("GET", "/ui.js");
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers["content-type"], "text/javascript; charset=utf-8");
      assert.equal(jsRes.headers["cross-origin-resource-policy"], "same-origin");

      const subRes = await daemon.request("GET", "/ui/state.js");
      assert.equal(subRes.status, 200);
      assert.equal(subRes.headers["content-type"], "text/javascript; charset=utf-8");
      assert.equal(subRes.body, "export const v = 1;\n");

      // Cross-origin allowed sidecar scheme switches CORP to cross-origin; loopback stays same-origin
      const webviewCss = await daemon.request("GET", "/ui.css", { Origin: "vscode-webview://pane-m1a" });
      assert.equal(webviewCss.status, 200);
      assert.equal(webviewCss.headers["cross-origin-resource-policy"], "cross-origin");
      assert.equal(webviewCss.headers["access-control-allow-origin"], "vscode-webview://pane-m1a");

      const loopbackCss = await daemon.request("GET", "/ui.css", { Origin: `http://127.0.0.1:${daemon.port}` });
      assert.equal(loopbackCss.status, 200);
      assert.equal(loopbackCss.headers["cross-origin-resource-policy"], "same-origin");

      const preloadSame = await daemon.request("GET", "/preload.js");
      assert.equal(preloadSame.status, 200);
      assert.equal(preloadSame.headers["cross-origin-resource-policy"], "same-origin");
      assert.equal(preloadSame.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");

      const apiSame = await daemon.request("GET", "/api/state", auth);
      assert.equal(apiSame.status, 200);
      assert.equal(apiSame.headers["cross-origin-resource-policy"], "same-origin");

      const apiWebview = await daemon.request("GET", "/api/state", { ...auth, Origin: "plugin://agy-projects" });
      assert.equal(apiWebview.status, 200);
      assert.equal(apiWebview.headers["cross-origin-resource-policy"], "cross-origin");

      // Proxy-prefix routing when mount path contains /ui/ + CORS allow-headers check
      const proxyApi = await daemon.request("GET", "/proxy/ui/api/state", auth);
      assert.equal(proxyApi.status, 200);
      const proxyCss = await daemon.request("GET", "/proxy/ui/ui.css");
      assert.equal(proxyCss.status, 200);
      assert.equal(proxyCss.headers["content-type"], "text/css; charset=utf-8");
      const proxySub = await daemon.request("GET", "/proxy/ui/ui/state.js");
      assert.equal(proxySub.status, 200);
      assert.equal(proxySub.body, "export const v = 1;\n");
      assert.equal((await daemon.request("GET", "/ui/nested/ui/state.js")).status, 400);
      assert.equal((await daemon.request("GET", "/ui/ui.css")).status, 400);

      const preflight = await daemon.request("OPTIONS", "/api/events", { Origin: "vscode-webview://pane-m1a" });
      assert.equal(preflight.status, 204);
      const allowHdrs = String(preflight.headers["access-control-allow-headers"] || "");
      assert.ok(allowHdrs.includes("If-None-Match"));
      assert.ok(allowHdrs.includes("Last-Event-ID"));
      assert.ok(allowHdrs.includes("Cache-Control"));

      // Traversal, nested paths, non-.js, and symlink escapes under /ui/* must be rejected
      for (const badPath of [
        "/ui/..%2fdaemon.cjs",
        "/ui/%2e%2e/daemon.cjs",
        "/ui/nested/state.js",
        "/ui/secret.txt",
        "/ui/style.css",
        "/ui/.hidden.js",
        "/ui/foo..js"
      ]) {
        const bad = await daemon.request("GET", badPath);
        assert.ok(bad.status === 400 || bad.status === 404, `Expected 400/404 for ${badPath}, got ${bad.status}`);
      }
      const rawDotDot = await daemon.request("GET", "/ui/../daemon.cjs");
      assert.ok(rawDotDot.status === 400 || rawDotDot.status === 404);

      const outsideSecret = path.join(env.tmpRoot, "outside-secret.js");
      fs.writeFileSync(outsideSecret, "secret();\n", "utf8");
      fs.symlinkSync(outsideSecret, path.join(uiAssetsDir, "ui", "symlink-escape.js"));
      const symRes = await daemon.request("GET", "/ui/symlink-escape.js");
      assert.equal(symRes.status, 404, "Symlink escaping UI assets root must be rejected");

      // 4. Template __CSP_NONCE__ replacement in ui.html
      fs.writeFileSync(
        path.join(uiAssetsDir, "ui.html"),
        '<!doctype html><html><head><style nonce="__CSP_NONCE__">body{margin:0}</style></head><body><script nonce="__CSP_NONCE__">window.__ok=1;</script><script>window.__untouched=1;</script></body></html>',
        "utf8"
      );
      const htmlRes = await daemon.request("GET", "/ui.html");
      assert.equal(htmlRes.status, 200);
      const cspHtml = htmlRes.headers["content-security-policy"] || "";
      const htmlNonce = cspHtml.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
      assert.ok(htmlNonce);
      assert.ok(cspHtml.includes("require-trusted-types-for 'script'"));
      assert.ok(cspHtml.includes("base-uri 'none'"));
      assert.ok(cspHtml.includes(`style-src 'self' 'nonce-${htmlNonce}'`));
      assert.ok(cspHtml.includes(`style-src-elem 'self' 'nonce-${htmlNonce}'`));
      assert.ok(cspHtml.includes("style-src-attr 'none'"));
      assert.equal(cspHtml.includes("unsafe-inline"), false);
      assert.equal(cspHtml.includes("unsafe-eval"), false);
      assert.equal(htmlRes.body.includes("__CSP_NONCE__"), false, "All __CSP_NONCE__ placeholders must be replaced");
      assert.ok(htmlRes.body.includes(`<style nonce="${htmlNonce}">`));
      assert.ok(htmlRes.body.includes(`<script nonce="${htmlNonce}">window.__ok=1;</script>`));
      assert.ok(htmlRes.body.includes("<script>window.__untouched=1;</script>"), "Regex fallback must not run when __CSP_NONCE__ template mode is active");

      // 4b. getUiAssetMtimeMs tracks max mtime across ui.html, ui.css, ui.js, and ui/*.js
      const oldTime = new Date(Date.now() - 20000);
      const newerSubTime = new Date(Date.now() - 4000);
      fs.utimesSync(path.join(uiAssetsDir, "ui.html"), oldTime, oldTime);
      fs.utimesSync(path.join(uiAssetsDir, "ui.css"), oldTime, oldTime);
      fs.utimesSync(path.join(uiAssetsDir, "ui.js"), oldTime, oldTime);
      fs.utimesSync(path.join(uiAssetsDir, "ui", "state.js"), newerSubTime, newerSubTime);
      const expectedMaxMtime = Math.floor(fs.statSync(path.join(uiAssetsDir, "ui", "state.js")).mtimeMs);
      const stateWithMtime = await daemon.request("GET", "/api/state", auth);
      assert.equal(stateWithMtime.status, 200);
      assert.equal(stateWithMtime.json.uiAssetMtimeMs, expectedMaxMtime);

      // 5. Binary/streaming POST /api/library/upload + backward-compatible JSON upload + early 413 abort
      const wsBin = env.makeWorkspace("bin-upload-ws");
      db.createProject({ name: "Bin Proj", workspacePath: wsBin, coordinatorConversationId: "coord-bin" });

      const rawBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x42, 0x7f]);
      const upBin = await daemon.request(
        "POST",
        "/api/library/upload",
        {
          ...auth,
          "Content-Type": "application/octet-stream",
          "X-Workspace-Path": encodeURIComponent(wsBin),
          "X-Relative-Path": encodeURIComponent("assets/café sample.bin"),
          "X-Mime-Type": "application/x-custom-bin",
          "X-Source-Type": "binary_drop",
          "X-Allow-Large-Local": "true"
        },
        rawBinary
      );
      assert.equal(upBin.status, 200, `Binary upload failed: ${upBin.body}`);
      assert.equal(upBin.json.item.rel_path, "library/inputs/assets/café sample.bin");
      assert.equal(upBin.json.item.mime_type, "application/x-custom-bin");
      assert.equal(upBin.json.item.source_type, "binary_drop");
      assert.equal(upBin.json.item.byte_size, rawBinary.length);
      const writtenBin = fs.readFileSync(path.join(wsBin, ".agy-project", upBin.json.item.rel_path));
      assert.equal(Buffer.compare(writtenBin, rawBinary), 0, "Binary upload bytes must match verbatim without base64 round-trip");

      // Traversal in X-Relative-Path must fail with 400
      const upBadTrav = await daemon.request(
        "POST",
        "/api/library/upload",
        {
          ...auth,
          "Content-Type": "application/octet-stream",
          "X-Workspace-Path": encodeURIComponent(wsBin),
          "X-Relative-Path": encodeURIComponent("../escape.bin")
        },
        Buffer.from("bad")
      );
      assert.equal(upBadTrav.status, 400);

      // Early 400 before body read (malformed URI header or uninitialized workspace) closes connection cleanly
      const badMetaClose = await new Promise((resolve) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: "/api/library/upload",
            method: "POST",
            headers: {
              ...auth,
              "Content-Type": "application/octet-stream",
              "Transfer-Encoding": "chunked",
              "X-Workspace-Path": encodeURIComponent(wsBin),
              "X-Filename": "%E0%A4%A"
            }
          },
          (res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => resolve({ status: res.statusCode, connection: res.headers.connection, body }));
          }
        );
        req.on("error", () => {});
        req.write(Buffer.from("unread-binary-chunk"));
      });
      assert.equal(badMetaClose.status, 400);
      assert.equal(badMetaClose.connection, "close");

      // JSON upload backward compatibility (base64Content & textContent)
      const upJson = await daemon.request("POST", "/api/library/upload", auth, {
        workspacePath: wsBin,
        filename: "compat.txt",
        textContent: "json upload still works"
      });
      assert.equal(upJson.status, 200);
      assert.equal(
        fs.readFileSync(path.join(wsBin, ".agy-project", upJson.json.item.rel_path), "utf8"),
        "json upload still works"
      );

      // Early 413 abort via oversized Content-Length header
      const r413Header = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: "/api/library/upload",
            method: "POST",
            headers: {
              ...auth,
              "Content-Type": "application/octet-stream",
              "Content-Length": String(46 * 1024 * 1024),
              "X-Workspace-Path": encodeURIComponent(wsBin),
              "X-Filename": "too-big.bin"
            }
          },
          (res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => resolve({ status: res.statusCode, body }));
          }
        );
        req.on("error", () => {});
        req.write(Buffer.alloc(1024));
      });
      assert.equal(r413Header.status, 413, `Expected 413 for oversized Content-Length, got ${r413Header.status}: ${r413Header.body}`);

      // Early 413 abort via chunked streaming exceeding 45 MB (hardened with 5s timeout & early-response socket cleanup)
      const r413Stream = await new Promise((resolve, reject) => {
        let settled = false;
        let stopPushing = false;
        let sawStatus = 0;
        let sawBody = "";
        let req = null;

        const finish = (err, val) => {
          if (settled) return;
          settled = true;
          stopPushing = true;
          clearTimeout(failTimer);
          try { req?.destroy(); } catch {}
          if (err) reject(err);
          else resolve(val);
        };

        const failTimer = setTimeout(() => {
          if (sawStatus) {
            finish(null, { status: sawStatus, body: sawBody });
          } else {
            finish(new Error("Timed out after 5s waiting for 413 chunked stream response"));
          }
        }, 5000);

        req = http.request(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: "/api/library/upload",
            method: "POST",
            headers: {
              ...auth,
              "Content-Type": "application/octet-stream",
              "Transfer-Encoding": "chunked",
              "X-Workspace-Path": encodeURIComponent(wsBin),
              "X-Filename": "stream-too-big.bin"
            }
          },
          (res) => {
            stopPushing = true;
            sawStatus = res.statusCode || 0;
            res.on("data", (c) => { sawBody += c; });
            res.on("end", () => finish(null, { status: sawStatus, body: sawBody }));
            res.on("close", () => finish(null, { status: sawStatus, body: sawBody }));
            res.on("error", () => {
              if (sawStatus) finish(null, { status: sawStatus, body: sawBody });
            });
          }
        );
        req.on("error", (err) => {
          stopPushing = true;
          if (sawStatus) {
            finish(null, { status: sawStatus, body: sawBody });
          } else if (err && err.code !== "EPIPE" && err.code !== "ECONNRESET") {
            finish(err);
          }
        });
        const oneMb = Buffer.alloc(1024 * 1024, 0x61);
        let sent = 0;
        function pushNext() {
          if (settled || stopPushing) return;
          while (!settled && !stopPushing && sent < 47) {
            sent++;
            let ok = false;
            try {
              ok = req.write(oneMb);
            } catch {
              stopPushing = true;
              return;
            }
            if (!ok) {
              req.once("drain", pushNext);
              return;
            }
          }
          if (!settled && !stopPushing) {
            try { req.end(); } catch {}
          }
        }
        pushNext();
      });
      assert.equal(r413Stream.status, 413, `Expected 413 for oversized chunked stream, got ${r413Stream.status}: ${r413Stream.body}`);
    } finally {
      await daemon.stop();
    }
  });

  await t.test("bindRepository & bindRepositoryAsync input validation, ~/ expansion, trailing slash, rule-file cap, and missing-dir PR sync skip", async () => {
    const wsBind = env.makeWorkspace("bind-validation-ws");
    db.createProject({ name: "Bind Validation Proj", workspacePath: wsBind });

    const assertBad400 = (fn, pattern, label) => {
      assert.throws(
        fn,
        (err) => {
          assert.equal(err instanceof Error, true, `${label}: expected Error`);
          assert.equal(err instanceof TypeError, false, `${label}: must not throw raw TypeError`);
          assert.equal(err.statusCode, 400, `${label}: expected statusCode 400, got ${err.statusCode}`);
          assert.match(err.message, pattern, `${label}: unexpected message "${err.message}"`);
          return true;
        },
        label
      );
    };

    const assertAsyncBad400 = async (fn, pattern, label) => {
      await assert.rejects(
        fn,
        (err) => {
          assert.equal(err instanceof Error, true, `${label}: expected Error`);
          assert.equal(err instanceof TypeError, false, `${label}: must not throw raw TypeError`);
          assert.equal(err.statusCode, 400, `${label}: expected statusCode 400, got ${err.statusCode}`);
          assert.match(err.message, pattern, `${label}: unexpected message "${err.message}"`);
          return true;
        },
        label
      );
    };

    // 1. Empty string / whitespace / missing localPath
    assertBad400(() => db.bindRepository(wsBind, { localPath: "" }), /localPath is required/i, "sync empty string");
    assertBad400(() => db.bindRepository(wsBind, { localPath: "   " }), /localPath is required/i, "sync whitespace");
    assertBad400(() => db.bindRepository(wsBind, {}), /localPath is required/i, "sync missing localPath");
    assertBad400(() => db.bindRepository(wsBind), /localPath is required/i, "sync undefined payload");
    await assertAsyncBad400(() => db.bindRepositoryAsync(wsBind, { localPath: "" }), /localPath is required/i, "async empty string");
    await assertAsyncBad400(() => db.bindRepositoryAsync(wsBind, {}), /localPath is required/i, "async missing localPath");

    // 2. Remote Git URLs (HTTPS, SSH SCP-style, ssh://, git://)
    for (const remoteUrl of [
      "https://github.com/org/repo.git",
      "http://github.com/org/repo",
      "git@github.com:org/repo.git",
      "ssh://git@github.com/org/repo.git",
      "git://github.com/org/repo.git"
    ]) {
      assertBad400(() => db.bindRepository(wsBind, { localPath: remoteUrl }), /local Git repository.*not a remote URL/i, `sync URL ${remoteUrl}`);
      await assertAsyncBad400(() => db.bindRepositoryAsync(wsBind, { localPath: remoteUrl }), /local Git repository.*not a remote URL/i, `async URL ${remoteUrl}`);
    }

    // 3. Relative paths (must reject with 400 instead of resolving against process.cwd())
    for (const relPath of ["./my-repo", "relative/repo", "repo"]) {
      assertBad400(() => db.bindRepository(wsBind, { localPath: relPath }), /absolute local path/i, `sync relative ${relPath}`);
      await assertAsyncBad400(() => db.bindRepositoryAsync(wsBind, { localPath: relPath }), /absolute local path/i, `async relative ${relPath}`);
    }

    // 4. Regular file (not a directory) and nonexistent path
    const regularFile = path.join(wsBind, "not-a-dir.txt");
    fs.writeFileSync(regularFile, "hello\n", "utf8");
    assertBad400(() => db.bindRepository(wsBind, { localPath: regularFile }), /must be a directory/i, "sync regular file");
    await assertAsyncBad400(() => db.bindRepositoryAsync(wsBind, { localPath: regularFile }), /must be a directory/i, "async regular file");
    assertBad400(() => db.bindRepository(wsBind, { localPath: path.join(wsBind, "does-not-exist") }), /not found/i, "sync nonexistent");

    // 5. Non-git directory -> 400; rev-parse timeout -> 504; git ENOENT -> 500
    const plainDir = env.makeWorkspace("plain-non-git-dir");
    assertBad400(() => db.bindRepository(wsBind, { localPath: plainDir }), /Not a Git repository/i, "sync non-git dir");
    await assertAsyncBad400(() => db.bindRepositoryAsync(wsBind, { localPath: plainDir }), /Not a Git repository/i, "async non-git dir");
    await assert.rejects(
      () =>
        db.bindRepositoryAsync(
          wsBind,
          { localPath: plainDir },
          {
            gitRunner: async () => {
              const err = new Error("rev-parse timed out");
              err.killed = true;
              err.code = "ETIMEDOUT";
              throw err;
            }
          }
        ),
      (err) => err.statusCode === 504 && /Timed out inspecting Git repository/i.test(err.message)
    );
    await assert.rejects(
      () =>
        db.bindRepositoryAsync(
          wsBind,
          { localPath: plainDir },
          {
            gitRunner: async () => {
              const err = new Error("spawn git ENOENT");
              err.code = "ENOENT";
              throw err;
            }
          }
        ),
      (err) => err.statusCode === 500 && /git executable not found/i.test(err.message)
    );

    // 6. Trailing slash + large rule file (> 256 KB) capped cleanly + canonical realpath + nested subdir + symlink
    const validRepo = env.makeGitRepo("trailing-slash-repo");
    const realValidRepo = fs.realpathSync(validRepo);
    execFileSync("git", ["-C", validRepo, "remote", "add", "origin", "git@github.com:org/trailing-slash-repo.git"]);
    execFileSync("git", ["-C", validRepo, "checkout", "-q", "-b", "release"]);
    fs.writeFileSync(path.join(validRepo, "CLAUDE.md"), "A".repeat(300 * 1024), "utf8");
    const boundTrailing = await db.bindRepositoryAsync(wsBind, { localPath: `${validRepo}${path.sep}` });
    assert.equal(boundTrailing.local_path, realValidRepo);
    assert.equal(boundTrailing.name, "trailing-slash-repo");
    assert.equal(boundTrailing.remote_url, "git@github.com:org/trailing-slash-repo.git");
    assert.equal(boundTrailing.default_branch, "release");
    assert.ok(boundTrailing.claude_md_etag && boundTrailing.claude_md_etag.length === 16);
    assert.deepEqual(boundTrailing.detectedRuleFiles, ["CLAUDE.md"]);

    // Nested subdir and symlink resolve to exact same canonical toplevel repo_id and root CLAUDE.md
    const nestedDir = path.join(validRepo, "packages", "subapp");
    fs.mkdirSync(nestedDir, { recursive: true });
    const boundNested = await db.bindRepositoryAsync(wsBind, { localPath: nestedDir });
    assert.equal(boundNested.repo_id, boundTrailing.repo_id);
    assert.equal(boundNested.local_path, realValidRepo);
    assert.deepEqual(boundNested.detectedRuleFiles, ["CLAUDE.md"]);

    const symlinkPath = path.join(env.tmpRoot, "repo-symlink");
    fs.symlinkSync(validRepo, symlinkPath);
    const boundSymlink = db.bindRepository(wsBind, { localPath: symlinkPath });
    assert.equal(boundSymlink.repo_id, boundTrailing.repo_id);
    assert.equal(boundSymlink.local_path, realValidRepo);

    // Verify etag only hashes up to 256 KB cap (mutating byte past 256 KB keeps etag identical)
    fs.writeFileSync(path.join(validRepo, "CLAUDE.md"), "A".repeat(260 * 1024) + "ZZZZ", "utf8");
    const etagAfterTailEdit = db.computeRepoRulesEtag(validRepo);
    assert.equal(etagAfterTailEdit, boundTrailing.claude_md_etag, "Bytes beyond 256 KB cap should not alter rules etag");

    // 7. Leading ~/ expansion
    const tildeRepo = env.makeGitRepo("tilde-home-repo");
    const relUnderTmp = path.relative(env.tmpRoot, tildeRepo);
    const prevHome = process.env.HOME;
    process.env.HOME = env.tmpRoot;
    try {
      const boundTilde = await db.bindRepositoryAsync(wsBind, { localPath: `~/${relUnderTmp}` });
      assert.equal(boundTilde.local_path, fs.realpathSync(tildeRepo));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    // 8. Re-bind under git timeout preserves existing remote_url & default_branch (unless branch explicitly supplied)
    let gitCalls = 0;
    const timeoutRunner = async () => {
      gitCalls++;
      const err = new Error("git timed out");
      err.killed = true;
      err.code = "ETIMEDOUT";
      throw err;
    };
    const boundTimedOut = await db.bindRepositoryAsync(wsBind, { localPath: validRepo }, { gitRunner: timeoutRunner });
    assert.equal(gitCalls, 1, "Timeout on remote get-url should skip symbolic-ref call");
    assert.equal(boundTimedOut.remote_url, "git@github.com:org/trailing-slash-repo.git", "Timeout must not wipe stored remote_url");
    assert.equal(boundTimedOut.default_branch, "release", "Timeout must not overwrite stored default_branch when omitted");

    const boundTimedOutExplicitBranch = await db.bindRepositoryAsync(
      wsBind,
      { localPath: validRepo, defaultBranch: "hotfix" },
      { gitRunner: timeoutRunner }
    );
    assert.equal(boundTimedOutExplicitBranch.remote_url, "git@github.com:org/trailing-slash-repo.git");
    assert.equal(boundTimedOutExplicitBranch.default_branch, "hotfix", "Explicit defaultBranch should still update on timeout");

    // 9. syncPullRequestsAsync skips ghRunner when repo.local_path no longer exists
    const tempRepo = env.makeGitRepo("ephemeral-pr-repo");
    const boundTemp = db.bindRepository(wsBind, { localPath: tempRepo, name: "ephemeral-pr-repo" });
    fs.rmSync(tempRepo, { recursive: true, force: true });
    let ghInvoked = 0;
    await db.syncPullRequestsAsync(wsBind, {
      repoId: boundTemp.repo_id,
      ghRunner: async () => {
        ghInvoked++;
        return "[]";
      }
    });
    assert.equal(ghInvoked, 0, "syncPullRequestsAsync must skip gh when repo.local_path does not exist");
  });

  await t.test("P0-1: getSharedDataDir NODE_TEST_CONTEXT guard and helpers.cleanup() __disposed__ pin", async () => {
    const prevDataDir = process.env.AGY_PROJECTS_DATA_DIR;
    const prevAppDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
    try {
      process.env.AGY_PROJECTS_DATA_DIR = "";
      assert.throws(() => db.getSharedDataDir(), /NODE_TEST_CONTEXT/i);

      delete process.env.AGY_PROJECTS_DATA_DIR;
      delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      const subEnv = createTestEnv("agy-disposed-check-");
      subEnv.applyProcessEnv();
      assert.equal(process.env.AGY_PROJECTS_DATA_DIR, subEnv.sharedData);
      await subEnv.cleanup();
      assert.equal(process.env.AGY_PROJECTS_DATA_DIR, path.join(subEnv.tmpRoot, "__disposed__"));
      assert.equal(process.env.ANTIGRAVITY_APP_DATA_DIR, path.join(subEnv.tmpRoot, "__disposed__"));
    } finally {
      process.env.AGY_PROJECTS_DATA_DIR = prevDataDir;
      process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDir;
    }
  });

  await t.test("P0-1: listProjects workspaceExists, unregisterProject, MCP unregister_project, and POST /api/projects/unregister", async () => {
    const wsAlive = env.makeWorkspace("unreg-alive-ws");
    const wsGone = env.makeWorkspace("unreg-gone-ws");
    const wsMcp = env.makeWorkspace("unreg-mcp-ws");

    const projAlive = db.createProject({ name: "Alive Proj", workspacePath: wsAlive });
    const projGone = db.createProject({ name: "Gone Proj", workspacePath: wsGone, coordinatorConversationId: "coord-gone-1" });
    const projMcp = db.createProject({ name: "MCP Unreg Proj", workspacePath: wsMcp });
    const projAliveId = projAlive.config.projectId;
    const projGoneId = projGone.config.projectId;
    const projMcpId = projMcp.config.projectId;

    db.registerThread(wsGone, {
      role: "implementer",
      title: "Bound Worker",
      conversationId: "worker-gone-1"
    });
    db.selectProject({ projectId: projGoneId });

    // Remove wsGone directory on disk to simulate missing workspace
    fs.rmSync(wsGone, { recursive: true, force: true });

    const listedBefore = db.listProjects({ includeArchived: true });
    const aliveEntry = listedBefore.projects.find((p) => p.projectId === projAliveId);
    const goneEntry = listedBefore.projects.find((p) => p.projectId === projGoneId);
    assert.equal(aliveEntry?.workspaceExists, true);
    assert.equal(goneEntry?.workspaceExists, false);
    assert.equal(listedBefore.activeProjectId, projGoneId);

    const daemon = await env.startDaemon();
    try {
      const unauth = await daemon.request("POST", "/api/projects/unregister", {}, { projectId: projGoneId });
      assert.equal(unauth.status, 401);

      const badReq = await daemon.request("POST", "/api/projects/unregister", { "X-Sidecar-Token": daemon.token }, {});
      assert.equal(badReq.status, 400);

      const unregRes = await daemon.request(
        "POST",
        "/api/projects/unregister",
        { "X-Sidecar-Token": daemon.token },
        { projectId: projGoneId }
      );
      assert.equal(unregRes.status, 200);
      assert.equal(unregRes.json.ok, true);
      assert.equal(unregRes.json.clearedActiveProjectId, true);
      assert.ok(unregRes.json.prunedBindings >= 1);
      assert.equal(unregRes.json.activeProjectId, null);
      assert.equal(unregRes.json.projects.some((p) => p.projectId === projGoneId), false);
      assert.equal(unregRes.json.projects.some((p) => p.projectId === projAliveId), true);
    } finally {
      await daemon.stop();
    }

    const regAfterHttp = db.loadRegistry();
    assert.equal(regAfterHttp.activeProjectId, null);
    assert.equal(Object.prototype.hasOwnProperty.call(regAfterHttp.boundConversations, "worker-gone-1"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(regAfterHttp.boundConversations, "coord-gone-1"), false);

    // Unregister via MCP tool and verify disk files are NOT deleted
    const mcpResponses = env.callMcp([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "unregister_project",
          arguments: { projectId: projMcpId }
        }
      }
    ]);
    assert.equal(mcpResponses.length, 1);
    const toolPayload = JSON.parse(mcpResponses[0].result.content[0].text);
    assert.equal(toolPayload.ok, true);
    assert.equal(toolPayload.unregistered.projectId, projMcpId);
    assert.equal(fs.existsSync(path.join(wsMcp, ".agy-project", "config.json")), true, "unregister must not delete files on disk");
    assert.equal(
      db.listProjects({ includeArchived: true }).projects.some((p) => p.projectId === projMcpId),
      false
    );
  });

  await t.test("P1-3: library_items origin_source_path migration, update-in-place re-ingestion with stale FTS5/chunk purge, and distinct external basename disambiguation", () => {
    const wsP13 = env.makeWorkspace("ws-p13-library");
    db.createProject({ name: "P1-3 Library Update", workspacePath: wsP13 });
    // Force Contextual RAG chunking + FTS5 indexing even for small files by lowering autoPinLibraryTokenThreshold to 500 floor
    db.updateProjectSettings(wsP13, { memory: { autoPinLibraryTokenThreshold: 500 } });

    const sql = db.openProjectDb(wsP13);
    const cols = sql.prepare("PRAGMA table_info(library_items)").all().map((c) => c.name);
    assert.ok(cols.includes("origin_source_path"), "library_items must include migrated origin_source_path column");

    // 1. Workspace file ingested and then modified & re-ingested -> updates in place and purges old FTS5/chunks
    const dataDir = path.join(wsP13, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const schoolsFile = path.join(dataDir, "schools-data.json");
    const pad = " Detailed elementary school performance profile and parent survey metrics.".repeat(45);
    fs.writeFileSync(
      schoolsFile,
      JSON.stringify({ school: "Cumberland", uniqueMarker: "zephyrOldMetricAlpha", notes: pad }, null, 2),
      "utf8"
    );

    const firstIngest = db.ingestLibraryItem(wsP13, {
      category: "input",
      sourceType: "local_file",
      sourcePath: schoolsFile,
      syncEmbeddings: false
    });
    assert.equal(firstIngest.item.rel_path, "library/inputs/data/schools-data.json");
    assert.equal(firstIngest.item.origin_source_path, db.resolveRealPathWithAncestor(schoolsFile));
    assert.equal(firstIngest.libraryState.mode, "rag");
    assert.ok(
      db.searchProjectLibrary(wsP13, { query: "zephyrOldMetricAlpha" }).results.length >= 1,
      "Initial FTS5 search should match zephyrOldMetricAlpha"
    );

    // Modify file on disk and re-ingest WITHOUT passing overwriteExisting
    fs.writeFileSync(
      schoolsFile,
      JSON.stringify({ school: "Cumberland", uniqueMarker: "quasarNewMetricBeta", notes: pad }, null, 2),
      "utf8"
    );
    const secondIngest = db.ingestLibraryItem(wsP13, {
      category: "input",
      sourceType: "local_file",
      sourcePath: schoolsFile,
      syncEmbeddings: false
    });
    assert.equal(secondIngest.item.item_id, firstIngest.item.item_id, "item_id must be preserved on update-in-place");
    assert.equal(secondIngest.item.rel_path, "library/inputs/data/schools-data.json", "rel_path must not gain hash suffix");
    assert.notEqual(secondIngest.item.sha256, firstIngest.item.sha256);

    const allWsItems = sql.prepare("SELECT * FROM library_items WHERE category = 'input'").all();
    assert.equal(allWsItems.length, 1, "Must not leave duplicate hash-suffixed library_items");
    assert.equal(
      db.searchProjectLibrary(wsP13, { query: "zephyrOldMetricAlpha" }).results.length,
      0,
      "Stale FTS5 chunks from old version must be purged"
    );
    assert.ok(
      db.searchProjectLibrary(wsP13, { query: "quasarNewMetricBeta" }).results.length >= 1,
      "Updated FTS5 chunks must be indexed immediately"
    );

    // 2. Genuinely distinct external paths sharing a basename MUST still disambiguate, while re-importing either updates its own row!
    const extDirA = path.join(env.tmpRoot, "external-dir-a");
    const extDirB = path.join(env.tmpRoot, "external-dir-b");
    fs.mkdirSync(extDirA, { recursive: true });
    fs.mkdirSync(extDirB, { recursive: true });
    const extFileA = path.join(extDirA, "shared-spec.md");
    const extFileB = path.join(extDirB, "shared-spec.md");
    fs.writeFileSync(extFileA, "# External A\nSpec from vendor A." + pad, "utf8");
    fs.writeFileSync(extFileB, "# External B\nSpec from vendor B." + pad, "utf8");

    const extIngestA = db.ingestLibraryItem(wsP13, { category: "input", sourcePath: extFileA, syncEmbeddings: false });
    const extIngestB1 = db.ingestLibraryItem(wsP13, { category: "input", sourcePath: extFileB, syncEmbeddings: false });
    assert.equal(extIngestA.item.rel_path, "library/inputs/shared-spec.md");
    assert.notEqual(extIngestB1.item.rel_path, extIngestA.item.rel_path, "Distinct external paths sharing basename must disambiguate");
    assert.match(extIngestB1.item.rel_path, /^library\/inputs\/shared-spec-[0-9a-f]{8}\.md$/);

    // Modify extFileB and re-import -> updates extIngestB1 in place (does NOT create a 3rd shared-spec-* copy!)
    fs.writeFileSync(extFileB, "# External B v2\nUpdated spec from vendor B." + pad, "utf8");
    const extIngestB2 = db.ingestLibraryItem(wsP13, { category: "input", sourcePath: extFileB, syncEmbeddings: false });
    assert.equal(extIngestB2.item.item_id, extIngestB1.item.item_id);
    assert.equal(extIngestB2.item.rel_path, extIngestB1.item.rel_path);

    // 3. Brain artifacts sharing filename update in place across revisions / conversations
    const brainA = path.join(env.appData, "brain", "conv-art-1", "walkthrough.md");
    const brainB = path.join(env.appData, "brain", "conv-art-2", "walkthrough.md");
    fs.mkdirSync(path.dirname(brainA), { recursive: true });
    fs.mkdirSync(path.dirname(brainB), { recursive: true });
    fs.writeFileSync(brainA, "# Walkthrough\nDraft 1" + pad, "utf8");
    fs.writeFileSync(brainB, "# Walkthrough\nDraft 2" + pad, "utf8");

    const bOut1 = db.ingestLibraryItem(wsP13, {
      category: "output",
      sourceType: "thread_artifact",
      sourcePath: brainA,
      syncEmbeddings: false
    });
    const bOut2 = db.ingestLibraryItem(wsP13, {
      category: "output",
      sourceType: "coordinator_artifact",
      sourcePath: brainB,
      syncEmbeddings: false
    });
    assert.equal(bOut1.item.rel_path, "library/outputs/walkthrough.md");
    assert.equal(bOut2.item.item_id, bOut1.item.item_id);
    assert.equal(bOut2.item.rel_path, "library/outputs/walkthrough.md");

    // 4. Distinct external files with identical content: dedup preserves original origin_source_path so later edits to file A still update in place
    const identDirA = path.join(env.tmpRoot, "ident-ext-a");
    const identDirB = path.join(env.tmpRoot, "ident-ext-b");
    fs.mkdirSync(identDirA, { recursive: true });
    fs.mkdirSync(identDirB, { recursive: true });
    const identFileA = path.join(identDirA, "notes.md");
    const identFileB = path.join(identDirB, "notes.md");
    fs.writeFileSync(identFileA, "# Identical Notes\nShared v1 text." + pad, "utf8");
    fs.writeFileSync(identFileB, "# Identical Notes\nShared v1 text." + pad, "utf8");

    const idA1 = db.ingestLibraryItem(wsP13, { category: "input", sourcePath: identFileA, syncEmbeddings: false });
    const idB1 = db.ingestLibraryItem(wsP13, { category: "input", sourcePath: identFileB, syncEmbeddings: false });
    assert.equal(idA1.item.rel_path, "library/inputs/notes.md");
    assert.equal(idB1.item.item_id, idA1.item.item_id, "Identical bytes deduplicate to existing row");
    assert.equal(
      idB1.item.origin_source_path,
      db.resolveRealPathWithAncestor(identFileA),
      "Dedup of distinct external file must preserve first file's origin_source_path"
    );

    fs.writeFileSync(identFileA, "# Identical Notes\nUpdated v2 text from A." + pad, "utf8");
    const idA2 = db.ingestLibraryItem(wsP13, { category: "input", sourcePath: identFileA, syncEmbeddings: false });
    assert.equal(idA2.item.item_id, idA1.item.item_id, "Editing original external file A still updates library/inputs/notes.md in place");
    assert.equal(idA2.item.rel_path, "library/inputs/notes.md");
  });

  await t.test("P2-3 & P3-1: non-destructive stale idle sweep (preserves last_summary & skips unhandled Swarm activity) and housekeeping (WAL checkpoint, boundConversations pruning, events rotation, closeAllDbs)", () => {
    // 1. Coordinator SKILL.md hygiene check for killing finished waiting Swarm workers
    const coordSkill = fs.readFileSync(
      path.join(env.REPO_ROOT, "skills", "project-coordinator", "SKILL.md"),
      "utf8"
    );
    assert.match(coordSkill, /swarm\{action:"kill",\s*name\}/);
    assert.match(coordSkill, /zombie/i);

    const wsHk = env.makeWorkspace("ws-p23-p31-hk");
    const coordHk = "99999999-1111-4111-8111-999999999999";
    db.createProject({
      name: "Housekeeping Proj",
      workspacePath: wsHk,
      coordinatorConversationId: coordHk
    });
    const sql = db.openProjectDb(wsHk);
    const oldTenDaysIso = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
    const recentTwoDaysIso = new Date(Date.now() - 2 * 86400 * 1000).toISOString();

    // 2. P2-3: Stale idle threads (preserve last_summary, fallback when empty, skip unhandled Swarm posts)
    db.registerThread(wsHk, {
      threadId: "t-idle-with-summary",
      title: "Repo bind hardening",
      role: "implementer",
      conversationId: "conv-idle-summary"
    });
    db.updateThreadState(wsHk, {
      threadId: "t-idle-with-summary",
      uiBucket: "idle",
      summary: "Implemented 976-line repo-bind & SSE eviction fix"
    });
    sql.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = 't-idle-with-summary'").run(oldTenDaysIso);

    db.registerThread(wsHk, {
      threadId: "t-idle-no-summary",
      title: "Empty summary worker",
      role: "explorer",
      conversationId: "conv-idle-empty"
    });
    db.updateThreadState(wsHk, { threadId: "t-idle-no-summary", uiBucket: "idle" });
    sql.prepare("UPDATE threads SET last_summary = NULL, updated_at = ? WHERE thread_id = 't-idle-no-summary'").run(oldTenDaysIso);

    db.registerThread(wsHk, {
      threadId: "t-idle-unhandled-swarm",
      title: "Unhandled Swarm board post",
      role: "implementer",
      conversationId: "conv-idle-unhandled",
      executionBackend: "swarm",
      swarmMemberName: "unhandled-worker",
      swarmState: "waiting",
      swarmOriginCoordinatorId: coordHk
    });
    sql
      .prepare(
        "UPDATE threads SET ui_bucket = 'idle', server_status = 'idle', swarm_last_seq = 15, swarm_handled_seq = 12, last_summary = 'Pending review', updated_at = ? WHERE thread_id = 't-idle-unhandled-swarm'"
      )
      .run(oldTenDaysIso);

    const sweepOut = db.sweepStaleIdleThreads(wsHk);
    assert.equal(sweepOut.resolvedCount, 2);
    assert.equal(sweepOut.skippedUnhandledCount, 1);

    const rWithSum = sql.prepare("SELECT * FROM threads WHERE thread_id = 't-idle-with-summary'").get();
    assert.equal(rWithSum.ui_bucket, "resolved");
    assert.equal(
      rWithSum.last_summary,
      "Implemented 976-line repo-bind & SSE eviction fix (Auto-resolved after 7d idle)"
    );

    const rNoSum = sql.prepare("SELECT * FROM threads WHERE thread_id = 't-idle-no-summary'").get();
    assert.equal(rNoSum.ui_bucket, "resolved");
    assert.equal(rNoSum.last_summary, "Auto-resolved after 7 days idle.");

    const rUnhandled = sql.prepare("SELECT * FROM threads WHERE thread_id = 't-idle-unhandled-swarm'").get();
    assert.equal(rUnhandled.ui_bucket, "idle", "Swarm worker with swarm_last_seq > swarm_handled_seq must NOT be auto-resolved");
    assert.equal(rUnhandled.last_summary, "Pending review");

    // 2b. Re-idling previously auto-resolved threads (both summary forms) and re-sweeping must NOT append duplicate suffixes
    sql.prepare("UPDATE threads SET ui_bucket = 'idle', server_status = 'idle', updated_at = ? WHERE thread_id IN ('t-idle-with-summary', 't-idle-no-summary')").run(oldTenDaysIso);
    db.sweepStaleIdleThreads(wsHk);
    assert.equal(
      sql.prepare("SELECT last_summary FROM threads WHERE thread_id = 't-idle-with-summary'").get().last_summary,
      "Implemented 976-line repo-bind & SSE eviction fix (Auto-resolved after 7d idle)",
      "Re-sweeping suffixed summary must not append duplicate suffix"
    );
    assert.equal(
      sql.prepare("SELECT last_summary FROM threads WHERE thread_id = 't-idle-no-summary'").get().last_summary,
      "Auto-resolved after 7 days idle.",
      "Re-sweeping default 'Auto-resolved after N days idle.' summary must not append duplicate suffix"
    );

    // 2c. Waiting Swarm worker with a provisioned git worktree keeps its worktree intact when swept
    const wsHkGit = env.makeGitRepo("ws-p23-wt-shield");
    db.createProject({ name: "Sweep WT Shield", workspacePath: wsHkGit, coordinatorConversationId: "coord-wt-shield" });
    db.registerThread(wsHkGit, {
      threadId: "t-swarm-wt-waiting",
      title: "Waiting Swarm WT",
      role: "implementer",
      conversationId: "conv-swarm-wt-wait",
      workspaceMode: "worktree",
      executionBackend: "swarm",
      swarmMemberName: "wt-waiter",
      swarmState: "waiting",
      swarmOriginCoordinatorId: "coord-wt-shield"
    });
    const wtCreated = db.manageWorktree(wsHkGit, { action: "create", threadId: "t-swarm-wt-waiting" });
    assert.equal(fs.existsSync(wtCreated.worktreePath), true);
    db.openProjectDb(wsHkGit)
      .prepare("UPDATE threads SET ui_bucket = 'idle', server_status = 'idle', updated_at = ? WHERE thread_id = 't-swarm-wt-waiting'")
      .run(oldTenDaysIso);
    const wtSweep = db.sweepStaleIdleThreads(wsHkGit);
    assert.equal(wtSweep.resolvedCount, 1);
    assert.equal(wtSweep.cleanedWorktreeCount, 0);
    assert.equal(fs.existsSync(wtCreated.worktreePath), true, "Waiting Swarm worker's worktree must NOT be deleted on idle sweep");
    db.manageWorktree(wsHkGit, { action: "cleanup", threadId: "t-swarm-wt-waiting" });

    // 3. P3-1: pruneStaleBoundConversations (prune >7d resolved killed/absent workers; preserve Coordinator, live/working, recent resolved, & un-killed waiting Swarm workers)
    const swarmDir = path.join(env.appData, "brain", coordHk, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "killed-old-worker": { role: "worker", conversation_id: "conv-old-killed", killed: true, phase: "KILLED" },
          "zombie-waiting-worker": { role: "worker", conversation_id: "conv-old-zombie-waiting", killed: false, desired_state: "RUNNING", phase: "WAITING" }
        }
      }),
      "utf8"
    );

    // Working worker -> KEEP
    db.registerThread(wsHk, {
      threadId: "t-hk-working",
      title: "Active working",
      role: "implementer",
      conversationId: "conv-hk-working"
    });
    // Recent resolved (<7d) -> KEEP
    db.registerThread(wsHk, {
      threadId: "t-hk-recent",
      title: "Recent resolved",
      role: "implementer",
      conversationId: "conv-hk-recent"
    });
    db.updateThreadState(wsHk, { threadId: "t-hk-recent", uiBucket: "resolved" });
    sql.prepare("UPDATE threads SET resolved_at = ?, updated_at = ? WHERE thread_id = 't-hk-recent'").run(recentTwoDaysIso, recentTwoDaysIso);

    // Old resolved (>7d) + live waiting in members.json -> KEEP
    db.registerThread(wsHk, {
      threadId: "t-hk-zombie",
      title: "Zombie waiting",
      role: "implementer",
      conversationId: "conv-old-zombie-waiting",
      executionBackend: "swarm",
      swarmMemberName: "zombie-waiting-worker",
      swarmState: "waiting",
      swarmOriginCoordinatorId: coordHk
    });
    db.updateThreadState(wsHk, { threadId: "t-hk-zombie", uiBucket: "resolved" });
    sql.prepare("UPDATE threads SET resolved_at = ?, updated_at = ? WHERE thread_id = 't-hk-zombie'").run(oldTenDaysIso, oldTenDaysIso);

    // Old resolved (>7d) + killed in members.json -> PRUNE
    db.registerThread(wsHk, {
      threadId: "t-hk-killed",
      title: "Old killed swarm",
      role: "implementer",
      conversationId: "conv-old-killed",
      executionBackend: "swarm",
      swarmMemberName: "killed-old-worker",
      swarmState: "killed",
      swarmOriginCoordinatorId: coordHk
    });
    db.updateThreadState(wsHk, { threadId: "t-hk-killed", uiBucket: "resolved" });
    sql.prepare("UPDATE threads SET resolved_at = ?, updated_at = ? WHERE thread_id = 't-hk-killed'").run(oldTenDaysIso, oldTenDaysIso);

    // Old resolved (>7d) subagent / absent from members.json -> PRUNE
    sql.prepare("UPDATE threads SET resolved_at = ?, updated_at = ? WHERE thread_id = 't-idle-with-summary'").run(oldTenDaysIso, oldTenDaysIso);

    const pruneRes = db.pruneStaleBoundConversations(wsHk, 7);
    assert.ok(pruneRes.prunedConversationIds.includes("conv-old-killed"));
    assert.ok(pruneRes.prunedConversationIds.includes("conv-idle-summary"));
    const boundAfter = db.loadRegistry().boundConversations;
    assert.equal(Boolean(boundAfter[coordHk]), true, "Active Coordinator must NEVER be pruned");
    assert.equal(Boolean(boundAfter["conv-hk-working"]), true, "Active working worker must NEVER be pruned");
    assert.equal(Boolean(boundAfter["conv-hk-recent"]), true, "Recent (<7d) resolved worker must NOT be pruned");
    assert.equal(Boolean(boundAfter["conv-old-zombie-waiting"]), true, "Un-killed waiting Swarm worker must NOT be pruned");
    assert.equal(Boolean(boundAfter["conv-old-killed"]), false, "Old killed Swarm worker must be pruned");
    assert.equal(Boolean(boundAfter["conv-idle-summary"]), false, "Old absent-member resolved worker must be pruned");

    // 4. P3-1: events/*.json rotation (>7 days deleted; fresh .json & non-.json preserved)
    const eventsDir = path.join(env.appData, "sidecar_data", "agy-projects", "project_hub", "events");
    fs.mkdirSync(eventsDir, { recursive: true });
    const oldEventPath = path.join(eventsDir, "20261114_old.json");
    const freshEventPath = path.join(eventsDir, "20261214_fresh.json");
    const nonJsonPath = path.join(eventsDir, "keep.txt");
    fs.writeFileSync(oldEventPath, '{"ev":1}', "utf8");
    fs.writeFileSync(freshEventPath, '{"ev":2}', "utf8");
    fs.writeFileSync(nonJsonPath, "keep", "utf8");
    const tenDaysAgoDate = new Date(Date.now() - 10 * 86400 * 1000);
    fs.utimesSync(oldEventPath, tenDaysAgoDate, tenDaysAgoDate);
    fs.utimesSync(nonJsonPath, tenDaysAgoDate, tenDaysAgoDate);

    const evRot = db.pruneStaleSidecarEvents(7);
    assert.equal(evRot.deletedCount, 1);
    assert.equal(fs.existsSync(oldEventPath), false);
    assert.equal(fs.existsSync(freshEventPath), true);
    assert.equal(fs.existsSync(nonJsonPath), true);

    // 4b. Negative tests: symlinked .json file inside events/ and symlinked events/ directory itself are NEVER traversed/deleted
    const outsideEventsDir = path.join(env.tmpRoot, "outside-events-protected");
    fs.mkdirSync(outsideEventsDir, { recursive: true });
    const protectedJson = path.join(outsideEventsDir, "protected_old.json");
    fs.writeFileSync(protectedJson, '{"secret":true}', "utf8");
    fs.utimesSync(protectedJson, tenDaysAgoDate, tenDaysAgoDate);
    const symFileInEvents = path.join(eventsDir, "sym_old.json");
    fs.symlinkSync(protectedJson, symFileInEvents);
    assert.equal(db.pruneStaleSidecarEvents(7, { eventsDir }).deletedCount, 0);
    assert.equal(fs.existsSync(protectedJson), true, "Target of symlinked .json inside events/ must not be deleted");
    assert.equal(fs.lstatSync(symFileInEvents).isSymbolicLink(), true, "Symlink inside events/ must not be unlinked");

    const symEventsDir = path.join(env.tmpRoot, "symlinked-events-dir");
    fs.symlinkSync(outsideEventsDir, symEventsDir);
    assert.equal(db.pruneStaleSidecarEvents(7, { eventsDir: symEventsDir }).deletedCount, 0);
    assert.equal(fs.existsSync(protectedJson), true, "Symlinked events/ directory must never be traversed");

    // 5. P3-1: Canonical dbCache key across symlink/case variants + SQLite WAL TRUNCATE checkpointing & closeAllDbs()
    const symWsAlias = path.join(env.tmpRoot, "sym-hk-alias");
    fs.symlinkSync(db.resolveRealPathWithAncestor(wsHk), symWsAlias);
    assert.equal(db.openProjectDb(symWsAlias), db.openProjectDb(wsHk), "openProjectDb must share canonical cached handle");
    const dbFilePath = path.join(db.getProjectDir(wsHk), "state", "project_index.db");
    const walFilePath = `${dbFilePath}-wal`;
    // Write payload into SQLite so WAL accumulates pages
    db.ingestLibraryItem(wsHk, {
      category: "input",
      filename: "wal-bulk.md",
      content: `# WAL Payload\n${"Line of text to grow WAL pages.\n".repeat(400)}`,
      syncEmbeddings: false
    });
    const chk = db.checkpointAllDbs();
    assert.ok(chk.checkpointedCount >= 1);
    if (fs.existsSync(walFilePath)) {
      assert.equal(fs.statSync(walFilePath).size, 0, "PRAGMA wal_checkpoint(TRUNCATE) must truncate .db-wal to 0 bytes");
    }
    assert.ok(fs.statSync(dbFilePath).size > 4096, "Main .db file must receive checkpointed WAL pages");

    const closed = db.closeAllDbs();
    assert.ok(closed.closedCount >= 1);
    // Subsequent openProjectDb transparently re-opens cleanly
    const reopened = db.openProjectDb(wsHk);
    assert.equal(Number(reopened.prepare("SELECT 1 AS ok").get().ok), 1);
  });
});
