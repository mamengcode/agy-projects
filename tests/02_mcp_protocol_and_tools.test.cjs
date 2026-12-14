"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { createTestEnv } = require("./helpers.cjs");

test("MCP JSON-RPC protocol, tool schemas (GAP-01, GAP-05), and tool round-trips (GAP-04)", async (t) => {
  const env = createTestEnv("agy-t02-");
  t.after(async () => {
    await env.cleanup();
  });

  const wsA = env.makeWorkspace("mcp-a");
  const wsUninit = env.makeWorkspace("mcp-uninit");

  await t.test("initialize, ping, resources/list, prompts/list, unknown method, and tools/list schema completeness", () => {
    const replies = env.callMcp([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/list" },
      { jsonrpc: "2.0", id: 5, method: "prompts/list" },
      { jsonrpc: "2.0", id: 6, method: "nonexistent/method" }
    ]);

    assert.equal(replies.find((r) => r.id === 1).result.serverInfo.name, "agy_projects_mcp");
    assert.deepEqual(replies.find((r) => r.id === 2).result, {});
    assert.deepEqual(replies.find((r) => r.id === 4).result, { resources: [] });
    assert.deepEqual(replies.find((r) => r.id === 5).result, { prompts: [] });
    assert.equal(replies.find((r) => r.id === 6).error.code, -32601);

    const tools = replies.find((r) => r.id === 3).result.tools;
    assert.equal(tools.length, 24);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    // GAP-01 & P0-1 tools present
    for (const reqTool of [
      "claim_hub_dispatch",
      "fail_hub_dispatch",
      "get_dispatch_context",
      "propose_threads",
      "register_thread",
      "unregister_project"
    ]) {
      assert.ok(byName.has(reqTool), `missing tool ${reqTool}`);
    }

    // GAP-05 & GAP-14 fields in update_project_settings & upsert_schedule
    const upsProps = byName.get("update_project_settings").inputSchema.properties;
    assert.equal(upsProps.maxIndexChars.type, "number");
    assert.deepEqual(upsProps.executionEngine.enum, ["swarm", "headless", "subagent"]);
    assert.equal(upsProps.autoSpawnSwarmMonitor.type, "boolean");
    assert.equal(upsProps.dispatchClaimTtlSeconds.type, "number");
    assert.equal(upsProps.dispatchMatchTtlSeconds.type, "number");
    assert.ok(upsProps.defaultWorkspaceMode.enum.includes("worktree"));

    const usProps = byName.get("upsert_schedule").inputSchema.properties;
    assert.ok(usProps.workspaceMode.enum.includes("worktree"));

    // GAP-05 & P1-3 fields in ingest_library_item
    const iliProps = byName.get("ingest_library_item").inputSchema.properties;
    assert.equal(iliProps.allowLargeLocal.type, "boolean");
    assert.equal(iliProps.syncEmbeddings.type, "boolean");
    assert.equal(iliProps.overwriteExisting.type, "boolean");
    assert.ok(iliProps.sourceType.enum.includes("coordinator_artifact"));

    // Coordinator auto-spawn flags in create_project
    const cpSchema = byName.get("create_project").inputSchema;
    assert.deepEqual(cpSchema.required, ["name", "workspacePath"]);
    assert.equal(cpSchema.properties.autoStartCoordinator.type, "boolean");
    assert.equal(cpSchema.properties.bindCurrentAsCoordinator.type, "boolean");
  });

  await t.test("end-to-end MCP tool calls and GAP-04 explicit uninitialized workspacePath rejection", () => {
    const replies = env.callMcp(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_project",
            arguments: { name: "MCP Proj", workspacePath: wsA, coordinatorConversationId: "coord-mcp" }
          }
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "update_project_settings",
            arguments: {
              workspacePath: wsA,
              maxIndexChars: 9000,
              executionEngine: "swarm",
              autoSpawnSwarmMonitor: true,
              dispatchClaimTtlSeconds: 420,
              dispatchMatchTtlSeconds: 210
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "save_wrapup_checkpoint",
            arguments: {
              workspacePath: wsA,
              currentFocus: "Testing MCP",
              completedWork: ["Init"],
              nextSteps: ["Verify"]
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "upsert_memory",
            arguments: {
              workspacePath: wsA,
              topicSlug: "arch-notes",
              title: "Architecture",
              markdownBody: "SQLite WAL is used for state.",
              indexSummaryLine: "SQLite WAL state"
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "ingest_library_item",
            arguments: {
              workspacePath: wsA,
              category: "output",
              sourceType: "coordinator_artifact",
              filename: "design.md",
              content: "# Design\nHybrid retrieval fuses dense and BM25 rankings.\n",
              allowLargeLocal: true,
              syncEmbeddings: false
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "upsert_schedule",
            arguments: {
              workspacePath: wsA,
              name: "Nightly",
              cronExpr: "0 2 * * *",
              prompt: "Run checks",
              targetRole: "verifier"
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "get_project_overview", arguments: { workspacePath: wsA } }
        },
        // Explicit uninitialized workspacePath must fail even with ANTIGRAVITY_CONVERSATION_ID bound to wsA
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "upsert_memory",
            arguments: {
              workspacePath: wsUninit,
              topicSlug: "should-not-leak",
              title: "Leak",
              markdownBody: "bad",
              indexSummaryLine: "bad"
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "get_project_overview", arguments: { workspacePath: wsUninit } }
        },
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "delete_memory", arguments: { workspacePath: wsA, topicSlug: "arch-notes" } }
        },
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "rollover_coordinator_session",
            arguments: { workspacePath: wsA, newConversationId: "coord-mcp-2", summary: "Rolled over" }
          }
        }
      ],
      { ANTIGRAVITY_CONVERSATION_ID: "coord-mcp" }
    );

    const parseResult = (id) => {
      const r = replies.find((m) => m.id === id).result;
      return { isError: r.isError, data: JSON.parse(r.content[0].text) };
    };

    const r2 = parseResult(2);
    assert.equal(r2.isError, false);
    assert.equal(r2.data.config.memory.maxIndexChars, 9000);
    assert.equal(r2.data.config.orchestration.autoSpawnSwarmMonitor, true);
    assert.equal(r2.data.config.orchestration.dispatchClaimTtlSeconds, 420);

    const r3 = parseResult(3);
    assert.equal(r3.isError, false);
    assert.equal(r3.data.saved, true);
    assert.equal(fs.existsSync(r3.data.wrapupPath), true);

    const r5 = parseResult(5);
    assert.equal(r5.isError, false);
    assert.equal(r5.data.item.source_type, "coordinator_artifact");

    const r7 = parseResult(7);
    assert.equal(r7.isError, false);
    assert.equal(r7.data.initialized, true);
    assert.ok(r7.data.sidecarPill.includes("sidecar://agy-projects/project_hub/ui.html"));

    const r8 = parseResult(8);
    assert.equal(r8.isError, true);
    assert.match(r8.data.error, /not an initialized AGY Project/i);
    assert.equal(fs.existsSync(path.join(wsA, ".agy-project", "memory", "topics", "should-not-leak.md")), false);

    const r9 = parseResult(9);
    assert.equal(r9.isError, true);
    assert.match(r9.data.error, /not an initialized AGY Project/i);

    const r10 = parseResult(10);
    assert.equal(r10.isError, false);
    assert.equal(fs.existsSync(path.join(wsA, ".agy-project", "memory", "topics", "arch-notes.md")), false);

    const r11 = parseResult(11);
    assert.equal(r11.isError, false);
    assert.equal(r11.data.rolledOver, true);
    assert.equal(r11.data.coordinatorConversationId, "coord-mcp-2");

    // GAP-20: verify both sidecar pills on create_project, select_project, get_project_overview, rollover_coordinator_session
    const r1 = parseResult(1);
    assert.equal(r1.isError, false);
    const selReply = env.callMcp([
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "select_project", arguments: { workspacePath: wsA } }
      }
    ]);
    const r12Raw = selReply.find((m) => m.id === 12).result;
    const r12 = { isError: r12Raw.isError, data: JSON.parse(r12Raw.content[0].text) };
    assert.equal(r12.isError, false);

    const hubPill = "[Project Hub](sidecar://agy-projects/project_hub/ui.html)";
    const swarmPill = "[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)";
    for (const [label, resObj] of [
      ["create_project", r1.data],
      ["select_project", r12.data],
      ["get_project_overview", r7.data],
      ["rollover_coordinator_session", r11.data]
    ]) {
      assert.equal(resObj.sidecarPill, hubPill, `${label} missing sidecarPill`);
      assert.equal(resObj.swarmPill, swarmPill, `${label} missing swarmPill`);
      assert.deepEqual(resObj.sidecarPills, [hubPill, swarmPill], `${label} missing sidecarPills`);
    }

    // GAP-21: resources/list and resources/read match advertised capabilities
    const resReplies = env.callMcp([
      { jsonrpc: "2.0", id: 20, method: "resources/list", params: {} },
      { jsonrpc: "2.0", id: 21, method: "resources/read", params: { uri: "agy-project://active/memory" } },
      { jsonrpc: "2.0", id: 22, method: "resources/read", params: { uri: "agy-project://active/overview" } },
      { jsonrpc: "2.0", id: 23, method: "resources/read", params: { uri: "agy-project://active/unknown" } },
      { jsonrpc: "2.0", id: 24, method: "resources/read", params: {} }
    ]);
    const listRes = resReplies.find((m) => m.id === 20).result;
    assert.ok(Array.isArray(listRes.resources) && listRes.resources.length === 2);
    assert.ok(listRes.resources.some((r) => r.uri === "agy-project://active/memory"));
    assert.ok(listRes.resources.some((r) => r.uri === "agy-project://active/overview"));

    const memRead = resReplies.find((m) => m.id === 21).result;
    assert.equal(memRead.contents[0].uri, "agy-project://active/memory");
    assert.equal(memRead.contents[0].mimeType, "text/markdown");
    assert.equal(typeof memRead.contents[0].text, "string");

    const ovRead = resReplies.find((m) => m.id === 22).result;
    assert.equal(ovRead.contents[0].uri, "agy-project://active/overview");
    assert.equal(ovRead.contents[0].mimeType, "application/json");
    const parsedOv = JSON.parse(ovRead.contents[0].text);
    assert.equal(parsedOv.initialized, true);

    assert.equal(resReplies.find((m) => m.id === 23).error.code, -32602);
    assert.equal(resReplies.find((m) => m.id === 24).error.code, -32602);
  });

  await t.test("create_project sequential JSON-RPC ordering under stdin EOF, offline unavailable, and direct agentapi fallback", () => {
    const db = require("../server/db.cjs");
    env.applyProcessEnv();

    // 1. Offline graceful fallback ("unavailable") when neither daemon nor LS/agentapi env is available
    const wsOffline = env.makeWorkspace("mcp-offline");
    const offlineReplies = env.callMcp(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "create_project", arguments: { name: "Offline Proj", workspacePath: wsOffline } }
        }
      ],
      { ANTIGRAVITY_AGENTAPI_EXE: "", ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" }
    );
    const offRes = JSON.parse(offlineReplies[0].result.content[0].text);
    assert.equal(offlineReplies[0].result.isError, false);
    assert.equal(offRes.coordinatorSpawned, false);
    assert.equal(offRes.coordinatorStatus, "unavailable");
    assert.equal(offRes.coordinatorConversationId, null);
    assert.equal(db.hasProjectInitialized(wsOffline), true);

    // 2. Direct agentapi fallback preserves ANTIGRAVITY_PROJECT_ID and serializes batched RPCs under stdin EOF
    const logPath = path.join(env.tmpRoot, "mcp-agentapi-log.jsonl");
    const counterPath = path.join(env.tmpRoot, "mcp-agentapi-counter.txt");
    const slowFakeAgent = env.createFakeAgentApi(`#!/usr/bin/env node
const fs = require("node:fs");
const counterPath = ${JSON.stringify(counterPath)};
const logPath = ${JSON.stringify(logPath)};
let n = 0;
try { n = Number(fs.readFileSync(counterPath, "utf8")) || 0; } catch {}
n += 1;
fs.writeFileSync(counterPath, String(n), "utf8");
const convId = "conv-mcp-direct-" + n;
fs.appendFileSync(logPath, JSON.stringify({ args: process.argv.slice(2), envPid: process.env.ANTIGRAVITY_PROJECT_ID || null, convId }) + "\\n", "utf8");
setTimeout(() => {
  console.log(JSON.stringify({ ok: true, conversationId: convId, cwd: process.cwd() }));
}, 100);
`);

    const wsBatch = env.makeWorkspace("mcp-batch-seq");
    const batchReplies = env.callMcp(
      [
        {
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: { name: "create_project", arguments: { name: "Batch Seq", workspacePath: wsBatch } }
        },
        {
          jsonrpc: "2.0",
          id: 102,
          method: "tools/call",
          params: { name: "update_project_settings", arguments: { workspacePath: wsBatch, goal: "Updated Sequentially" } }
        },
        {
          jsonrpc: "2.0",
          id: 103,
          method: "tools/call",
          params: { name: "get_project_overview", arguments: { workspacePath: wsBatch } }
        },
        {
          jsonrpc: "2.0",
          id: 104,
          method: "tools/call",
          params: { name: "rollover_coordinator_session", arguments: { workspacePath: wsBatch, newConversationId: "conv-mcp-roll-2", summary: "Done" } }
        }
      ],
      {
        ANTIGRAVITY_AGENTAPI_EXE: slowFakeAgent,
        ANTIGRAVITY_PROJECT_ID: "host-proj-direct-1"
      }
    );
    assert.deepEqual(
      batchReplies.map((r) => r.id),
      [101, 102, 103, 104],
      "Batched JSON-RPC replies must be emitted in strict sequential order"
    );
    const b1 = JSON.parse(batchReplies[0].result.content[0].text);
    const b3 = JSON.parse(batchReplies[2].result.content[0].text);
    const b4 = JSON.parse(batchReplies[3].result.content[0].text);
    assert.equal(batchReplies[0].result.isError, false);
    assert.equal(b1.coordinatorSpawned, true);
    assert.equal(b1.coordinatorStatus, "spawned");
    assert.equal(b1.coordinatorConversationId, "conv-mcp-direct-1");
    assert.equal(b3.config.goal, "Updated Sequentially");
    assert.equal(b3.config.coordinatorConversationId, "conv-mcp-direct-1");
    assert.equal(b4.rolledOver, true);
    assert.equal(b4.coordinatorConversationId, "conv-mcp-roll-2");

    const agentLogs = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(agentLogs.length, 1);
    assert.equal(agentLogs[0].envPid, "host-proj-direct-1");

    // 3. Opt-in bindCurrentAsCoordinator, autoStartCoordinator: false, invalid ID, and partial-init Refinement #2
    const wsBindCurr = env.makeWorkspace("mcp-bind-curr");
    const bindReplies = env.callMcp(
      [
        {
          jsonrpc: "2.0",
          id: 201,
          method: "tools/call",
          params: { name: "create_project", arguments: { name: "Bind Curr", workspacePath: wsBindCurr, bindCurrentAsCoordinator: true } }
        }
      ],
      { ANTIGRAVITY_AGENTAPI_EXE: slowFakeAgent, ANTIGRAVITY_CONVERSATION_ID: "chat-curr-1" }
    );
    const bindRes = JSON.parse(bindReplies[0].result.content[0].text);
    assert.equal(bindRes.coordinatorConversationId, "chat-curr-1");
    assert.equal(bindRes.coordinatorSpawned, false);
    assert.equal(bindRes.coordinatorStatus, "bound_explicit");

    const wsOptOut = env.makeWorkspace("mcp-opt-out");
    const optOutReplies = env.callMcp(
      [
        {
          jsonrpc: "2.0",
          id: 202,
          method: "tools/call",
          params: { name: "create_project", arguments: { name: "Opt Out", workspacePath: wsOptOut, autoStartCoordinator: false } }
        }
      ],
      { ANTIGRAVITY_AGENTAPI_EXE: slowFakeAgent }
    );
    const optOutRes = JSON.parse(optOutReplies[0].result.content[0].text);
    assert.equal(optOutRes.coordinatorConversationId, null);
    assert.equal(optOutRes.coordinatorSpawned, false);
    assert.equal(optOutRes.coordinatorStatus, "skipped");

    const wsBadId = env.makeWorkspace("mcp-bad-id");
    const badIdReplies = env.callMcp([
      {
        jsonrpc: "2.0",
        id: 203,
        method: "tools/call",
        params: { name: "create_project", arguments: { name: "Bad ID", workspacePath: wsBadId, coordinatorConversationId: "bad id!" } }
      }
    ]);
    assert.equal(badIdReplies[0].result.isError, true);
    assert.equal(fs.existsSync(path.join(wsBadId, ".agy-project", "state", "coordinator_spawn.lock")), false);

    // Neither bindCurrent, autoStartCoordinator: false, nor bad ID called agentapi
    assert.equal(fs.readFileSync(logPath, "utf8").trim().split("\n").length, 1);

    // Refinement #2: partial-init config.json-only reports already_bound, and explicit override reports bound_explicit
    const wsPartial = env.makeWorkspace("mcp-partial-init");
    fs.mkdirSync(path.join(wsPartial, ".agy-project"), { recursive: true });
    fs.writeFileSync(
      path.join(wsPartial, ".agy-project", "config.json"),
      JSON.stringify({ projectId: "p-partial-mcp", name: "Partial MCP", coordinatorConversationId: "conv-partial-mcp", status: "active" }),
      "utf8"
    );
    const partialRes1 = JSON.parse(
      env.callMcp([
        { jsonrpc: "2.0", id: 204, method: "tools/call", params: { name: "create_project", arguments: { name: "Partial MCP", workspacePath: wsPartial } } }
      ])[0].result.content[0].text
    );
    assert.equal(partialRes1.coordinatorAlreadyBound, true);
    assert.equal(partialRes1.coordinatorStatus, "already_bound");
    assert.equal(partialRes1.coordinatorConversationId, "conv-partial-mcp");

    const partialRes2 = JSON.parse(
      env.callMcp([
        {
          jsonrpc: "2.0",
          id: 205,
          method: "tools/call",
          params: {
            name: "create_project",
            arguments: { name: "Partial MCP", workspacePath: wsPartial, coordinatorConversationId: "conv-override-mcp" }
          }
        }
      ])[0].result.content[0].text
    );
    assert.equal(partialRes2.coordinatorStatus, "bound_explicit");
    assert.equal(partialRes2.coordinatorConversationId, "conv-override-mcp");
  });

  await t.test("create_project daemon-first routing, stale server_info.json fallthrough, and no duplicate spawn on 502/ETIMEDOUT", async () => {
    const subEnv = createTestEnv("agy-t02-daemon-");
    try {
      const daemonCounterPath = path.join(subEnv.tmpRoot, "daemon-counter.txt");
      const daemonFakeAgent = subEnv.createFakeAgentApi(`#!/usr/bin/env node
const fs = require("node:fs");
const p = ${JSON.stringify(daemonCounterPath)};
let n = 0;
try { n = Number(fs.readFileSync(p, "utf8")) || 0; } catch {}
n += 1;
fs.writeFileSync(p, String(n), "utf8");
console.log(JSON.stringify({ ok: true, conversationId: "conv-daemon-" + n, cwd: process.cwd() }));
`);
      const daemon = await subEnv.startDaemon({ ANTIGRAVITY_AGENTAPI_EXE: daemonFakeAgent });

      try {
        // 1. Daemon-first routing when MCP has no ANTIGRAVITY_AGENTAPI_EXE
        const wsViaDaemon = subEnv.makeWorkspace("mcp-via-daemon");
        const rDaemon = subEnv.callMcp(
          [
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "create_project", arguments: { name: "Via Daemon", workspacePath: wsViaDaemon } }
            }
          ],
          { ANTIGRAVITY_AGENTAPI_EXE: "", ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" }
        );
        const dRes = JSON.parse(rDaemon[0].result.content[0].text);
        assert.equal(rDaemon[0].result.isError, false);
        assert.equal(dRes.coordinatorSpawned, true);
        assert.equal(dRes.coordinatorStatus, "spawned");
        assert.equal(dRes.coordinatorConversationId, "conv-daemon-1");

        // 2. Stale candidate 1 (dead/closed server_info.json) falls through to live candidate 2
        const primaryInfoPath = path.join(subEnv.sharedData, "server_info.json");
        const liveInfoRaw = fs.readFileSync(primaryInfoPath, "utf8");
        const secondaryDir = path.join(subEnv.appData, "sidecar_data", "agy-projects", "project_hub", "data");
        fs.mkdirSync(secondaryDir, { recursive: true });
        fs.writeFileSync(path.join(secondaryDir, "server_info.json"), liveInfoRaw, "utf8");
        // Write stale/dead candidate 1 with closed port and non-existent PID
        fs.writeFileSync(
          primaryInfoPath,
          JSON.stringify({ host: "127.0.0.1", port: 1, token: "stale", pid: 999999 }),
          "utf8"
        );
        const wsFallthrough = subEnv.makeWorkspace("mcp-stale-fallthrough");
        const rFall = subEnv.callMcp(
          [
            {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "create_project", arguments: { name: "Stale Fallthrough", workspacePath: wsFallthrough } }
            }
          ],
          { ANTIGRAVITY_AGENTAPI_EXE: "", ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" }
        );
        const fallRes = JSON.parse(rFall[0].result.content[0].text);
        assert.equal(fallRes.coordinatorSpawned, true);
        assert.equal(fallRes.coordinatorConversationId, "conv-daemon-2");
      } finally {
        await daemon.stop();
      }

      // 3. Reachable daemon returning 502 (AGY_AGENTAPI_TIMEOUT_MS=350) must NOT fall back to duplicate spawn in MCP
      const sleepFakePath = path.join(subEnv.tmpRoot, "sleep-agentapi");
      fs.writeFileSync(
        sleepFakePath,
        "#!/usr/bin/env node\nsetTimeout(() => console.log(JSON.stringify({ ok: true, conversationId: 'conv-late' })), 2500);\n",
        { mode: 0o755 }
      );
      const mcpCallsPath = path.join(subEnv.tmpRoot, "mcp-dup-calls.txt");
      const mcpDupAgentPath = path.join(subEnv.tmpRoot, "mcp-dup-agentapi");
      fs.writeFileSync(
        mcpDupAgentPath,
        `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(mcpCallsPath)}, "called\\n");\nconsole.log(JSON.stringify({ ok: true, conversationId: "conv-dup" }));\n`,
        { mode: 0o755 }
      );
      const daemon502 = await subEnv.startDaemon({
        ANTIGRAVITY_AGENTAPI_EXE: sleepFakePath,
        AGY_AGENTAPI_TIMEOUT_MS: "350"
      });
      try {
        const ws502 = subEnv.makeWorkspace("mcp-daemon-502");
        const r502 = subEnv.callMcp(
          [
            {
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "create_project", arguments: { name: "Daemon 502", workspacePath: ws502 } }
            }
          ],
          { ANTIGRAVITY_AGENTAPI_EXE: mcpDupAgentPath }
        );
        const res502 = JSON.parse(r502[0].result.content[0].text);
        assert.equal(r502[0].result.isError, false);
        assert.equal(res502.coordinatorSpawned, false);
        assert.equal(res502.coordinatorStatus, "timed_out");
        assert.equal(res502.timedOut, true);
        assert.equal(fs.existsSync(mcpCallsPath), false, "MCP must NOT fall back to direct spawn when daemon returned 502");
      } finally {
        await daemon502.stop();
      }

      // 4. Raw socket ETIMEDOUT against slow sidecar must NOT fall back to duplicate spawn in MCP
      const slowServer = http.createServer((req, res) => {
        if (req.url === "/api/coordinator/ensure") {
          const tmr = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }
          }, 1800);
          tmr.unref?.();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
      const slowPort = slowServer.address().port;
      fs.writeFileSync(
        path.join(subEnv.sharedData, "server_info.json"),
        JSON.stringify({ host: "127.0.0.1", port: slowPort, token: "mock-tok", pid: process.pid }),
        "utf8"
      );
      try {
        const wsTimeout = subEnv.makeWorkspace("mcp-daemon-etimedout");
        const rTout = subEnv.callMcp(
          [
            {
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: { name: "create_project", arguments: { name: "Daemon Timeout", workspacePath: wsTimeout } }
            }
          ],
          {
            ANTIGRAVITY_AGENTAPI_EXE: mcpDupAgentPath,
            AGY_SIDECAR_ENSURE_TIMEOUT_MS: "350"
          }
        );
        const toutRes = JSON.parse(rTout[0].result.content[0].text);
        assert.equal(rTout[0].result.isError, false);
        assert.equal(toutRes.coordinatorSpawned, false);
        assert.equal(toutRes.coordinatorStatus, "timed_out");
        assert.equal(toutRes.timedOut, true);
        assert.equal(fs.existsSync(mcpCallsPath), false, "MCP must NOT fall back to direct spawn on socket ETIMEDOUT");
      } finally {
        slowServer.closeAllConnections?.();
        await new Promise((resolve) => slowServer.close(resolve));
      }

      // 5. Offline sidecar + ANTIGRAVITY_LS_ADDRESS/CSRF -> direct ConversationService/CreateConversation spawn
      fs.rmSync(path.join(subEnv.sharedData, "server_info.json"), { force: true });
      const { spawn } = require("node:child_process");
      const lsReqs = [];
      const mockLs = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          lsReqs.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: "conv-mcp-ls-svc-1" } }));
        });
      });
      await new Promise((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
      const mockLsPort = mockLs.address().port;
      try {
        const wsDirectSvc = subEnv.makeWorkspace("mcp-direct-convsvc");
        const rDirectSvc = await new Promise((resolve, reject) => {
          const proc = spawn(process.execPath, [path.join(subEnv.REPO_ROOT, "server", "mcp_server.cjs")], {
            env: subEnv.childEnv({
              ANTIGRAVITY_AGENTAPI_EXE: "",
              ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockLsPort}`,
              ANTIGRAVITY_CSRF_TOKEN: "mcp-csrf-tok",
              ANTIGRAVITY_PROJECT_ID: "host-proj-ls-mcp"
            }),
            stdio: ["pipe", "pipe", "pipe"]
          });
          let stdout = "";
          let stderr = "";
          proc.stdout.on("data", (c) => (stdout += c));
          proc.stderr.on("data", (c) => (stderr += c));
          proc.on("error", reject);
          proc.on("close", (code) => {
            if (code !== 0) return reject(new Error(`mcp_server exited ${code}: ${stderr}`));
            resolve(stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)));
          });
          proc.stdin.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 5,
              method: "tools/call",
              params: { name: "create_project", arguments: { name: "MCP Direct Svc", workspacePath: wsDirectSvc } }
            }) + "\n"
          );
        });
        const directSvcRes = JSON.parse(rDirectSvc[0].result.content[0].text);
        assert.equal(rDirectSvc[0].result.isError, false);
        assert.equal(directSvcRes.coordinatorSpawned, true);
        assert.equal(directSvcRes.coordinatorStatus, "spawned");
        assert.equal(directSvcRes.coordinatorConversationId, "conv-mcp-ls-svc-1");
        assert.equal(lsReqs.length, 1);
        assert.equal(lsReqs[0].url, "/product.v1.ConversationService/CreateConversation");
        assert.equal(lsReqs[0].headers["x-antigravity-csrf-token"], "mcp-csrf-tok");
        assert.equal(lsReqs[0].body.projectId, "host-proj-ls-mcp");
      } finally {
        mockLs.closeAllConnections?.();
        await new Promise((resolve) => mockLs.close(resolve));
      }
    } finally {
      await subEnv.cleanup();
    }
  });

  await t.test("P2-1 & P1-3: compact get_project_overview MCP projection and ingest_library_item overwriteExisting", () => {
    const restoreEnv = env.applyProcessEnv();
    try {
      const db = require("../server/db.cjs");
      const wsCompact = env.makeWorkspace("mcp-compact-overview");
    db.createProject({
      name: "Compact Overview Proj",
      workspacePath: wsCompact,
      coordinatorConversationId: "coord-compact-1"
    });

    // Seed 4 large memory topics (~4 KB each)
    for (let i = 1; i <= 4; i++) {
      db.upsertMemoryTopic(wsCompact, {
        topicSlug: `big-topic-${i}`,
        title: `Big Topic ${i}`,
        markdownBody: `Detailed architecture section ${i}.\n\n` + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(75),
        indexSummaryLine: `Summary for topic ${i}`
      });
    }

    // Seed 8 resolved threads with 25 telemetry events each + 2 active threads with 15 telemetry events each
    for (let i = 1; i <= 8; i++) {
      const tid = `t-res-${i}`;
      db.registerThread(wsCompact, {
        threadId: tid,
        title: `Resolved Task ${i}`,
        role: "implementer",
        conversationId: `conv-res-${i}`
      });
      for (let ev = 0; ev < 25; ev++) {
        db.updateThreadState(wsCompact, {
          threadId: tid,
          telemetryEvent: { type: "tool_call", tool: `tool_${ev}` }
        });
      }
      db.updateThreadState(wsCompact, {
        threadId: tid,
        uiBucket: "resolved",
        summary: `Completed resolved task ${i}`
      });
    }
    for (let i = 1; i <= 2; i++) {
      const tid = `t-act-${i}`;
      db.registerThread(wsCompact, {
        threadId: tid,
        title: `Active Task ${i}`,
        description: "X".repeat(1200),
        role: "implementer",
        conversationId: `conv-act-${i}`,
        ownedGlobs: [`src/mod${i}/**`]
      });
      for (let ev = 0; ev < 15; ev++) {
        db.updateThreadState(wsCompact, {
          threadId: tid,
          telemetryEvent: { type: "tool_call", tool: `active_tool_${ev}` }
        });
      }
    }

    // Seed an oversized 6,000-char wrapup_checkpoint.md
    const wrapPath = path.join(db.getProjectDir(wsCompact), "state", "wrapup_checkpoint.md");
    fs.writeFileSync(wrapPath, `# Huge Checkpoint\n\n${"Checkpoint line with details.\n".repeat(220)}`, "utf8");

    // Seed a local file for MCP ingest_library_item update-in-place test
    const localDataPath = path.join(wsCompact, "schools-data.json");
    fs.writeFileSync(localDataPath, JSON.stringify({ version: 1, metric: "alpha" }), "utf8");

    const replies1 = env.callMcp([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_project_overview", arguments: { workspacePath: wsCompact } }
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "ingest_library_item",
          arguments: { workspacePath: wsCompact, category: "input", sourcePath: localDataPath }
        }
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "ingest_library_item",
          arguments: {
            workspacePath: wsCompact,
            category: "output",
            filename: "walkthrough.md",
            content: "# Walkthrough v1\nInitial summary.\n"
          }
        }
      }
    ]);

    const rawOverviewText = replies1.find((r) => r.id === 1).result.content[0].text;
    const mcpOverview = JSON.parse(rawOverviewText);

    // 1. Compact MCP overview assertions + P2-4 coordinatorHealth telemetry
    assert.equal(mcpOverview.initialized, true);
    assert.equal(mcpOverview.compactProjection, true);
    assert.ok(mcpOverview.coordinatorHealth && typeof mcpOverview.coordinatorHealth === "object");
    assert.equal(typeof mcpOverview.coordinatorHealth.compactionWarned, "boolean");
    assert.equal(typeof mcpOverview.coordinatorHealth.invocationCount, "number");
    assert.equal(typeof mcpOverview.coordinatorHealth.memoryStaleDays, "number");
    assert.equal(typeof mcpOverview.coordinatorHealth.wrapupRecommended, "boolean");
    assert.equal(mcpOverview.memory.topicBodiesOmitted, true);
    assert.equal(mcpOverview.memory.topics.length, 4);
    for (const topic of mcpOverview.memory.topics) {
      assert.equal(typeof topic.slug, "string");
      assert.equal(typeof topic.filename, "string");
      assert.equal(typeof topic.title, "string");
      assert.equal(typeof topic.summary, "string");
      assert.ok(topic.byteSize > 3000, "topic metadata must include byteSize");
      assert.equal(typeof topic.updatedAt, "string");
      assert.equal(Object.prototype.hasOwnProperty.call(topic, "content"), false, "compact MCP overview must omit topic markdown content");
    }

    // 2. Active threads retained with compact telemetry; resolved threads capped to 5 without telemetry
    assert.equal(mcpOverview.resolvedThreadCount, 8);
    assert.equal(mcpOverview.resolvedThreadsTruncated, true);
    const mcpResolved = mcpOverview.threads.filter((th) => th.ui_bucket === "resolved");
    const mcpNonResolved = mcpOverview.threads.filter((th) => th.ui_bucket !== "resolved");
    assert.equal(mcpResolved.length, 5, "resolved threads must be capped to latest 5 in compact MCP overview");
    for (const rt of mcpResolved) {
      assert.equal(Object.prototype.hasOwnProperty.call(rt, "live_telemetry"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(rt, "live_telemetry_json"), false);
    }
    const mcpActive = mcpNonResolved.filter((th) => th.thread_id.startsWith("t-act-"));
    assert.equal(mcpActive.length, 2);
    for (const at of mcpActive) {
      assert.equal(at.live_telemetry.length, 3, "active thread telemetry capped to latest 3");
      assert.equal(at.telemetryCount, 15);
      assert.equal(Object.prototype.hasOwnProperty.call(at, "live_telemetry_json"), false);
      assert.ok(at.description.length <= 241);
    }

    // 3. Wrap-up checkpoint truncated cleanly with metadata and stays well within Antigravity's 10 KB inline MCP limit
    assert.equal(mcpOverview.wrapupCheckpointMeta.truncated, true);
    assert.ok(mcpOverview.wrapupCheckpointMeta.byteSize > 5000);
    assert.ok(mcpOverview.wrapupCheckpoint.length < 900);

    // 4. Full UI snapshot (buildFullWorkspaceSnapshot without compactMcp) preserves full topic bodies & all threads
    const fullUiSnap = db.buildFullWorkspaceSnapshot(wsCompact);
    const compactBytes = Buffer.byteLength(rawOverviewText, "utf8");
    const fullBytes = Buffer.byteLength(JSON.stringify(fullUiSnap, null, 2), "utf8");
    assert.ok(compactBytes < 10240, `Compact MCP overview must stay <10 KB inline limit (got ${compactBytes} bytes)`);
    assert.ok(compactBytes < fullBytes * 0.35, `Compact MCP overview (${compactBytes}B) should be <35% of full snapshot (${fullBytes}B)`);
    assert.equal(fullUiSnap.compactProjection, undefined);
    assert.ok(fullUiSnap.memory.topics.every((tp) => typeof tp.content === "string" && tp.content.length > 3000));
    assert.equal(fullUiSnap.threads.filter((th) => th.ui_bucket === "resolved").length, 8);
    assert.ok(fullUiSnap.wrapupCheckpoint.length > 5000);

    // 5. Modify localDataPath and re-ingest via MCP (default update-in-place) + inline overwriteExisting: true
    const ing1 = JSON.parse(replies1.find((r) => r.id === 2).result.content[0].text);
    const walk1 = JSON.parse(replies1.find((r) => r.id === 3).result.content[0].text);
    fs.writeFileSync(localDataPath, JSON.stringify({ version: 2, metric: "beta" }), "utf8");

    const replies2 = env.callMcp([
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "ingest_library_item",
          arguments: { workspacePath: wsCompact, category: "input", sourcePath: localDataPath }
        }
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "ingest_library_item",
          arguments: {
            workspacePath: wsCompact,
            category: "output",
            filename: "walkthrough.md",
            content: "# Walkthrough v2\nUpdated summary in place.\n",
            overwriteExisting: true
          }
        }
      }
    ]);
    const ing2 = JSON.parse(replies2.find((r) => r.id === 4).result.content[0].text);
    const walk2 = JSON.parse(replies2.find((r) => r.id === 5).result.content[0].text);
    assert.equal(ing2.item.item_id, ing1.item.item_id);
    assert.equal(ing2.item.rel_path, ing1.item.rel_path);
    assert.notEqual(ing2.item.sha256, ing1.item.sha256);
    assert.equal(walk2.item.item_id, walk1.item.item_id);
    assert.equal(walk2.item.rel_path, "library/outputs/walkthrough.md");
    } finally {
      restoreEnv();
    }
  });
});
