"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createTestEnv } = require("./helpers.cjs");

test("Hook router guards (AT-01..AT-05, SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop)", async (t) => {
  const env = createTestEnv("agy-t04-");
  env.applyProcessEnv();
  const db = require("../server/db.cjs");

  t.after(async () => {
    await env.cleanup();
  });

  const ws = env.makeWorkspace("hooks-ws");
  const coordId = "coord-hooks-1";
  db.createProject({
    name: "Hooks Project",
    workspacePath: ws,
    goal: "Verify hooks",
    instructions: "Always run tests.",
    coordinatorConversationId: coordId
  });
  db.updateProjectSettings(ws, {
    maxConcurrentThreads: 10,
    models: { defaultThreadModel: "claude-opus-5-5-medium", roleOverrides: { implementer: "gemini-4-hydrogen-high" } },
    environment: { networkPolicy: "deny" }
  });

  await t.test("AT-01: unbound conversation takes zero-SQLite fast path", () => {
    const pre = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: "unbound-conv-999",
      workspacePaths: [ws],
      toolCall: { name: "write_file", args: { Path: path.join(ws, "a.txt") } }
    });
    assert.equal(pre.decision, "allow");

    const preInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: "unbound-conv-999",
      workspacePaths: [ws]
    });
    assert.deepEqual(preInv, {});
  });

  await t.test("SessionStart & PreInvocation inject active project context and delta updates", () => {
    const start = env.callHook({
      hookEventName: "SessionStart",
      conversationId: coordId,
      workspacePaths: [ws]
    });
    assert.ok(Array.isArray(start.injectSteps) && start.injectSteps.length > 0);
    const msg = start.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes("AGY PROJECT ACTIVE"));
    assert.ok(msg.includes("Always run tests."));

    // Second PreInvocation with no changes injects nothing
    const idleInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordId,
      workspacePaths: [ws]
    });
    assert.deepEqual(idleInv, {});

    // Updating instructions triggers delta injection
    db.updateProjectSettings(ws, { instructions: "Updated standing instruction." });
    const deltaInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordId,
      workspacePaths: [ws]
    });
    assert.ok(Array.isArray(deltaInv.injectSteps) && deltaInv.injectSteps.length > 0);
    assert.ok(deltaInv.injectSteps[0].systemMessage.systemMessage.includes("Updated standing instruction."));
  });

  await t.test("PreToolUse enforces networkPolicy=deny, explorer read-only, ownedGlobs, and Swarm model precedence", () => {
    // Network deny on outbound shell network commands (curl / wget)
    const curlDeny = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "run_command", args: { CommandLine: "curl https://example.com" } }
    });
    assert.equal(curlDeny.decision, "deny");
    assert.match(curlDeny.reason, /networkPolicy='deny'/);

    const wgetDeny = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "run_command", args: { CommandLine: "wget https://example.com/file" } }
    });
    assert.equal(wgetDeny.decision, "deny");

    // Swarm add model precedence (explorer -> defaultThreadModel, implementer -> roleOverride)
    const expAdd = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "swarm", args: { action: "add", name: "expl-scan", brief: "Explore files." } }
    });
    assert.equal(expAdd.decision, "allow");
    assert.equal(expAdd.overwrite.model, "claude-opus-5-5-medium");

    const implAdd = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "swarm", args: { action: "add", name: "impl-core", brief: "Implement feature." } }
    });
    assert.equal(implAdd.decision, "allow");
    assert.equal(implAdd.overwrite.model, "gemini-4-hydrogen-high");

    // Coordinator Separation Guard blocks direct source file edits by coordinator
    const coordWrite = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "write_file", args: { Path: path.join(ws, "src", "app.js"), Content: "x" } }
    });
    assert.equal(coordWrite.decision, "deny");
    assert.match(coordWrite.reason, /Coordinator Separation Guard/);

    // Explorer worker blocked from mutating git commands
    db.registerThread(ws, {
      role: "explorer",
      title: "Readonly Explorer",
      conversationId: "worker-expl-1"
    });
    const explGitMutate = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: "worker-expl-1",
      workspacePaths: [ws],
      toolCall: { name: "run_command", args: { CommandLine: "git commit -m nope" } }
    });
    assert.equal(explGitMutate.decision, "deny");
    assert.match(explGitMutate.reason, /Read-Only Role Guard/);

    // Shared-workspace implementer worker with ownedGlobs blocked outside globs, allowed inside globs
    db.registerThread(ws, {
      role: "implementer",
      title: "Scoped Impl",
      conversationId: "worker-impl-1",
      workspaceMode: "inherit",
      ownedGlobs: ["src/auth/**"]
    });
    const outOfBounds = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: "worker-impl-1",
      workspacePaths: [ws],
      toolCall: { name: "write_file", args: { Path: path.join(ws, "src", "billing", "charge.js"), Content: "x" } }
    });
    assert.equal(outOfBounds.decision, "deny");

    const inBounds = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: "worker-impl-1",
      workspacePaths: [ws],
      toolCall: { name: "write_file", args: { Path: path.join(ws, "src", "auth", "login.js"), Content: "x" } }
    });
    assert.equal(inBounds.decision, "allow");
  });

  await t.test("PostToolUse swarm add matches dispatch and Stop hook runs cleanly", () => {
    const [prop] = db.proposeThreads(ws, [{ title: "Dispatch Match", description: "work", role: "implementer" }]);
    const disp = db.createHubDispatch(ws, {
      threadId: prop.thread_id,
      action: "start",
      targetMemberName: "impl-match",
      payload: { role: "implementer", title: prop.title, prompt: "work" }
    });
    const claimed = db.claimHubDispatch(ws, disp.dispatchId, disp.nonce);

    const post = env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "swarm", args: claimed.addArgs },
      toolResult: { ok: true }
    });
    assert.ok(typeof post === "object");
    const row = db.openProjectDb(ws).prepare("SELECT * FROM hub_dispatches WHERE dispatch_id = ?").get(disp.dispatchId);
    assert.equal(row.status, "matched");

    const stopOut = env.callHook({
      hookEventName: "Stop",
      conversationId: "worker-impl-1",
      workspacePaths: [ws]
    });
    assert.equal(stopOut.decision, "allow");
  });

  await t.test("GAP-10: PostToolUse swarm add does not hijack sibling worker rows", () => {
    const sql = db.openProjectDb(ws);
    const swarmDir = path.join(env.appData, "brain", coordId, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });

    // Existing sibling impl-auth already finished (ready_for_review)
    const oldThread = db.registerThread(ws, {
      role: "implementer",
      title: "Old Auth",
      conversationId: "conv-auth-old",
      swarmMemberName: "impl-auth",
      executionBackend: "swarm",
      swarmOriginCoordinatorId: coordId
    });
    db.updateThreadState(ws, { threadId: oldThread.thread_id, uiBucket: "ready_for_review", summary: "Old done" });

    // New sibling impl-auth-2 proposed + claimed
    const [newProp] = db.proposeThreads(ws, [{ title: "New Auth 2", description: "v2", role: "implementer" }]);
    const newDisp = db.createHubDispatch(ws, {
      threadId: newProp.thread_id,
      action: "start",
      targetMemberName: "impl-auth-2",
      payload: { role: "implementer", title: "New Auth 2", prompt: "v2" }
    });
    const claimedNew = db.claimHubDispatch(ws, newDisp.dispatchId, newDisp.nonce);

    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "impl-auth": { role: "worker", conversation_id: "conv-auth-old", phase: "WAITING" },
          "impl-auth-2": { role: "worker", conversation_id: "conv-auth-new", phase: "WORKING" }
        }
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, "board.jsonl"),
      JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", text: "@impl-auth legacy brief" }) + "\n"
    );

    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "swarm", args: { action: "add", name: "impl-auth-2", brief: claimedNew.addArgs.brief } }
    });

    const oldRow = sql.prepare("SELECT * FROM threads WHERE thread_id = ?").get(oldThread.thread_id);
    const newRow = sql.prepare("SELECT * FROM threads WHERE thread_id = ?").get(newProp.thread_id);
    const dispRow = sql.prepare("SELECT * FROM hub_dispatches WHERE dispatch_id = ?").get(newDisp.dispatchId);

    assert.equal(oldRow.ui_bucket, "ready_for_review");
    assert.equal(oldRow.conversation_id, "conv-auth-old");
    assert.equal(oldRow.swarm_member_name, "impl-auth");
    assert.equal(newRow.swarm_member_name, "impl-auth-2");
    assert.equal(newRow.conversation_id, "conv-auth-new");
    assert.equal(newRow.ui_bucket, "working");
    assert.equal(dispRow.status, "matched");
    assert.equal(dispRow.target_member_name, "impl-auth-2");

    // Reverse: adding exact "impl-auth" must not touch "impl-auth-2"
    db.updateThreadState(ws, { threadId: newProp.thread_id, uiBucket: "ready_for_review", summary: "New done" });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "swarm", args: { action: "add", name: "impl-auth", brief: "re-add exact base" } }
    });
    const newRowAfter = sql.prepare("SELECT * FROM threads WHERE thread_id = ?").get(newProp.thread_id);
    assert.equal(newRowAfter.ui_bucket, "ready_for_review");
    assert.equal(newRowAfter.conversation_id, "conv-auth-new");
  });

  await t.test("GAP-11: Stop hook enforces post_message/swarm_wait even after plain-text transcript flush", () => {
    const sql = db.openProjectDb(ws);
    const swarmDir = path.join(env.appData, "brain", coordId, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });

    const stopConv = "conv-swarm-stop-1";
    const stopThread = db.registerThread(ws, {
      role: "implementer",
      title: "Stop Guard Worker",
      conversationId: stopConv,
      swarmMemberName: "impl-stop",
      executionBackend: "swarm",
      swarmOriginCoordinatorId: coordId
    });
    sql.prepare("UPDATE threads SET swarm_handled_seq = 1 WHERE thread_id = ?").run(stopThread.thread_id);

    // Flush a plain-text PLANNER_RESPONSE (no tool_calls) into transcript.jsonl so deriveSingleMemberState returns "waiting"
    const trDir = path.join(env.appData, "brain", stopConv, ".system_generated", "logs");
    fs.mkdirSync(trDir, { recursive: true });
    fs.writeFileSync(
      path.join(trDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [], content: "Finished without calling post_message!" }) + "\n"
    );

    const membersPath = path.join(swarmDir, "members.json");
    const boardPath = path.join(swarmDir, "board.jsonl");
    fs.writeFileSync(
      membersPath,
      JSON.stringify({ members: { "impl-stop": { role: "worker", conversation_id: stopConv, phase: "WAITING" } } })
    );
    fs.writeFileSync(
      boardPath,
      JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", text: "@impl-stop do work" }) + "\n"
    );

    // 1. No completion post on board.jsonl -> Stop MUST return continue (not bypassed by plain-text waiting state)
    const stopDeny = env.callHook({
      hookEventName: "Stop",
      conversationId: stopConv,
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(stopDeny.decision, "continue");
    assert.match(stopDeny.reason, /post_message.*swarm_wait/i);

    // 2. Worker posts @coordinator [done] on board.jsonl -> Stop allows
    fs.appendFileSync(
      boardPath,
      JSON.stringify({ seq: 2, agent: "impl-stop", text: "@coordinator [done] completed task" }) + "\n"
    );
    const stopAllow = env.callHook({
      hookEventName: "Stop",
      conversationId: stopConv,
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(stopAllow.decision, "allow");

    // 3. Coordinator steers on Turn 2 (seq 3) and worker exits plain-text without new post -> Stop returns continue again
    fs.appendFileSync(
      boardPath,
      JSON.stringify({ seq: 3, agent: "coordinator", text: "@impl-stop fix follow-up issue" }) + "\n"
    );
    const stopTurn2 = env.callHook({
      hookEventName: "Stop",
      conversationId: stopConv,
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(stopTurn2.decision, "continue");

    // 4. Killed worker -> Stop allows
    fs.writeFileSync(
      membersPath,
      JSON.stringify({ members: { "impl-stop": { role: "worker", conversation_id: stopConv, killed: true, phase: "KILLED" } } })
    );
    const stopKilled = env.callHook({
      hookEventName: "Stop",
      conversationId: stopConv,
      workspacePaths: [ws],
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(stopKilled.decision, "allow");
  });

  await t.test("GAP-19: hooks.json matches edit_file and PostToolUse auto-ingests via TargetFile with telemetry", () => {
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(env.REPO_ROOT, "hooks.json"), "utf8"));
    const postMatcher = hooksCfg["agy-projects-lifecycle"].PostToolUse[0].matcher;
    assert.ok(postMatcher.split("|").includes("edit_file"), `edit_file missing from PostToolUse matcher: ${postMatcher}`);

    const outputsDir = path.join(ws, ".agy-project", "library", "outputs");
    fs.mkdirSync(outputsDir, { recursive: true });
    const reportPath = path.join(outputsDir, "edited-deliverable.md");
    fs.writeFileSync(reportPath, "# Edited Report\nDeliverable updated via edit_file.\n");

    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: "worker-impl-1",
      workspacePaths: [ws],
      toolCall: { name: "edit_file", args: { TargetFile: reportPath } },
      toolResponse: { ok: true }
    });

    const sql = db.openProjectDb(ws);
    const libItem = sql.prepare("SELECT * FROM library_items WHERE rel_path = ?").get("library/outputs/edited-deliverable.md");
    assert.ok(libItem, "edit_file deliverable was not auto-ingested into library_items");
    assert.equal(libItem.source_type, "thread_artifact");

    const workerRow = sql.prepare("SELECT live_telemetry_json FROM threads WHERE conversation_id = ?").get("worker-impl-1");
    const telemetry = JSON.parse(workerRow.live_telemetry_json || "[]");
    assert.ok(telemetry.some((e) => e.tool === "edit_file"), "edit_file telemetry not recorded");
  });

  await t.test("GAP-06: PreToolUse enforces networkPolicy (deny/ask/allow) and sandboxMode (enabled/disabled)", () => {
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(env.REPO_ROOT, "hooks.json"), "utf8"));
    const preMatcher = hooksCfg["agy-projects-lifecycle"].PreToolUse[0].matcher.split("|");
    assert.ok(preMatcher.includes("search_web"), "search_web missing from PreToolUse matcher");
    assert.ok(preMatcher.includes("read_url_content"), "read_url_content missing from PreToolUse matcher");

    // Create a share-mode worker (no ownedGlobs) for sandbox testing
    const sbConv = "worker-sandbox-1";
    db.registerThread(ws, {
      role: "implementer",
      title: "Sandbox Worker",
      conversationId: sbConv,
      workspaceMode: "share"
    });

    // 1. networkPolicy = "deny" blocks search_web, read_url_content, and curl
    db.updateProjectSettings(ws, { environment: { networkPolicy: "deny", sandboxMode: "inherit" } });
    assert.equal(
      env.callHook({
        hookEventName: "PreToolUse",
        conversationId: sbConv,
        workspacePaths: [ws],
        toolCall: { name: "search_web", args: { query: "docs" } }
      }).decision,
      "deny"
    );
    assert.equal(
      env.callHook({
        hookEventName: "PreToolUse",
        conversationId: sbConv,
        workspacePaths: [ws],
        toolCall: { name: "read_url_content", args: { Url: "https://example.com" } }
      }).decision,
      "deny"
    );

    // 2. networkPolicy = "ask" prompts on web tools & curl, allows local commands, never downgrades hard denies
    db.updateProjectSettings(ws, { environment: { networkPolicy: "ask" } });
    const askWeb = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [ws],
      toolCall: { name: "search_web", args: { query: "docs" } }
    });
    assert.equal(askWeb.decision, "ask");
    assert.match(askWeb.reason, /networkPolicy='ask'/);

    const askCurl = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [ws],
      toolCall: { name: "run_command", args: { CommandLine: "curl https://example.com" } }
    });
    assert.equal(askCurl.decision, "ask");

    const allowLs = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [ws],
      toolCall: { name: "run_command", args: { CommandLine: "ls -la" } }
    });
    assert.equal(allowLs.decision, "allow");

    // 3. networkPolicy = "allow" permits web tools & curl
    db.updateProjectSettings(ws, { environment: { networkPolicy: "allow" } });
    assert.equal(
      env.callHook({
        hookEventName: "PreToolUse",
        conversationId: sbConv,
        workspacePaths: [ws],
        toolCall: { name: "search_web", args: { query: "docs" } }
      }).decision,
      "allow"
    );
    assert.equal(
      env.callHook({
        hookEventName: "PreToolUse",
        conversationId: sbConv,
        workspacePaths: [ws],
        toolCall: { name: "run_command", args: { CommandLine: "curl https://example.com" } }
      }).decision,
      "allow"
    );

    // 4. sandboxMode = "enabled" blocks writes and command Cwd outside workspace, permits inside workspace & share clone root
    db.updateProjectSettings(ws, { environment: { sandboxMode: "enabled" } });
    const shareCloneRoot = env.makeWorkspace("share-clone-worker");
    const outsidePath = path.join(env.tmpRoot, "outside-sandbox.txt");
    const sbDenyWrite = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [shareCloneRoot],
      toolCall: { name: "write_file", args: { Path: outsidePath, Content: "x" } }
    });
    assert.equal(sbDenyWrite.decision, "deny");
    assert.match(sbDenyWrite.reason, /Project Sandbox Guard/);

    const sbAllowShareClone = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [shareCloneRoot],
      toolCall: { name: "write_file", args: { Path: path.join(shareCloneRoot, "src", "feature.js"), Content: "ok" } }
    });
    assert.equal(sbAllowShareClone.decision, "allow");

    const sbDenyInputCwd = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [shareCloneRoot],
      cwd: env.tmpRoot,
      toolCall: { name: "run_command", args: { CommandLine: "ls" } }
    });
    assert.equal(sbDenyInputCwd.decision, "deny");
    assert.match(sbDenyInputCwd.reason, /Project Sandbox Guard/);

    const sbAllowInside = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [shareCloneRoot],
      cwd: shareCloneRoot,
      toolCall: { name: "write_file", args: { Path: path.join(ws, "inside.txt"), Content: "ok" } }
    });
    assert.equal(sbAllowInside.decision, "allow");

    // 5. sandboxMode = "disabled" relaxes external path boundary
    db.updateProjectSettings(ws, { environment: { sandboxMode: "disabled" } });
    const sbDisabledAllow = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: sbConv,
      workspacePaths: [ws],
      toolCall: { name: "write_file", args: { Path: outsidePath, Content: "x" } }
    });
    assert.equal(sbDisabledAllow.decision, "allow");
  });

  await t.test("GAP-14: PreToolUse invoke_subagent maps defaultWorkspaceMode/args.Workspace 'worktree' to 'inherit'", () => {
    const wsGitSub = env.makeGitRepo("hook-sub-wt");
    const subCoord = "coord-sub-wt";
    db.createProject({ name: "Subagent WT", workspacePath: wsGitSub, coordinatorConversationId: subCoord });
    db.updateProjectSettings(wsGitSub, { defaultWorkspaceMode: "worktree" });

    // Omitted Workspace with defaultWorkspaceMode='worktree' -> must overwrite to 'inherit', never 'worktree'
    const omittedRes = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: subCoord,
      workspacePaths: [wsGitSub],
      toolCall: { name: "invoke_subagent", args: { TypeName: "project-implementer", Task: "Build feature" } }
    });
    assert.equal(omittedRes.decision, "allow");
    assert.equal(omittedRes.overwrite?.Workspace, "inherit");

    // Explicit Workspace='worktree' -> normalized to 'inherit'
    const explicitRes = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: subCoord,
      workspacePaths: [wsGitSub],
      toolCall: { name: "invoke_subagent", args: { TypeName: "project-implementer", Task: "Build", Workspace: "worktree" } }
    });
    assert.equal(explicitRes.decision, "allow");
    assert.equal(explicitRes.overwrite?.Workspace, "inherit");
  });

  await t.test("AT-05: paused project hard-stops PreInvocation/PreToolUse mutations", () => {
    db.transitionProjectLifecycle(ws, { status: "paused" });
    const pausedPre = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: coordId,
      workspacePaths: [ws],
      toolCall: { name: "swarm", args: { action: "add", name: "impl-paused", brief: "Should fail" } }
    });
    assert.equal(pausedPre.decision, "deny");
    assert.match(pausedPre.reason, /paused/i);
  });

  await t.test("Turn-1 pre-bind SessionStart fast-path ({}) followed by post-bind PreInvocation full 4-tier context hydration", () => {
    const wsRace = env.makeWorkspace("hooks-bind-race");
    const lateCoordId = "coord-late-bind-1";
    db.createProject({
      name: "Late Bind Project",
      workspacePath: wsRace,
      goal: "Test Turn-1 bind race recovery",
      instructions: "Follow Turn-1 recovery protocol.",
      coordinatorConversationId: null
    });

    // Turn 1: SessionStart fires before bindCoordinatorConversationId finishes -> fast unbound {}
    const preBindStart = env.callHook({
      hookEventName: "SessionStart",
      conversationId: lateCoordId,
      workspacePaths: [wsRace]
    });
    assert.deepEqual(preBindStart, {});

    // Bind Coordinator before Turn 2
    db.selectProject({
      workspacePath: wsRace,
      bindCoordinatorConversationId: lateCoordId
    });

    // Turn 2: PreInvocation detects !hookState and hydrates full 4-tier context once
    const postBindInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: lateCoordId,
      workspacePaths: [wsRace]
    });
    assert.ok(Array.isArray(postBindInv.injectSteps) && postBindInv.injectSteps.length > 0);
    const hydrated = postBindInv.injectSteps[0].systemMessage.systemMessage;
    assert.ok(hydrated.includes("AGY PROJECT ACTIVE"));
    assert.ok(hydrated.includes("<ProjectInstructions>"));
    assert.ok(hydrated.includes("<ProjectMemory"));
    assert.ok(hydrated.includes("Follow Turn-1 recovery protocol."));

    // Turn 3: Subsequent PreInvocation with no changes injects nothing
    const steadyInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: lateCoordId,
      workspacePaths: [wsRace]
    });
    assert.deepEqual(steadyInv, {});
  });

  await t.test("P0-2: unified inferSwarmRole, PostToolUse role persistence, and Read-Only Role Guard on edit_file/write_file", () => {
    // 1. Unified inferSwarmRole cases
    assert.equal(db.inferSwarmRole("dev-verifier", "Verify everything"), "verifier");
    assert.equal(db.inferSwarmRole("repo-bind-tester", "Run diagnostics"), "verifier");
    assert.equal(db.inferSwarmRole("opus-reviewer", "Review PR"), "verifier");
    assert.equal(db.inferSwarmRole("usage-auditor", "Audit usage"), "verifier");
    assert.equal(db.inferSwarmRole("grand-fir-specs", "Lookup docs"), "explorer");
    assert.equal(db.inferSwarmRole("expl-scan", "Explore files."), "explorer");
    assert.equal(db.inferSwarmRole("pr-fixer-1", "Fix CI"), "pr-fixer");
    assert.equal(db.inferSwarmRole("p0-audit-fixer", "Fix P0 findings from usage audit"), "implementer");
    assert.equal(db.inferSwarmRole("review-fixer", "Address review findings"), "implementer");
    assert.equal(
      db.inferSwarmRole("p0-worker", "Implement P0-2 Read-Only Role Guard on edit_file and write_file."),
      "implementer"
    );
    assert.equal(
      db.inferSwarmRole("p2-worker", "Implement feature with a review loop before posting [done]."),
      "implementer"
    );
    assert.equal(db.inferSwarmRole("worker-1", "Role: project-verifier\nCheck build."), "verifier");
    assert.equal(db.inferSwarmRole("worker-2", "Perform a read-only inspection of config."), "explorer");

    // 2. PostToolUse swarm add persists hyphenated reviewer/specs roles instead of defaulting to implementer
    const wsP02 = env.makeWorkspace("p02-readonly-ws");
    const coordP02 = "11111111-1111-4111-8111-111111111111";
    db.createProject({
      name: "P02 Readonly Guard",
      workspacePath: wsP02,
      coordinatorConversationId: coordP02
    });
    const swarmDirP02 = path.join(env.appData, "brain", coordP02, ".system_generated", "swarm");
    fs.mkdirSync(swarmDirP02, { recursive: true });
    const revConv = "22222222-2222-4222-8222-222222222222";
    const specsConv = "33333333-3333-4333-8333-333333333333";
    fs.writeFileSync(
      path.join(swarmDirP02, "members.json"),
      JSON.stringify({
        members: {
          "opus-reviewer": { role: "worker", conversation_id: revConv, phase: "WORKING" },
          "grand-fir-specs": { role: "worker", conversation_id: specsConv, phase: "WORKING" }
        }
      })
    );
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordP02,
      workspacePaths: [wsP02],
      toolCall: { name: "swarm", args: { action: "add", name: "opus-reviewer", brief: "Review code" } }
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordP02,
      workspacePaths: [wsP02],
      toolCall: { name: "swarm", args: { action: "add", name: "grand-fir-specs", brief: "Research APIs" } }
    });
    const sqlP02 = db.openProjectDb(wsP02);
    const revRow = sqlP02.prepare("SELECT role FROM threads WHERE conversation_id = ?").get(revConv);
    const specsRow = sqlP02.prepare("SELECT role FROM threads WHERE conversation_id = ?").get(specsConv);
    assert.equal(revRow?.role, "verifier");
    assert.equal(specsRow?.role, "explorer");

    // 3. Read-Only Role Guard blocks verifier/explorer edit_file & write_file outside artifacts, brain, and .agy-project/library/outputs/
    const revArtDir = path.join(env.appData, "brain", revConv, ".system_generated", "artifacts");
    const revBrainFile = path.join(env.appData, "brain", revConv, "scratch.md");
    fs.mkdirSync(revArtDir, { recursive: true });

    const denySrcEdit = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: revConv,
      workspacePaths: [wsP02],
      artifactDirectoryPath: revArtDir,
      toolCall: { name: "edit_file", args: { Path: path.join(wsP02, "src", "app.js"), Target: "a", Replacement: "b" } }
    });
    assert.equal(denySrcEdit.decision, "deny");
    assert.match(denySrcEdit.reason, /Read-Only Role Guard/);

    const denyMetaWrite = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: specsConv,
      workspacePaths: [wsP02],
      toolCall: { name: "write_file", args: { Path: path.join(wsP02, ".agy-project", "config.json"), Content: "{}" } }
    });
    assert.equal(denyMetaWrite.decision, "deny");
    assert.match(denyMetaWrite.reason, /Read-Only Role Guard/);

    const allowArtifactWrite = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: revConv,
      workspacePaths: [wsP02],
      artifactDirectoryPath: revArtDir,
      toolCall: { name: "write_file", args: { Path: path.join(revArtDir, "review.md"), Content: "# Review" } }
    });
    assert.equal(allowArtifactWrite.decision, "allow");

    const allowBrainEdit = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: revConv,
      workspacePaths: [wsP02],
      artifactDirectoryPath: revArtDir,
      toolCall: { name: "edit_file", args: { Path: revBrainFile, Target: "a", Replacement: "b" } }
    });
    assert.equal(allowBrainEdit.decision, "allow");

    const allowOutputsWrite = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: revConv,
      workspacePaths: [wsP02],
      artifactDirectoryPath: revArtDir,
      toolCall: {
        name: "write_file",
        args: { Path: path.join(wsP02, ".agy-project", "library", "outputs", "audit_report.md"), Content: "# Report" }
      }
    });
    assert.equal(allowOutputsWrite.decision, "allow");
  });

  await t.test("P1-1, P1-3, P1-4, & P2-2: PostToolUse swarm add planned t-* binding, case-insensitive glob/sandbox guards, brain artifact update-in-place, and self-echo suppression", () => {
    // 1. Verify hooks.json PostToolUse matcher covers bare and MCP-prefixed memory/settings tools
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(env.REPO_ROOT, "hooks.json"), "utf8"));
    const postMatcher = hooksCfg["agy-projects-lifecycle"].PostToolUse[0].matcher;
    const postRe = new RegExp(`^(?:${postMatcher})$`);
    for (const toolCandidate of [
      "upsert_memory",
      "delete_memory",
      "update_project_settings",
      "mcp_agy-projects_upsert_memory",
      "mcp_agy-projects_delete_memory",
      "mcp_agy-projects_update_project_settings",
      "mcp_agy_projects_mcp_upsert_memory",
      "mcp_agy_projects_mcp_delete_memory",
      "mcp_agy_projects_mcp_update_project_settings",
      "call_mcp_tool",
      "mcp_tool"
    ]) {
      assert.equal(postRe.test(toolCandidate), true, `PostToolUse matcher failed to match ${toolCandidate}`);
    }

    // 2. Setup mixed-case workspace for P1-1 + P1-4 + P1-3 + P2-2
    const rawMixedWs = env.makeWorkspace("CodeDir/BatchOneHookProj");
    const canonWs = fs.realpathSync.native(rawMixedWs);
    const altCaseWs =
      process.platform === "darwin" || process.platform === "win32"
        ? path.join(path.dirname(path.dirname(canonWs)), "codedir", "batchonehookproj")
        : canonWs;

    const coordB1 = "44444444-1111-4111-8111-444444444444";
    db.createProject({
      name: "Batch 1 Hook Proj",
      workspacePath: canonWs,
      coordinatorConversationId: coordB1
    });
    db.updateProjectSettings(canonWs, { environment: { sandboxMode: "enabled" } });

    // Propose t-sublease1 with ownedGlobs and t-plan2 matched via plan.json
    db.proposeThreads(canonWs, [
      {
        threadId: "t-sublease1",
        title: "Sublease Owned Globs",
        description: "Edit only sublease/* and README.md",
        role: "implementer",
        ownedGlobs: ["sublease/*", "README.md"]
      },
      {
        threadId: "t-plan2",
        title: "Plan Mapped Verifier",
        description: "Verify via plan.json",
        role: "verifier",
        ownedGlobs: []
      }
    ]);

    const swarmDir = path.join(env.appData, "brain", coordB1, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    const workerConv1 = "55555555-1111-4111-8111-555555555555";
    const workerConv2 = "66666666-1111-4111-8111-666666666666";
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "grand-fir-sublease": { role: "worker", conversation_id: workerConv1, model: "gemini-4-carbon-medium", state: "working" },
          "dev-verifier": { role: "worker", conversation_id: workerConv2, model: "claude-opus-5-5-medium", state: "working" }
        }
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: "Verify plan fallback",
        threads: [{ id: "t-plan2", tasks: ["dev-verifier"] }]
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          agent: "coordinator",
          kind: "brief",
          text: "@grand-fir-sublease Handle sublease packet `(t-sublease1)`."
        }),
        JSON.stringify({
          seq: 2,
          agent: "coordinator",
          kind: "brief",
          text: "@dev-verifier Audit changes against requirements."
        })
      ].join("\n") + "\n",
      "utf8"
    );

    // P1-1: Coordinator PostToolUse swarm add binds directly to t-sublease1 and t-plan2 (no swarm-* dupes, owned_globs preserved)
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "grand-fir-sublease", brief: "Handle sublease packet `(t-sublease1)`." }
      }
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "dev-verifier", brief: "Audit changes against requirements." }
      }
    });

    const sql = db.openProjectDb(canonWs);
    assert.equal(sql.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE thread_id LIKE 'swarm-%'").get().cnt, 0);
    const tSub = sql.prepare("SELECT * FROM threads WHERE thread_id = 't-sublease1'").get();
    const tPlan = sql.prepare("SELECT * FROM threads WHERE thread_id = 't-plan2'").get();
    assert.equal(tSub.conversation_id, workerConv1);
    assert.deepEqual(JSON.parse(tSub.owned_globs_json), ["sublease/*", "README.md"]);
    assert.equal(tPlan.conversation_id, workerConv2);
    assert.equal(tPlan.role, "verifier");

    // P1-4: Simulate legacy lowercase workspacePath in registry while tool arguments use canonical casing (and vice versa)
    db.updateRegistry((reg) => {
      const p = reg.projects.find((x) => x.projectId === db.loadProjectConfig(canonWs).projectId);
      if (p) p.workspacePath = altCaseWs;
      if (reg.boundConversations[workerConv1]) reg.boundConversations[workerConv1].workspacePath = altCaseWs;
    });

    const allowOwnedReadme = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: workerConv1,
      workspacePaths: [altCaseWs],
      toolCall: {
        name: "edit_file",
        args: { Path: path.join(canonWs, "README.md"), Target: "a", Replacement: "b" }
      }
    });
    assert.equal(allowOwnedReadme.decision, "allow", `Expected allow for case-preserving README.md glob, got ${JSON.stringify(allowOwnedReadme)}`);

    const allowOwnedNewSublease = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: workerConv1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "write_file",
        args: { Path: path.join(altCaseWs, "sublease", "DraftLease.md"), Content: "# Lease" }
      }
    });
    assert.equal(allowOwnedNewSublease.decision, "allow");

    const denyUnownedFile = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: workerConv1,
      workspacePaths: [altCaseWs],
      toolCall: {
        name: "edit_file",
        args: { Path: path.join(canonWs, "src", "unowned.js"), Target: "a", Replacement: "b" }
      }
    });
    assert.equal(denyUnownedFile.decision, "deny");
    assert.match(denyUnownedFile.reason, /File Ownership|ownedGlobs/i);

    // P1-4 dangling symlink sandbox escape inside owned glob directory ('sublease/escape -> /outside/nonexistent') MUST be denied!
    fs.mkdirSync(path.join(canonWs, "sublease"), { recursive: true });
    const danglingEscapeLink = path.join(canonWs, "sublease", "escape-out");
    fs.symlinkSync(path.join(env.tmpRoot, "outside-hook-sandbox", "nonexistent"), danglingEscapeLink);
    const denyDanglingEscape = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: workerConv1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "write_file",
        args: { Path: path.join(danglingEscapeLink, "pwn.md"), Content: "escaped" }
      }
    });
    assert.equal(denyDanglingEscape.decision, "deny", "Dangling symlink outside workspace must be blocked by Project Sandbox Guard");
    assert.match(denyDanglingEscape.reason, /Sandbox Guard/i);

    const denyDirectDanglingFile = env.callHook({
      hookEventName: "PreToolUse",
      conversationId: workerConv1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "write_file",
        args: { Path: danglingEscapeLink, Content: "escaped" }
      }
    });
    assert.equal(denyDirectDanglingFile.decision, "deny");
    assert.match(denyDirectDanglingFile.reason, /Sandbox Guard/i);

    // P1-3: Brain artifact write_file followed by edit_file updates library/outputs/walkthrough.md in place
    const workerArtDir = path.join(env.appData, "brain", workerConv1);
    fs.mkdirSync(workerArtDir, { recursive: true });
    const walkPath = path.join(workerArtDir, "walkthrough.md");
    fs.writeFileSync(walkPath, "# Walkthrough\nVersion 1 output.\n", "utf8");
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: workerConv1,
      workspacePaths: [canonWs],
      artifactDirectoryPath: workerArtDir,
      toolCall: { name: "write_file", args: { Path: walkPath, Content: "# Walkthrough\nVersion 1 output.\n" } }
    });

    fs.writeFileSync(walkPath, "# Walkthrough\nVersion 2 updated in place.\n", "utf8");
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: workerConv1,
      workspacePaths: [canonWs],
      artifactDirectoryPath: workerArtDir,
      toolCall: { name: "edit_file", args: { Path: walkPath, Target: "Version 1", Replacement: "Version 2" } }
    });

    const walkRows = sql.prepare("SELECT * FROM library_items WHERE category = 'output'").all();
    assert.equal(walkRows.length, 1, `Expected 1 output item updated in place, got ${JSON.stringify(walkRows)}`);
    assert.equal(walkRows[0].rel_path, "library/outputs/walkthrough.md");
    assert.match(
      fs.readFileSync(path.join(canonWs, ".agy-project", "library", "outputs", "walkthrough.md"), "utf8"),
      /Version 2 updated in place/
    );

    // P2-2: Same-turn self-echo suppression for acting conversation while cross-session notifications still fire
    env.callHook({ hookEventName: "SessionStart", conversationId: coordB1, workspacePaths: [canonWs] });
    env.callHook({ hookEventName: "SessionStart", conversationId: workerConv1, workspacePaths: [canonWs] });

    // Coordinator mutates memory + settings via MCP tool calls
    db.upsertMemoryTopic(canonWs, {
      topicSlug: "self-echo-check",
      title: "Self Echo Check",
      markdownBody: "Coordinator wrote this topic.",
      indexSummaryLine: "Coordinator topic"
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: { name: "mcp_agy-projects_upsert_memory", args: { topicSlug: "self-echo-check" } }
    });

    db.updateProjectSettings(canonWs, { goal: "Updated goal without self-echo", instructions: "Updated standing instructions" });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: { name: "mcp_agy-projects_update_project_settings", args: { goal: "Updated goal without self-echo" } }
    });

    // Next step in acting Coordinator conversation: ZERO self-echo!
    const coordPreInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordB1,
      workspacePaths: [canonWs]
    });
    assert.equal(
      JSON.stringify(coordPreInv).includes("[PROJECT MEMORY UPDATED]"),
      false,
      `Acting Coordinator must not self-echo [PROJECT MEMORY UPDATED]: ${JSON.stringify(coordPreInv)}`
    );
    assert.equal(
      JSON.stringify(coordPreInv).includes("[PROJECT INSTRUCTIONS UPDATED]"),
      false,
      `Acting Coordinator must not self-echo [PROJECT INSTRUCTIONS UPDATED]: ${JSON.stringify(coordPreInv)}`
    );

    // Other bound conversation (workerConv1) MUST still receive both updates!
    const workerPreInv = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: workerConv1,
      workspacePaths: [canonWs]
    });
    const workerInjected = JSON.stringify(workerPreInv);
    assert.ok(workerInjected.includes("[PROJECT MEMORY UPDATED]"), "Other conversation must still receive memory update");
    assert.ok(workerInjected.includes("[PROJECT INSTRUCTIONS UPDATED]"), "Other conversation must still receive instructions update");

    // Direct write_file to .agy-project/memory/MEMORY.md by Coordinator also refreshes hash without self-echo
    const memIndexPath = db.getMemoryPaths(canonWs).indexPath;
    fs.appendFileSync(memIndexPath, "\n- Direct edit note\n", "utf8");
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: { name: "edit_file", args: { Path: memIndexPath } }
    });
    const coordAfterDirectEdit = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordB1,
      workspacePaths: [canonWs]
    });
    assert.equal(JSON.stringify(coordAfterDirectEdit).includes("[PROJECT MEMORY UPDATED]"), false);
    const workerAfterDirectEdit = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: workerConv1,
      workspacePaths: [canonWs]
    });
    assert.equal(JSON.stringify(workerAfterDirectEdit).includes("[PROJECT MEMORY UPDATED]"), true);

    // P2-2 lazy call_mcp_tool invocations (PascalCase ServerName/ToolName/Arguments as object AND JSON string + negative guards)
    db.upsertMemoryTopic(canonWs, {
      topicSlug: "lazy-mcp-obj",
      title: "Lazy MCP Object",
      markdownBody: "Written via call_mcp_tool object Arguments.",
      indexSummaryLine: "Lazy object args"
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-projects_agy_projects_mcp",
          ToolName: "upsert_memory",
          Arguments: { workspacePath: canonWs, topicSlug: "lazy-mcp-obj" }
        }
      }
    });

    db.updateProjectSettings(canonWs, { goal: "Updated via lazy JSON string Arguments" });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-projects_agy_projects_mcp",
          ToolName: "update_project_settings",
          Arguments: JSON.stringify({ workspacePath: canonWs, goal: "Updated via lazy JSON string Arguments" })
        }
      }
    });

    const coordAfterLazyMcp = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordB1,
      workspacePaths: [canonWs]
    });
    assert.equal(
      JSON.stringify(coordAfterLazyMcp).includes("[PROJECT MEMORY UPDATED]"),
      false,
      "call_mcp_tool object Arguments must suppress acting conversation memory self-echo"
    );
    assert.equal(
      JSON.stringify(coordAfterLazyMcp).includes("[PROJECT INSTRUCTIONS UPDATED]"),
      false,
      "call_mcp_tool JSON-string Arguments must suppress acting conversation instructions self-echo"
    );
    const workerAfterLazyMcp = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: workerConv1,
      workspacePaths: [canonWs]
    });
    assert.ok(JSON.stringify(workerAfterLazyMcp).includes("[PROJECT MEMORY UPDATED]"));
    assert.ok(JSON.stringify(workerAfterLazyMcp).includes("[PROJECT INSTRUCTIONS UPDATED]"));

    // Negative tests: foreign ServerName OR foreign workspacePath/projectId must NOT advance session_hook_state for canonWs
    const otherWs = env.makeWorkspace("foreign-mcp-ws");
    db.upsertMemoryTopic(canonWs, {
      topicSlug: "concurrent-external-update",
      title: "Concurrent External Update",
      markdownBody: "Peer updated memory concurrently.",
      indexSummaryLine: "Concurrent peer note"
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "some-other-plugin_memory_mcp",
          ToolName: "upsert_memory",
          Arguments: { workspacePath: canonWs, topicSlug: "unrelated" }
        }
      }
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-projects_agy_projects_mcp",
          ToolName: "upsert_memory",
          Arguments: { workspacePath: otherWs, topicSlug: "other-proj" }
        }
      }
    });
    env.callHook({
      hookEventName: "PostToolUse",
      conversationId: coordB1,
      workspacePaths: [canonWs],
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-projects_agy_projects_mcp",
          ToolName: "upsert_memory",
          Arguments: JSON.stringify({ projectId: "foreign-project-uuid-999", topicSlug: "other-proj" })
        }
      }
    });
    const coordStillReceivesConcurrent = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordB1,
      workspacePaths: [canonWs]
    });
    assert.equal(
      JSON.stringify(coordStillReceivesConcurrent).includes("[PROJECT MEMORY UPDATED]"),
      true,
      "Foreign ServerName / foreign workspacePath / foreign projectId must not suppress real concurrent updates on canonWs"
    );
  });

  await t.test("P2-4: recurring Coordinator compaction warning tiers (>=60, +50 steps, >450KB transcript) and coordinatorHealth memory staleness telemetry", () => {
    const wsP24 = env.makeWorkspace("ws-p24-compaction");
    const coordP24 = "77777777-1111-4111-8111-777777777777";
    db.createProject({
      name: "P2-4 Compaction Proj",
      workspacePath: wsP24,
      coordinatorConversationId: coordP24
    });
    const sql = db.openProjectDb(wsP24);

    env.callHook({ hookEventName: "SessionStart", conversationId: coordP24, workspacePaths: [wsP24] });

    // Below threshold (invocationNum = 59) -> quiet
    const pre59 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordP24,
      workspacePaths: [wsP24],
      invocationNum: 59
    });
    assert.equal(JSON.stringify(pre59).includes("[WRAP-UP RECOMMENDED]"), false);

    // Tier 1 crossing (invocationNum = 60) -> warns once
    const pre60 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordP24,
      workspacePaths: [wsP24],
      invocationNum: 60
    });
    assert.equal(JSON.stringify(pre60).includes("[WRAP-UP RECOMMENDED]"), true);
    assert.equal(
      sql.prepare("SELECT compaction_warned FROM session_hook_state WHERE conversation_id = ?").get(coordP24).compaction_warned,
      1
    );

    // Steps 61..109 -> quiet (no spam)
    for (const step of [61, 85, 109]) {
      const preMid = env.callHook({
        hookEventName: "PreInvocation",
        conversationId: coordP24,
        workspacePaths: [wsP24],
        invocationNum: step
      });
      assert.equal(JSON.stringify(preMid).includes("[WRAP-UP RECOMMENDED]"), false, `Should stay quiet at step ${step}`);
    }

    // Tier 2 crossing (+50 invocations -> invocationNum = 110) -> re-triggers warning!
    const pre110 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordP24,
      workspacePaths: [wsP24],
      invocationNum: 110
    });
    assert.equal(JSON.stringify(pre110).includes("[WRAP-UP RECOMMENDED]"), true);
    assert.equal(
      sql.prepare("SELECT compaction_warned FROM session_hook_state WHERE conversation_id = ?").get(coordP24).compaction_warned,
      2
    );

    // Tier 3 crossing (invocationNum = 160) -> re-triggers warning!
    const pre159 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordP24,
      workspacePaths: [wsP24],
      invocationNum: 159
    });
    assert.equal(JSON.stringify(pre159).includes("[WRAP-UP RECOMMENDED]"), false);
    const pre160 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordP24,
      workspacePaths: [wsP24],
      invocationNum: 160
    });
    assert.equal(JSON.stringify(pre160).includes("[WRAP-UP RECOMMENDED]"), true);
    assert.equal(
      sql.prepare("SELECT compaction_warned FROM session_hook_state WHERE conversation_id = ?").get(coordP24).compaction_warned,
      3
    );

    const snapWarned = db.buildFullWorkspaceSnapshot(wsP24, { compactMcp: true });
    assert.equal(snapWarned.coordinatorHealth.compactionWarned, true);
    assert.equal(snapWarned.coordinatorHealth.compactionWarnTier, 3);
    assert.equal(snapWarned.coordinatorHealth.invocationCount, 160);
    assert.equal(snapWarned.coordinatorHealth.wrapupRecommended, true);

    // Oversized transcript (>450 KB) at low invocationNum + 15-day-stale MEMORY.md detection
    const wsStale = env.makeWorkspace("ws-p24-stale-mem");
    const coordStale = "88888888-1111-4111-8111-888888888888";
    db.createProject({
      name: "P2-4 Stale Memory",
      workspacePath: wsStale,
      coordinatorConversationId: coordStale
    });
    const memIdxPath = db.getMemoryPaths(wsStale).indexPath;
    const fifteenDaysAgo = new Date(Date.now() - 15 * 86400 * 1000);
    fs.utimesSync(memIdxPath, fifteenDaysAgo, fifteenDaysAgo);
    db.registerThread(wsStale, {
      threadId: "t-post-mem",
      title: "Recent completed feature",
      role: "implementer",
      conversationId: "conv-post-mem"
    });
    db.updateThreadState(wsStale, { threadId: "t-post-mem", uiBucket: "resolved", summary: "Shipped feature" });

    const snapStale = db.buildFullWorkspaceSnapshot(wsStale);
    assert.equal(snapStale.coordinatorHealth.compactionWarned, false);
    assert.ok(snapStale.coordinatorHealth.memoryStaleDays >= 14);
    assert.equal(snapStale.coordinatorHealth.wrapupRecommended, true, "Stale MEMORY.md (>7d) with newer thread work must recommend wrap-up");

    // Big transcript >450 KB triggers tier 1 warning once
    const bigTrPath = path.join(env.tmpRoot, "oversized-transcript.jsonl");
    fs.writeFileSync(bigTrPath, `${"x".repeat(460 * 1024)}\n`, "utf8");
    env.callHook({ hookEventName: "SessionStart", conversationId: coordStale, workspacePaths: [wsStale] });
    const big1 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordStale,
      workspacePaths: [wsStale],
      invocationNum: 10,
      transcriptPath: bigTrPath
    });
    const big2 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordStale,
      workspacePaths: [wsStale],
      invocationNum: 11,
      transcriptPath: bigTrPath
    });
    assert.equal(JSON.stringify(big1).includes("[WRAP-UP RECOMMENDED]"), true);
    assert.equal(JSON.stringify(big2).includes("[WRAP-UP RECOMMENDED]"), false);

    // Crossing invocationNum = 60 after >450 KB transcript already triggered tier 1 stays quiet (still tier 1), then re-warns at 110 (tier 2)
    const big60 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordStale,
      workspacePaths: [wsStale],
      invocationNum: 60,
      transcriptPath: bigTrPath
    });
    assert.equal(JSON.stringify(big60).includes("[WRAP-UP RECOMMENDED]"), false, "Must not double-warn at invocationNum=60 when >450KB already warned tier 1");
    const big110 = env.callHook({
      hookEventName: "PreInvocation",
      conversationId: coordStale,
      workspacePaths: [wsStale],
      invocationNum: 110,
      transcriptPath: bigTrPath
    });
    assert.equal(JSON.stringify(big110).includes("[WRAP-UP RECOMMENDED]"), true, "Must re-warn at invocationNum=110 (tier 2)");

    // Unbound coordinator (coordinatorConversationId: null) + missing MEMORY.md + O(1) statSync check without inflating invocationCount
    const wsUnboundCoord = env.makeWorkspace("ws-p24-unbound-coord");
    db.createProject({ name: "Unbound Coord Health", workspacePath: wsUnboundCoord, coordinatorConversationId: null });
    const missingMemPath = db.getMemoryPaths(wsUnboundCoord).indexPath;
    if (fs.existsSync(missingMemPath)) fs.unlinkSync(missingMemPath);
    const snapUnbound = db.buildFullWorkspaceSnapshot(wsUnboundCoord, { compactMcp: true });
    assert.deepEqual(snapUnbound.coordinatorHealth, {
      compactionWarned: false,
      compactionWarnTier: 0,
      invocationCount: 0,
      memoryStaleDays: 0,
      wrapupRecommended: false
    });

    // Multi-line transcript (<450 KB) with last_invocation_num === 0 must NOT inflate invocationCount via readFileSync line count
    const wsYoung = env.makeWorkspace("ws-p24-young-coord");
    const coordYoung = "88888888-2222-4222-8222-888888888888";
    db.createProject({ name: "Young Coord", workspacePath: wsYoung, coordinatorConversationId: coordYoung });
    const youngTrPath = db.getTranscriptPath(env.appData, coordYoung);
    fs.mkdirSync(path.dirname(youngTrPath), { recursive: true });
    fs.writeFileSync(youngTrPath, `${'{"type":"GENERIC"}\n'.repeat(120)}`, "utf8");
    const snapYoung = db.buildFullWorkspaceSnapshot(wsYoung);
    assert.equal(snapYoung.coordinatorHealth.invocationCount, 0, "invocationCount must come from last_invocation_num, not JSONL step line count");
    assert.equal(snapYoung.coordinatorHealth.wrapupRecommended, false);
  });
});
