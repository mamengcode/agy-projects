"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const vm = require("node:vm");
const { createTestEnv } = require("./helpers.cjs");

test("Sidecar Daemon HTTP/SSE APIs, CORS/CSP/Token Security (GAP-09, GAP-04), and UI script syntax", async (t) => {
  const env = createTestEnv("agy-t06-");
  env.applyProcessEnv();
  const db = require("../server/db.cjs");

  // Copy real host preload.js if present so we verify the live in-memory adaptation without touching host files
  const hostPreload = path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js");
  if (fs.existsSync(hostPreload)) {
    const sdkDir = path.join(env.appData, "lib", "node_modules", "sidecar_sdk");
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.copyFileSync(hostPreload, path.join(sdkDir, "preload.js"));
  }

  const agentCounterPath = path.join(env.tmpRoot, "t06-agent-counter.txt");
  const agentLogPath = path.join(env.tmpRoot, "t06-agent-log.jsonl");
  const fakeAgentApi = env.createFakeAgentApi(`#!/usr/bin/env node
const fs = require("node:fs");
const counterPath = ${JSON.stringify(agentCounterPath)};
const logPath = ${JSON.stringify(agentLogPath)};
let n = 0;
try { n = Number(fs.readFileSync(counterPath, "utf8")) || 0; } catch {}
n += 1;
fs.writeFileSync(counterPath, String(n), "utf8");
const convId = "conv-stub-" + n;
fs.appendFileSync(
  logPath,
  JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    envPid: process.env.ANTIGRAVITY_PROJECT_ID || null,
    convId
  }) + "\\n",
  "utf8"
);
console.log(JSON.stringify({ ok: true, conversationId: convId, cwd: process.cwd(), envPid: process.env.ANTIGRAVITY_PROJECT_ID || null }));
`);

  const daemon = await env.startDaemon({
    ANTIGRAVITY_AGENTAPI_EXE: fakeAgentApi,
    ANTIGRAVITY_SIDECAR_UI_TOKEN: "gap09-suite-secret-token"
  });

  t.after(async () => {
    await daemon.stop();
    await env.cleanup();
  });

  await t.test("ui.html links external ui.css/preload.js/ui.js cleanly and ui.js is valid ES module syntax", () => {
    const uiDir = path.join(env.REPO_ROOT, "sidecars", "project_hub");
    const uiHtml = fs.readFileSync(path.join(uiDir, "ui.html"), "utf8");
    const uiCss = fs.readFileSync(path.join(uiDir, "ui.css"), "utf8");
    const uiJs = fs.readFileSync(path.join(uiDir, "ui.js"), "utf8");

    assert.ok(uiCss.trim().length > 0, "ui.css must be non-empty");
    assert.ok(uiCss.includes(":root"), "ui.css must contain root design tokens");
    assert.ok(uiJs.trim().length > 0, "ui.js must be non-empty");

    // No inline <style> or non-empty inline <script> blocks remain in ui.html
    assert.equal(/<style\b/i.test(uiHtml), false, "ui.html must not contain inline <style> blocks");
    const scriptBlocks = [...uiHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.equal(scriptBlocks.length, 2, "ui.html should have exactly two external <script> tags");
    for (const m of scriptBlocks) {
      assert.ok(/\bsrc=/i.test(m[1]), `Expected external script tag, got: <script${m[1]}>`);
      assert.equal(m[2].trim(), "", "External <script> tags must have empty inline body");
    }
    assert.equal(/\bon[a-z]+\s*=/i.test(uiHtml), false, "ui.html must have zero inline on*= event handlers");

    // Exact asset links and execution order (/preload.js before /ui.js)
    const cssIdx = uiHtml.indexOf('<link rel="stylesheet" href="/ui.css">');
    const preloadIdx = uiHtml.indexOf('<script defer src="/preload.js"></script>');
    const uiJsIdx = uiHtml.indexOf('<script type="module" src="/ui.js"></script>');
    assert.ok(cssIdx >= 0, "ui.html missing /ui.css stylesheet link");
    assert.ok(preloadIdx >= 0, "ui.html missing deferred /preload.js script tag");
    assert.ok(uiJsIdx >= 0, "ui.html missing module /ui.js script tag");
    assert.ok(preloadIdx < uiJsIdx, "/preload.js must appear before /ui.js in ui.html");

    // Strict ES module syntax check for ui.js
    const check = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: uiJs,
      encoding: "utf8"
    });
    assert.equal(check.status, 0, `ui.js failed ES module syntax check: ${check.stderr || check.stdout}`);
  });

  await t.test("HTML CSP rotating nonces, security headers, no ?token= exposure, /ui.css & /ui.js ETag/304, and /preload.js VM auth (GAP-09)", async () => {
    const health = await daemon.request("GET", "/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const h1 = await daemon.request("GET", "/?conversationId=%3C/script%3E%3Cscript%3Ealert(1)%3C/script%3E");
    assert.equal(h1.status, 200);
    const csp1 = h1.headers["content-security-policy"] || "";
    const nonceMatch = csp1.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/);
    assert.ok(nonceMatch, `Missing script-src nonce in CSP: ${csp1}`);
    const nonce1 = nonceMatch[1];
    assert.equal(csp1.includes("unsafe-inline"), false, `CSP must not contain unsafe-inline: ${csp1}`);
    assert.equal(csp1.includes("unsafe-eval"), false, `CSP must not contain unsafe-eval: ${csp1}`);
    assert.ok(csp1.includes(`style-src 'self' 'nonce-${nonce1}'`), `Missing strict style-src nonce in CSP: ${csp1}`);
    assert.ok(csp1.includes(`style-src-elem 'self' 'nonce-${nonce1}'`), `Missing style-src-elem nonce in CSP: ${csp1}`);
    assert.ok(csp1.includes("style-src-attr 'none'"), `Missing style-src-attr 'none' in CSP: ${csp1}`);
    assert.ok(csp1.includes("require-trusted-types-for 'script'"), `Missing Trusted Types in CSP: ${csp1}`);
    assert.ok(csp1.includes("base-uri 'none'"), `Missing base-uri 'none' in CSP: ${csp1}`);
    assert.equal(h1.headers["x-content-type-options"], "nosniff");
    assert.equal(h1.headers["referrer-policy"], "no-referrer");
    assert.equal(h1.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");
    assert.equal(h1.body.includes('searchParams.set("token"'), false);
    assert.equal(h1.body.includes("/preload.js?token="), false);
    assert.equal(h1.body.includes('searchParams.delete("token")'), true);
    assert.equal(h1.body.includes("alert(1)"), false);

    let inlineScripts = 0;
    for (const m of h1.body.matchAll(/<script\b([^>]*)>/gi)) {
      if (!/\bsrc=/i.test(m[1])) {
        inlineScripts++;
        assert.ok(m[1].includes(`nonce="${nonce1}"`));
      }
    }
    assert.equal(inlineScripts, 1, "Served HTML should have exactly 1 nonced inline bootstrap script");
    for (const m of h1.body.matchAll(/<style\b([^>]*)>/gi)) {
      assert.ok(m[1].includes(`nonce="${nonce1}"`));
    }

    // Verify bootstrap nonce script, /ui.css, /preload.js, and /ui.js appear in valid load order
    const bootstrapIdx = h1.body.indexOf(`<script nonce="${nonce1}">`);
    const cssLinkIdx = h1.body.indexOf('<link rel="stylesheet" href="/ui.css">');
    const preloadTagIdx = h1.body.indexOf('<script defer src="/preload.js"></script>');
    const uiJsTagIdx = h1.body.indexOf('<script type="module" src="/ui.js"></script>');
    assert.ok(bootstrapIdx >= 0, "Served HTML missing nonced bootstrap script");
    assert.ok(cssLinkIdx >= 0, "Served HTML missing /ui.css link");
    assert.ok(preloadTagIdx > bootstrapIdx, "/preload.js must load after inline bootstrap");
    assert.ok(uiJsTagIdx > preloadTagIdx, "/ui.js module must load after deferred /preload.js");

    // Verify live /ui.css and /ui.js serving + ETag 304 caching
    const expectedCss = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.css"), "utf8");
    const expectedJs = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.js"), "utf8");

    const cssRes = await daemon.request("GET", "/ui.css");
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers["content-type"] || "", /^text\/css\b/i);
    assert.equal(cssRes.headers["x-content-type-options"], "nosniff");
    assert.equal(cssRes.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");
    assert.equal(cssRes.headers["cross-origin-resource-policy"], "same-origin");
    assert.ok(cssRes.headers["etag"], "GET /ui.css must return ETag");
    assert.equal(cssRes.body, expectedCss);
    const css304 = await daemon.request("GET", "/ui.css", { "If-None-Match": cssRes.headers["etag"] });
    assert.equal(css304.status, 304);
    assert.equal(css304.headers["etag"], cssRes.headers["etag"]);
    assert.equal(css304.body, "");

    const jsRes = await daemon.request("GET", "/ui.js");
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers["content-type"] || "", /^text\/javascript\b/i);
    assert.equal(jsRes.headers["x-content-type-options"], "nosniff");
    assert.equal(jsRes.headers["cross-origin-resource-policy"], "same-origin");
    assert.ok(jsRes.headers["etag"], "GET /ui.js must return ETag");
    assert.equal(jsRes.body, expectedJs);
    const js304 = await daemon.request("GET", "/ui.js", { "If-None-Match": jsRes.headers["etag"] });
    assert.equal(js304.status, 304);
    assert.equal(js304.headers["etag"], jsRes.headers["etag"]);
    assert.equal(js304.body, "");

    const h2 = await daemon.request("GET", "/ui.html");
    const nonce2 = (h2.headers["content-security-policy"] || "").match(/nonce-([A-Za-z0-9+/=]+)/)[1];
    assert.notEqual(nonce1, nonce2);

    const preload = await daemon.request("GET", "/preload.js");
    assert.equal(preload.status, 200);
    assert.equal(preload.body.includes(daemon.token), false);
    new Function(preload.body);

    if (fs.existsSync(hostPreload)) {
      const captured = [];
      const sandbox = {
        URLSearchParams,
        Headers,
        Promise,
        Set,
        Object,
        Array,
        console,
        queueMicrotask,
        fetch: async (url, opts) => {
          const hdrs = opts?.headers instanceof Headers ? Object.fromEntries(opts.headers.entries()) : (opts?.headers || {});
          captured.push({ url, headers: hdrs });
          return { ok: true, json: async () => ({ ok: true, response: {} }), text: async () => "{}" };
        },
        document: {
          readyState: "complete",
          body: { style: {} },
          documentElement: { style: { setProperty: () => {} } },
          addEventListener: () => {}
        }
      };
      sandbox.window = sandbox;
      sandbox.parent = sandbox;
      sandbox.location = { search: "" };
      sandbox.addEventListener = () => {};
      sandbox.__SIDECAR_TOKEN__ = daemon.token;
      sandbox.__SIDECAR_CONVERSATION_ID__ = "conv-vm-1";
      vm.runInNewContext(preload.body, sandbox);

      await sandbox.sidecar.fetch("/api/state");
      await sandbox.sidecar.agent.sendMessage("ping", "conv-vm-1");
      assert.ok(captured.length >= 2);
      for (const req of captured) {
        assert.equal(req.headers["x-sidecar-token"], daemon.token);
      }
    }
  });

  await t.test("CORS allow/deny and API token authentication enforcement (GAP-09)", async () => {
    const evilOpt = await daemon.request("OPTIONS", "/api/state", { Origin: "https://evil.example" });
    assert.equal(evilOpt.status, 403);
    assert.equal(evilOpt.headers["access-control-allow-origin"], undefined);

    const evilGet = await daemon.request("GET", "/api/state", {
      Origin: "https://evil.example",
      "X-Sidecar-Token": daemon.token
    });
    assert.equal(evilGet.status, 403);

    const nullOrigin = await daemon.request("GET", "/api/state", {
      Origin: "null",
      "X-Sidecar-Token": daemon.token
    });
    assert.equal(nullOrigin.status, 403);

    const wrongPort = await daemon.request("GET", "/api/state", {
      Origin: "http://127.0.0.1:9999",
      "X-Sidecar-Token": daemon.token
    });
    assert.equal(wrongPort.status, 403);

    const okOpt = await daemon.request("OPTIONS", "/api/state", { Origin: `http://127.0.0.1:${daemon.port}` });
    assert.equal(okOpt.status, 204);
    assert.equal(okOpt.headers["access-control-allow-origin"], `http://127.0.0.1:${daemon.port}`);
    assert.equal(okOpt.headers["vary"], "Origin");

    const okWebview = await daemon.request("GET", "/api/state", {
      Origin: "vscode-webview://pane-1",
      "X-Sidecar-Token": daemon.token
    });
    assert.equal(okWebview.status, 200);
    assert.equal(okWebview.headers["access-control-allow-origin"], "vscode-webview://pane-1");
    assert.equal(okWebview.headers["cross-origin-resource-policy"], "cross-origin");

    // Token auth checks (strict X-Sidecar-Token header on ALL /api/* routes including /api/events)
    assert.equal((await daemon.request("GET", "/api/state")).status, 401);
    assert.equal((await daemon.request("GET", "/api/state", { "X-Sidecar-Token": "wrong" })).status, 401);
    assert.equal((await daemon.request("GET", `/api/state?token=${encodeURIComponent(daemon.token)}`)).status, 401);
    assert.equal((await daemon.request("GET", "/api/events")).status, 401);
    assert.equal((await daemon.request("GET", "/api/events", { "X-Sidecar-Token": "wrong" })).status, 401);
    assert.equal((await daemon.request("GET", `/api/events?token=${encodeURIComponent(daemon.token)}`)).status, 401);
  });

  await t.test("Daemon CRUD, GAP-04 400 rejection, SSE validation, and /_sidecar/new-conversation", async () => {
    const wsA = env.makeWorkspace("http-a");
    const wsB = env.makeWorkspace("http-b");
    const wsUninit = env.makeWorkspace("http-uninit");
    const auth = { "X-Sidecar-Token": daemon.token };

    const cA = await daemon.request("POST", "/api/projects/create", auth, { name: "HTTP A", workspacePath: wsA, goal: "gA" });
    assert.equal(cA.status, 200);
    assert.equal(cA.json.coordinatorSpawned, true);
    assert.ok(cA.json.config.coordinatorConversationId);
    const pidA = cA.json.config.projectId;

    const cB = await daemon.request("POST", "/api/projects/create", auth, { name: "HTTP B", workspacePath: wsB, goal: "gB" });
    assert.equal(cB.status, 200);
    assert.equal(cB.json.coordinatorSpawned, true);
    assert.ok(cB.json.config.coordinatorConversationId);
    assert.notEqual(cB.json.config.coordinatorConversationId, cA.json.config.coordinatorConversationId);
    assert.equal(db.loadProjectConfig(wsA).coordinatorConversationId, cA.json.config.coordinatorConversationId);
    const pidB = cB.json.config.projectId;

    await daemon.request("POST", "/api/projects/select", auth, { projectId: pidA });

    // Uninitialized workspacePath -> 400 on POST, GET /api/state, GET /api/events, /_sidecar/new-conversation
    const badUpd = await daemon.request("POST", "/api/settings/update", auth, { workspacePath: wsUninit, goal: "hacked" });
    assert.equal(badUpd.status, 400);
    assert.equal(db.loadProjectConfig(wsA).goal, "gA");

    const badConflict = await daemon.request("POST", "/api/settings/update", auth, { workspacePath: wsA, projectId: pidB, goal: "hacked" });
    assert.equal(badConflict.status, 400);

    const badState = await daemon.request("GET", `/api/state?workspacePath=${encodeURIComponent(wsUninit)}`, auth);
    assert.equal(badState.status, 400);

    const badEvents = await daemon.request("GET", `/api/events?workspacePath=${encodeURIComponent(wsUninit)}`, auth);
    assert.equal(badEvents.status, 400);

    const badNewConv = await daemon.request("POST", "/_sidecar/new-conversation", auth, {
      message: "bad",
      workspacePath: wsUninit
    });
    assert.equal(badNewConv.status, 400);

    // /_sidecar/new-conversation with host agentapi projectId succeeds and uses active workspace cwd
    const hostNewConv = await daemon.request("POST", "/_sidecar/new-conversation", auth, {
      message: "hello host",
      projectId: "host-agentapi-pid-999"
    });
    assert.equal(hostNewConv.status, 200);
    assert.equal(fs.realpathSync(hostNewConv.json.cwd), fs.realpathSync(wsA));
    assert.equal(hostNewConv.json.envPid, "host-agentapi-pid-999");

    // Valid API mutations
    const updOk = await daemon.request("POST", "/api/settings/update", auth, { workspacePath: wsA, goal: "updated-A" });
    assert.equal(updOk.status, 200);
    assert.equal(updOk.json.config.goal, "updated-A");

    const propOk = await daemon.request("POST", "/api/threads/propose", auth, {
      workspacePath: wsA,
      proposals: [{ title: "UI Task", description: "Do work", role: "explorer" }]
    });
    assert.equal(propOk.status, 200);
    assert.equal(propOk.json.threads.length, 1);
  });

  await t.test("GAP-14 & GAP-15: worktree API, batch start HTTP errors, executionBackend, routines edit, and UI controls", async () => {
    const wsWt = env.makeGitRepo("daemon-wt");
    db.createProject({ name: "Daemon WT", workspacePath: wsWt });
    const bound = db.bindRepository(wsWt, { localPath: wsWt, name: "daemon-wt" });
    db.updateProjectSettings(wsWt, {
      executionEngine: "subagent",
      defaultWorkspaceMode: "worktree",
      maxConcurrentThreads: 1
    });
    const auth = { "X-Sidecar-Token": daemon.token };

    // 1. /api/worktrees/action create -> status -> cleanup
    const wtCreate = await daemon.request("POST", "/api/worktrees/action", auth, {
      workspacePath: wsWt,
      action: "create",
      threadId: "t-api-wt",
      repoId: bound.repo_id
    });
    assert.equal(wtCreate.status, 200);
    assert.equal(wtCreate.json.created, true);
    assert.equal(fs.existsSync(wtCreate.json.worktreePath), true);

    const wtStatus = await daemon.request("POST", "/api/worktrees/action", auth, {
      workspacePath: wsWt,
      action: "status",
      threadId: "t-api-wt",
      repoId: bound.repo_id
    });
    assert.equal(wtStatus.status, 200);
    assert.equal(wtStatus.json.exists, true);

    const wtCleanup = await daemon.request("POST", "/api/worktrees/action", auth, {
      workspacePath: wsWt,
      action: "cleanup",
      threadId: "t-api-wt"
    });
    assert.equal(wtCleanup.status, 200);
    assert.equal(wtCleanup.json.cleanedUp, true);
    assert.equal(fs.existsSync(wtCreate.json.worktreePath), false);

    // 2. Single start sets execution_backend correctly ("headless" vs "subagent")
    const props = db.proposeThreads(wsWt, [
      { threadId: "t-be-head", title: "Headless Task", description: "Run", role: "explorer" },
      { threadId: "t-be-sub", title: "Subagent Task", description: "Run", role: "explorer" },
      { threadId: "t-be-q1", title: "Quota Task 1", description: "Run", role: "explorer" }
    ]);
    assert.equal(props.length, 3);

    const startHeadless = await daemon.request("POST", "/api/threads/action", auth, {
      workspacePath: wsWt,
      action: "start",
      threadId: "t-be-head",
      launchHeadless: true
    });
    assert.equal(startHeadless.status, 200);
    assert.equal(startHeadless.json.thread.execution_backend, "headless");

    // Resolve t-be-head so slot frees up; test start_selected partialFailure & 409 quota error
    db.updateThreadState(wsWt, { threadId: "t-be-head", uiBucket: "resolved" });

    const partialBatch = await daemon.request("POST", "/api/threads/action", auth, {
      workspacePath: wsWt,
      action: "start_selected",
      threadIds: ["t-be-sub", "t-be-q1"],
      executionBackend: "subagent",
      launchHeadless: false
    });
    assert.equal(partialBatch.status, 200);
    assert.equal(partialBatch.json.startedCount, 1);
    assert.equal(partialBatch.json.threads[0].execution_backend, "subagent");
    assert.equal(partialBatch.json.partialFailure, true);
    assert.equal(partialBatch.json.failures.length, 1);
    assert.equal(partialBatch.json.failures[0].code, "quota_exceeded");

    // Now slot is full (1/1): start_all must fail with HTTP 409, NOT 200 { startedCount: 0 }
    const fullQuotaBatch = await daemon.request("POST", "/api/threads/action", auth, {
      workspacePath: wsWt,
      action: "start_all",
      executionBackend: "subagent",
      launchHeadless: false
    });
    assert.equal(fullQuotaBatch.status, 409);
    assert.equal(fullQuotaBatch.json.startedCount, 0);
    assert.equal(fullQuotaBatch.json.failures[0].code, "quota_exceeded");

    // 3. Routine create, edit (routineId), disable (enabled: false), and workspaceMode: "worktree"
    const rtCreate = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsWt,
      name: "Nightly WT",
      cronExpr: "0 3 * * *",
      prompt: "Check repo",
      targetRole: "implementer",
      workspaceMode: "worktree",
      enabled: true
    });
    assert.equal(rtCreate.status, 200);
    const rid = rtCreate.json.routine.routine_id;
    assert.equal(rtCreate.json.routine.workspace_mode, "worktree");
    assert.equal(rtCreate.json.routine.enabled, 1);

    const rtEdit = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsWt,
      routineId: rid,
      name: "Nightly WT Edited",
      cronExpr: "30 4 * * *",
      prompt: "Check repo v2",
      targetRole: "verifier",
      workspaceMode: "worktree",
      enabled: false
    });
    assert.equal(rtEdit.status, 200);
    assert.equal(rtEdit.json.routine.routine_id, rid);
    assert.equal(rtEdit.json.routine.name, "Nightly WT Edited");
    assert.equal(rtEdit.json.routine.enabled, 0);

    // 3b. POST /api/routines/run-now (headless path) sets execution_backend='headless' and auto-provisions worktree
    db.updateProjectSettings(wsWt, { maxConcurrentThreads: 5, executionEngine: "headless" });
    const rtRunNow = await daemon.request("POST", "/api/routines/run-now", auth, {
      workspacePath: wsWt,
      routineId: rid
    });
    assert.equal(rtRunNow.status, 200);
    assert.equal(rtRunNow.json.thread.execution_backend, "headless");
    assert.ok(rtRunNow.json.thread.worktree_path, "run-now should auto-provision worktree for workspaceMode='worktree'");
    assert.equal(fs.existsSync(rtRunNow.json.thread.worktree_path), true);
    db.manageWorktree(wsWt, { action: "cleanup", threadId: rtRunNow.json.thread.thread_id });

    // 3c. Single start on workspaceMode='worktree' thread auto-provisions worktree
    const [wtTask] = db.proposeThreads(wsWt, [
      { threadId: "t-auto-wt-start", title: "Auto WT Start", description: "Work", role: "implementer", workspaceMode: "worktree", repoId: bound.repo_id }
    ]);
    const autoWtStart = await daemon.request("POST", "/api/threads/action", auth, {
      workspacePath: wsWt,
      action: "start",
      threadId: wtTask.thread_id,
      executionBackend: "subagent",
      launchHeadless: false
    });
    assert.equal(autoWtStart.status, 200);
    assert.ok(autoWtStart.json.thread.worktree_path);
    assert.equal(fs.existsSync(autoWtStart.json.thread.worktree_path), true);
    db.manageWorktree(wsWt, { action: "cleanup", threadId: wtTask.thread_id });

    // 4. UI markup & script parity checks for GAP-14 & GAP-15
    const uiHtml = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.html"), "utf8");
    const uiJs = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.js"), "utf8");
    for (const id of [
      'id="set-exec-engine"',
      'id="set-max-mem-chars"',
      'id="set-claim-ttl"',
      'id="set-match-ttl"',
      'id="pt-ws-mode"',
      'id="pt-repo"',
      'id="pt-owned-globs"',
      'id="rt-id"',
      'id="rt-ws-mode"',
      'id="rt-enabled"',
      'id="td-worktree-section"',
      'id="btn-td-wt-status"',
      'id="btn-td-wt-cleanup"'
    ]) {
      assert.ok(uiHtml.includes(id), `ui.html missing ${id}`);
    }
    assert.ok(uiHtml.includes('<option value="worktree">worktree</option>'));
    assert.ok(uiJs.includes("Unarchive"));
    assert.ok(uiJs.includes("webkitRelativePath"));
    assert.ok(uiJs.includes("relativePath:"));

    // 5. GAP-16: /api/library/upload preserves relative subpaths, disambiguates collisions, and rejects traversal
    const upA = await daemon.request("POST", "/api/library/upload", auth, {
      workspacePath: wsWt,
      filename: "a/notes.md",
      relativePath: "a/notes.md",
      textContent: "Notes A"
    });
    assert.equal(upA.status, 200);
    assert.equal(upA.json.item.rel_path, "library/inputs/a/notes.md");

    const upB = await daemon.request("POST", "/api/library/upload", auth, {
      workspacePath: wsWt,
      filename: "b/notes.md",
      relativePath: "b/notes.md",
      textContent: "Notes B"
    });
    assert.equal(upB.status, 200);
    assert.equal(upB.json.item.rel_path, "library/inputs/b/notes.md");

    const upB2 = await daemon.request("POST", "/api/library/upload", auth, {
      workspacePath: wsWt,
      filename: "b/notes.md",
      relativePath: "b/notes.md",
      textContent: "Notes B v2"
    });
    assert.equal(upB2.status, 200);
    assert.notEqual(upB2.json.item.rel_path, upB.json.item.rel_path);

    const upTrav = await daemon.request("POST", "/api/library/upload", auth, {
      workspacePath: wsWt,
      filename: "../outside.md",
      relativePath: "../outside.md",
      textContent: "escape"
    });
    assert.equal(upTrav.status, 400);
  });

  await t.test("GAP-17 & P3 #22: live SSE /api/events enforces header auth, emits snapshots on init and broadcast, and ui.js uses fetch SSE + pagehide", async () => {
    const http = require("node:http");
    const wsSse = env.makeWorkspace("daemon-sse");
    db.createProject({ name: "SSE Proj", workspacePath: wsSse });
    const auth = { "X-Sidecar-Token": daemon.token };

    // P3 #22: ?token= query authentication on /api/events MUST be rejected with HTTP 401
    const queryAuthRejected = await daemon.request(
      "GET",
      `/api/events?token=${encodeURIComponent(daemon.token)}&workspacePath=${encodeURIComponent(wsSse)}`
    );
    assert.equal(queryAuthRejected.status, 401, "GET /api/events?token= without X-Sidecar-Token header must return 401");

    // Set account memory first so initial SSE frame carries it
    const acctRes = await daemon.request("POST", "/api/memory/save-account", auth, {
      workspacePath: wsSse,
      content: "# Account Memory\nGAP-17 initial marker\n"
    });
    assert.equal(acctRes.status, 200);

    const frames = [];
    let waitForFrame = null;
    const nextFrame = () =>
      new Promise((resolve, reject) => {
        if (frames.length > 0) return resolve(frames.shift());
        const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE snapshot frame")), 5000);
        waitForFrame = (val) => {
          clearTimeout(timer);
          waitForFrame = null;
          resolve(val);
        };
      });

    const sseReq = http.request({
      hostname: "127.0.0.1",
      port: daemon.port,
      path: `/api/events?workspacePath=${encodeURIComponent(wsSse)}`,
      method: "GET",
      headers: {
        "X-Sidecar-Token": daemon.token,
        Accept: "text/event-stream"
      }
    });

    let sseResRef = null;
    let buf = "";
    const connected = new Promise((resolve, reject) => {
      sseReq.on("error", reject);
      sseReq.on("response", (res) => {
        sseResRef = res;
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers["content-type"] || ""), /text\/event-stream/);
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const rawBlock = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = rawBlock
              .split("\n")
              .find((l) => l.startsWith("data: "));
            if (dataLine) {
              const parsed = JSON.parse(dataLine.slice(6));
              if (waitForFrame) waitForFrame(parsed);
              else frames.push(parsed);
            }
          }
        });
        resolve();
      });
    });
    sseReq.end();

    try {
      await connected;
      // 1. Initial SSE snapshot includes accountMemoryContent and diagnostics
      const initSnap = await nextFrame();
      assert.equal(initSnap.initialized, true);
      assert.ok(String(initSnap.accountMemoryContent || "").includes("GAP-17 initial marker"));
      assert.ok(initSnap.diagnostics && typeof initSnap.diagnostics === "object");
      assert.ok(initSnap.diagnostics.connectors && initSnap.diagnostics.plugins);

      // 2. Mutation triggers broadcastSnapshot() which ALSO includes accountMemoryContent & diagnostics
      const updGoal = await daemon.request("POST", "/api/settings/update", auth, {
        workspacePath: wsSse,
        goal: "SSE-broadcast-verified"
      });
      assert.equal(updGoal.status, 200);

      const broadcastSnap = await nextFrame();
      assert.equal(broadcastSnap.config.goal, "SSE-broadcast-verified");
      assert.ok(String(broadcastSnap.accountMemoryContent || "").includes("GAP-17 initial marker"));
      assert.ok(broadcastSnap.diagnostics && typeof broadcastSnap.diagnostics === "object");
      assert.ok(broadcastSnap.diagnostics.connectors && broadcastSnap.diagnostics.plugins);
    } finally {
      try { sseReq.destroy(); } catch {}
      try { sseResRef?.destroy(); } catch {}
    }

    // 2b. Unpinned /api/events follows active project switches immediately (POST /api/projects/select)
    const wsSseB = env.makeWorkspace("daemon-sse-b");
    const createdB = db.createProject({ name: "SSE Proj B", workspacePath: wsSseB });
    const regSse = db.loadRegistry();
    const projA = regSse.projects.find((p) => db.sameWorkspacePath(p.workspacePath, wsSse));
    db.selectProject({ projectId: projA.projectId });

    const uFrames = [];
    let uWait = null;
    const nextUnpinned = () =>
      new Promise((resolve, reject) => {
        if (uFrames.length > 0) return resolve(uFrames.shift());
        const timer = setTimeout(() => reject(new Error("Timed out waiting for unpinned SSE frame")), 5000);
        uWait = (val) => {
          clearTimeout(timer);
          uWait = null;
          resolve(val);
        };
      });

    const uReq = http.request({
      hostname: "127.0.0.1",
      port: daemon.port,
      path: "/api/events",
      method: "GET",
      headers: {
        "X-Sidecar-Token": daemon.token,
        Accept: "text/event-stream"
      }
    });
    let uResRef = null;
    let uBuf = "";
    const uConn = new Promise((resolve, reject) => {
      uReq.on("error", reject);
      uReq.on("response", (res) => {
        uResRef = res;
        assert.equal(res.statusCode, 200);
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          uBuf += chunk;
          let idx;
          while ((idx = uBuf.indexOf("\n\n")) !== -1) {
            const rawBlock = uBuf.slice(0, idx);
            uBuf = uBuf.slice(idx + 2);
            const dataLine = rawBlock.split("\n").find((l) => l.startsWith("data: "));
            if (dataLine) {
              const parsed = JSON.parse(dataLine.slice(6));
              if (uWait) uWait(parsed);
              else uFrames.push(parsed);
            }
          }
        });
        resolve();
      });
    });
    uReq.end();

    try {
      await uConn;
      const uInit = await nextUnpinned();
      assert.equal(uInit.config.projectId, projA.projectId);

      const projBId = createdB.config.projectId;
      const selB = await daemon.request("POST", "/api/projects/select", auth, {
        projectId: projBId
      });
      assert.equal(selB.status, 200);

      const uSwitched = await nextUnpinned();
      assert.equal(uSwitched.config.projectId, projBId);
      assert.equal(uSwitched.config.name, "SSE Proj B");
      assert.ok(uSwitched.diagnostics && uSwitched.diagnostics.connectors);
    } finally {
      try { uReq.destroy(); } catch {}
      try { uResRef?.destroy(); } catch {}
    }

    // 3. ui.js header-authenticated fetch() SSE & bfcache-safe pagehide assertions
    const uiJs = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.js"), "utf8");
    assert.equal(uiJs.includes("new EventSource("), false, "ui.js must not use EventSource");
    assert.equal(uiJs.includes("beforeunload"), false, "ui.js must not register beforeunload (blocks bfcache)");
    assert.equal(/[?&]token=/.test(uiJs), false, "ui.js must never construct ?token= query URLs");
    assert.equal(/\.set\(\s*["']token["']/.test(uiJs), false, "ui.js must never set token query params");
    assert.ok(uiJs.includes("/api/events"));
    assert.ok(uiJs.includes('Accept: "text/event-stream"'));
    assert.ok(uiJs.includes('"X-Sidecar-Token"'));
    assert.ok(uiJs.includes("res.body.getReader"));
    assert.ok(uiJs.includes("closeStateSse"));
    assert.ok(uiJs.includes('window.addEventListener("pagehide", closeStateSse)'));
    assert.ok(uiJs.includes('window.addEventListener("pagehide", stopWorkingTimer)'));
  });

  await t.test("GAP-21: static ARIA tablist/tab roles, no openUri, renderSafeSnippet XSS/mark handling, and killed-worker steer guard", () => {
    const uiHtml = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.html"), "utf8");
    const uiJs = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.js"), "utf8");

    // 1. Static ARIA roles on tablist & all 6 tabs
    assert.ok(uiHtml.includes('id="main-tablist" role="tablist"'));
    for (const tabId of ["tab-overview", "tab-threads", "tab-library", "tab-memory", "tab-prs", "tab-settings"]) {
      assert.ok(
        uiHtml.includes(`role="tab" id="${tabId}"`),
        `Missing static role="tab" on ${tabId}`
      );
    }

    // 2. Non-existent window.sidecar.ui.openUri removed
    assert.equal(uiHtml.includes("openUri"), false, "ui.html must not reference non-existent sidecar.ui.openUri");
    assert.equal(uiJs.includes("openUri"), false, "ui.js must not reference non-existent sidecar.ui.openUri");

    // 3. Killed-worker steer guard throws (preserving input/modal) and disables form controls
    assert.ok(uiJs.includes('throw new Error(`Cannot steer killed Swarm worker @${thread.swarm_member_name}.`)'));
    assert.ok(uiJs.includes("if (steerInput) steerInput.disabled = isKilledSwarm;"));
    assert.ok(uiJs.includes("if (steerBtn) steerBtn.disabled = isKilledSwarm;"));
    assert.ok(uiHtml.includes('id="steer-form-hint"'));

    // 4. Execute extracted renderSafeSnippet in VM on both setHTML and DOM fallback paths
    const fnStart = uiJs.indexOf("function renderSafeSnippet(");
    const fnEnd = uiJs.indexOf("function formatElapsedSeconds(");
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnSrc = uiJs.slice(fnStart, fnEnd);

    // 4a. Native setHTML path preserves <mark> without pre-escaping
    let capturedHtml = null;
    let capturedOpts = null;
    const setHtmlSandbox = {
      Element: { prototype: { setHTML: () => {} } }
    };
    vm.runInNewContext(`${fnSrc}\nthis.renderSafeSnippet = renderSafeSnippet;`, setHtmlSandbox);
    setHtmlSandbox.renderSafeSnippet(
      {
        setHTML(html, opts) {
          capturedHtml = html;
          capturedOpts = opts;
        }
      },
      'Hello <mark>world</mark> &amp; <script>alert(1)</script>'
    );
    assert.ok(capturedHtml.includes("<mark>world</mark>"), "setHTML path must not pre-escape <mark>");
    assert.equal(capturedHtml.includes("&amp;amp;"), false, "setHTML path must not double-escape entities");
    assert.deepEqual(Array.from(capturedOpts.sanitizer.elements), ["code", "mark", "strong", "em"]);
    assert.deepEqual(Array.from(capturedOpts.sanitizer.attributes), []);

    // 4b. Fallback DOM tokenizer path preserves <mark>, strips <script> and <img onerror>, and drops attributes
    class MockNode {
      constructor(type, tagOrText) {
        this.type = type;
        this.tagName = type === "el" ? tagOrText.toUpperCase() : "";
        this.text = type === "text" ? tagOrText : "";
        this.children = [];
      }
      appendChild(c) {
        this.children.push(c);
        return c;
      }
      replaceChildren(...nodes) {
        this.children = nodes;
      }
    }
    const fallbackSandbox = {
      Element: { prototype: {} },
      document: {
        createElement: (tag) => new MockNode("el", tag),
        createTextNode: (txt) => new MockNode("text", txt)
      }
    };
    vm.runInNewContext(`${fnSrc}\nthis.renderSafeSnippet = renderSafeSnippet;`, fallbackSandbox);
    const container = new MockNode("el", "div");
    fallbackSandbox.renderSafeSnippet(
      container,
      'Match: <mark onclick="alert(1)">token</mark> &amp; &lt;script&gt; <script>alert(2)</script><img src=x onerror=alert(3)> <strong>ok</strong>'
    );
    const serialize = (n) =>
      n.type === "text" ? n.text : `<${n.tagName.toLowerCase()}>${n.children.map(serialize).join("")}</${n.tagName.toLowerCase()}>`;
    const rendered = container.children.map(serialize).join("");
    assert.equal(rendered, "<code>Match: <mark>token</mark> & <script>  <strong>ok</strong></code>");
    // Verify "& <script> " is a plain text node (not an element)
    const codeChildren = container.children[0].children;
    assert.equal(codeChildren[2].type, "text");
    assert.equal(codeChildren[2].text, " & <script> ");

    // 4c. Throwing setHTML (older Chromium Sanitizer signature) falls back cleanly to DOM tokenizer
    const throwingSandbox = {
      Element: { prototype: { setHTML: () => { throw new TypeError("Invalid Sanitizer"); } } },
      document: {
        createElement: (tag) => new MockNode("el", tag),
        createTextNode: (txt) => new MockNode("text", txt)
      }
    };
    vm.runInNewContext(`${fnSrc}\nthis.renderSafeSnippet = renderSafeSnippet;`, throwingSandbox);
    const fallbackContainer = new MockNode("el", "div");
    fallbackContainer.setHTML = () => { throw new TypeError("Invalid Sanitizer"); };
    throwingSandbox.renderSafeSnippet(fallbackContainer, "Safe <mark>hit</mark> &quot;q&quot;");
    assert.equal(fallbackContainer.children.map(serialize).join(""), '<code>Safe <mark>hit</mark> "q"</code>');
  });

  await t.test("GAP-22: /api/routines/upsert returns HTTP 400 on invalid inputs, dead code removed, and manifest/docs aligned", async () => {
    const wsVal = env.makeWorkspace("daemon-gap22");
    db.createProject({ name: "GAP22 Proj", workspacePath: wsVal });
    const auth = { "X-Sidecar-Token": daemon.token };

    const missingName = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsVal,
      cronExpr: "0 2 * * *",
      prompt: "Check"
    });
    assert.equal(missingName.status, 400);
    assert.match(missingName.json.error, /name/i);

    const missingCron = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsVal,
      name: "No Cron",
      prompt: "Check"
    });
    assert.equal(missingCron.status, 400);
    assert.match(missingCron.json.error, /cron/i);

    const missingPrompt = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsVal,
      name: "No Prompt",
      cronExpr: "0 2 * * *"
    });
    assert.equal(missingPrompt.status, 400);
    assert.match(missingPrompt.json.error, /prompt/i);

    const badWsMode = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsVal,
      name: "Bad Mode",
      cronExpr: "0 2 * * *",
      prompt: "Check",
      workspaceMode: "bogus"
    });
    assert.equal(badWsMode.status, 400);
    assert.match(badWsMode.json.error, /workspaceMode/i);

    const badCron = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsVal,
      name: "Bad Cron",
      cronExpr: "not-a-cron",
      prompt: "Check"
    });
    assert.equal(badCron.status, 400);
    assert.match(badCron.json.error, /cron/i);

    const validAlias = await daemon.request("POST", "/api/routines/upsert", auth, {
      workspacePath: wsVal,
      name: "Alias Cron",
      cronExpression: "15 3 * * *",
      prompt: "Run nightly",
      workspaceMode: "share"
    });
    assert.equal(validAlias.status, 200);
    assert.equal(validAlias.json.routine.cron_expr, "15 3 * * *");

    // Static checks for dead code removal & manifest/doc alignment
    const dbSrc = fs.readFileSync(path.join(env.REPO_ROOT, "server", "db.cjs"), "utf8");
    assert.equal(dbSrc.includes("last_manual_transition_at"), false);
    assert.equal(dbSrc.includes("matchesCronField"), false);

    const pluginJson = JSON.parse(fs.readFileSync(path.join(env.REPO_ROOT, "plugin.json"), "utf8"));
    assert.match(pluginJson.description, /Swarm-first/i);

    const prFixerMd = fs.readFileSync(path.join(env.REPO_ROOT, "agents", "project-pr-fixer.md"), "utf8");
    assert.equal(prFixerMd.includes("skills/pr-autofix-worker/SKILL.md"), false);

    const ragSkillMd = fs.readFileSync(path.join(env.REPO_ROOT, "skills", "contextual-rag-curator", "SKILL.md"), "utf8");
    assert.ok(ragSkillMd.includes("45 MB") && ragSkillMd.includes("200 MB"));
  });

  await t.test("M1-M3 UI Overhaul & Security Finalization regression suite (CSP, daemon, HTML, CSS, JS)", async () => {
    const uiDir = path.join(env.REPO_ROOT, "sidecars", "project_hub");
    const daemonSrc = fs.readFileSync(path.join(uiDir, "daemon.cjs"), "utf8");
    const uiHtml = fs.readFileSync(path.join(uiDir, "ui.html"), "utf8");
    const uiCss = fs.readFileSync(path.join(uiDir, "ui.css"), "utf8");
    const uiJs = fs.readFileSync(path.join(uiDir, "ui.js"), "utf8");

    // 1. Strict CSP & daemon.cjs hardening (P3 #19, #20, #22)
    const htmlRes = await daemon.request("GET", "/ui.html");
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers["content-security-policy"] || "";
    const nonce = csp.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    assert.ok(nonce, `Missing script-src nonce in CSP: ${csp}`);
    assert.equal(csp.includes("unsafe-inline"), false, `CSP must not include unsafe-inline: ${csp}`);
    assert.equal(csp.includes("unsafe-eval"), false, `CSP must not include unsafe-eval: ${csp}`);
    assert.ok(csp.includes(`style-src 'self' 'nonce-${nonce}'`));
    assert.ok(csp.includes(`style-src-elem 'self' 'nonce-${nonce}'`));
    assert.ok(csp.includes("style-src-attr 'none'"));
    assert.ok(csp.includes("require-trusted-types-for 'script'"));
    assert.ok(csp.includes("base-uri 'none'"));
    assert.equal(htmlRes.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");

    const assetRes = await daemon.request("GET", "/ui.css");
    assert.equal(assetRes.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(assetRes.headers["permissions-policy"], "camera=(), geolocation=(), microphone=()");

    const injectStart = daemonSrc.indexOf("function injectSidecarBootstrap(");
    const injectEnd = daemonSrc.indexOf("function decodeHeaderText(");
    assert.ok(injectStart > 0 && injectEnd > injectStart);
    const injectBody = daemonSrc.slice(injectStart, injectEnd);
    assert.equal(injectBody.includes("/<script\\b"), false, "Legacy regex <script> nonce rewriting must be removed");
    assert.equal(injectBody.includes("/<style\\b"), false, "Legacy regex <style> nonce rewriting must be removed");
    assert.ok(injectBody.includes('replaceAll("__CSP_NONCE__"'), "Literal __CSP_NONCE__ placeholder replacement must remain");
    assert.equal(daemonSrc.includes("allowQueryToken"), false, "allowQueryToken query-auth backdoor must be removed");
    assert.equal(daemonSrc.includes("'unsafe-inline'"), false, "daemon.cjs must not emit 'unsafe-inline' in CSP");

    // 2. ui.html invariants (M2-B)
    assert.equal(/\bstyle\s*=/i.test(uiHtml), false, "ui.html must have zero inline style= attributes");
    assert.equal(/<style\b/i.test(uiHtml), false, "ui.html must have zero <style> tags");
    assert.equal(/\bon[a-z]+\s*=/i.test(uiHtml), false, "ui.html must have zero inline on*= event handlers");
    const htmlScripts = [...uiHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.equal(htmlScripts.length, 2, "ui.html must have zero inline <script> blocks (only /preload.js and /ui.js)");
    for (const m of htmlScripts) {
      assert.ok(/\bsrc=/i.test(m[1]));
      assert.equal(m[2].trim(), "");
    }
    assert.ok(uiHtml.includes('<meta name="text-scale" content="scale">'), "Missing text-scale meta tag");
    for (const requiredId of [
      "initial-loading",
      "dlg-confirm",
      "toast-region",
      "set-theme-mode",
      "settings-sticky-bar",
      "topbar-overflow-menu"
    ]) {
      assert.ok(uiHtml.includes(`id="${requiredId}"`), `ui.html missing #${requiredId}`);
    }
    assert.equal((uiHtml.match(/<ul\b/gi) || []).length, 14, "ui.html must have 14 semantic <ul> lists");
    assert.equal(
      (uiHtml.match(/<select\b[^>]*data-model-catalog\b/gi) || []).length,
      8,
      "ui.html must have 8 data-model-catalog <select> elements"
    );

    // 3. ui.css invariants (M2-A)
    assert.ok(uiCss.includes("@layer"), "ui.css missing @layer cascade architecture");
    assert.ok(uiCss.includes("@container"), "ui.css missing @container queries");
    assert.ok(uiCss.includes("@starting-style"), "ui.css missing @starting-style");
    assert.ok(uiCss.includes("transition-behavior: allow-discrete"), "ui.css missing transition-behavior: allow-discrete");
    assert.match(uiCss, /@media\s*\(forced-colors:\s*active\)/, "ui.css missing forced-colors media query");
    assert.match(uiCss, /@media\s*\(prefers-contrast:\s*more\)/, "ui.css missing prefers-contrast: more media query");
    assert.equal(/font-size:\s*[0-9.]+px\b/i.test(uiCss), false, "ui.css must have zero px font-size declarations");
    assert.equal(/\.stats-row\b/.test(uiCss), false, "ui.css must have zero legacy .stats-row rules");
    assert.equal(uiCss.includes("color-mix(in srgb"), false, "ui.css must use oklch instead of color-mix(in srgb)");
    assert.ok(uiCss.includes("--warn-light: #825600"), "ui.css missing WCAG AA #825600 light warn token");
    assert.match(uiCss, /\.badge\.warn\s*\{[^}]*color:\s*var\(--ph-warn\)/, ".badge.warn must bind color to --ph-warn (#825600 in light mode)");
    assert.ok(uiCss.includes(':root[data-theme-mode="light"]'), "ui.css missing explicit light theme selector");

    // 4. ui.js invariants (M2-C & M3)
    assert.equal(/\bopenThreadDetail\s*\(/.test(uiJs), false, "ui.js must have zero openThreadDetail() calls");
    const enterHandlerStart = uiJs.indexOf('document.addEventListener("keydown"');
    const enterHandlerEnd = uiJs.indexOf("function openNewProjectDialog(");
    assert.ok(enterHandlerStart > 0 && enterHandlerEnd > enterHandlerStart);
    const enterHandlerSrc = uiJs.slice(enterHandlerStart, enterHandlerEnd);
    const composingIdx = enterHandlerSrc.indexOf("e.isComposing");
    const preventIdx = enterHandlerSrc.indexOf("e.preventDefault()");
    assert.ok(composingIdx > 0 && preventIdx > composingIdx, "IME isComposing guard must run before e.preventDefault()");

    for (const requiredToken of [
      "MODEL_CATALOG",
      "withButtonBusy",
      "validateFormControls",
      "dataset.themeMode",
      "formatTimestampEl",
      "snippetSpans",
      "application/octet-stream"
    ]) {
      assert.ok(uiJs.includes(requiredToken), `ui.js missing ${requiredToken}`);
    }

    const syntaxCheck = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: uiJs,
      encoding: "utf8"
    });
    assert.equal(syntaxCheck.status, 0, `ui.js ES module check failed: ${syntaxCheck.stderr || syntaxCheck.stdout}`);

    // 5. Phase 2 UI redesign regression guards (CSP zero .style, cascade invariants, progressive disclosure)
    assert.equal(/\.style\./.test(uiJs), false, "ui.js must have zero el.style.* inline mutations (style-src-attr 'none')");
    assert.equal(/\bcssText\b|setAttribute\(\s*["']style["']/.test(uiJs), false, "ui.js must not write inline style attributes");
    assert.ok(uiCss.includes('[data-toast-slot="0"]'), "ui.css missing [data-toast-slot] CSP-safe toast offsets");
    assert.ok(uiCss.includes(".btn-quiet-danger"), "ui.css missing .btn-quiet-danger class");
    assert.ok(uiCss.includes(".sb-roster-bar"), "ui.css missing .sb-roster-bar class");
    assert.ok(uiCss.includes("@container topbar"), "ui.css missing @container topbar collapse rule");
    assert.match(uiHtml, /class="topbar-secondary-inline"/, "topbar-secondary-inline must not carry .cluster-sm utility override");
    assert.equal(/<fieldset\b[^>]*\bp-0\b/.test(uiHtml), false, "Settings <fieldset> must not carry .p-0 utility override");
    const settingsFormStart = uiHtml.indexOf('id="form-settings"');
    const settingsPanelEnd = uiHtml.indexOf("<!-- MODAL: New Project -->");
    assert.ok(settingsFormStart > 0 && settingsPanelEnd > settingsFormStart);
    const settingsHtml = uiHtml.slice(settingsFormStart, settingsPanelEnd);
    const settingsDetailsMatches = [...settingsHtml.matchAll(/<details\b([^>]*)class="card settings-section"([^>]*)>/g)];
    assert.equal(settingsDetailsMatches.length, 6, "Settings must have 6 collapsible <details class=\"card settings-section\"> sections");
    assert.ok(/\bopen\b/.test(settingsDetailsMatches[0][0]), "Settings Section 1 must open by default");
    for (let i = 1; i < settingsDetailsMatches.length; i++) {
      assert.equal(/\bopen\b/.test(settingsDetailsMatches[i][0]), false, `Settings Section ${i + 1} must start collapsed`);
    }
    assert.ok(uiHtml.includes('id="sb-roster" class="sb-roster-bar"'), "Swarm Board roster must use .sb-roster-bar");
    assert.ok(uiHtml.includes('id="td-meta" class="muted mono pre-wrap"'), "#td-meta must include .pre-wrap");
    assert.ok(
      uiCss.indexOf(".context-card-sub {") > 0 &&
        uiCss.indexOf("@container panel (max-width: 26rem)") > uiCss.indexOf(".context-card-sub {"),
      "Narrow 3-column .context-grid container query must appear after base .context-card rules"
    );
    assert.ok(uiHtml.includes('id="acct-mem-heading"') && uiHtml.includes('aria-labelledby="acct-mem-heading"'), "ACCOUNT_MEMORY summary must avoid nested <label> swallowing clicks");
  });

  await t.test("Cross-site iframe SameSite=Lax gateway 401 asset recovery, native no-op, error UX, and safe reload", async () => {
    const htmlRes = await daemon.request("GET", "/ui.html?token=gap09-suite-secret-token");
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers["content-security-policy"] || "";
    const nonce = csp.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    assert.ok(nonce, "Missing nonce in CSP");
    const m = htmlRes.body.match(new RegExp(`<script nonce="${nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">([\\s\\S]*?)<\\/script>`));
    assert.ok(m && m[1], "Missing nonced inline bootstrap script in /ui.html");
    const bootstrapCode = m[1];

    function makeBootstrapSandbox({ fetchImpl, readyState = "loading" }) {
      const docListeners = new Map();
      const winListeners = new Map();
      const appended = [];
      const replayedMessages = [];
      const createdPolicies = [];
      const loadingEl = {
        id: "initial-loading",
        hidden: false,
        attrs: { "aria-busy": "true" },
        textContent: "Loading Project Hub…",
        removeAttribute(k) { delete this.attrs[k]; }
      };
      let replacedUrl = null;

      function addL(map, type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      }
      function rmL(map, type, fn) {
        map.get(type)?.delete(fn);
      }
      function emit(map, type, ev) {
        for (const fn of [...(map.get(type) || [])]) fn(ev);
      }

      const sandbox = {
        URL,
        Promise,
        Error,
        MessageEvent: class MessageEvent {
          constructor(type, init = {}) {
            this.type = type;
            this.data = init.data;
          }
        },
        fetch: fetchImpl,
        location: { href: `http://127.0.0.1:${daemon.port}/ui.html?token=${daemon.token}` },
        history: { replaceState: (_s, _t, u) => { replacedUrl = u; } },
        trustedTypes: {
          createPolicy(name, rules) {
            createdPolicies.push(name);
            return {
              createScript(s) {
                return { __trustedScript: true, value: rules.createScript(s) };
              }
            };
          }
        },
        addEventListener: (t, fn) => addL(winListeners, t, fn),
        removeEventListener: (t, fn) => rmL(winListeners, t, fn),
        dispatchEvent: (ev) => {
          replayedMessages.push(ev.data);
          emit(winListeners, ev.type, ev);
          return true;
        },
        document: {
          readyState,
          head: {
            appendChild(el) {
              appended.push(el);
              if (el.tagName === "SCRIPT" && el.attrs["data-agy-fallback"] === "/preload.js") {
                sandbox.sidecar = { ready: true };
              }
              if (el.tagName === "SCRIPT" && el.attrs["data-agy-fallback"] === "/ui.js") {
                sandbox.__AGY_PROJECT_HUB_BOOTED__ = true;
              }
              return el;
            }
          },
          documentElement: null,
          createElement(tag) {
            return {
              tagName: tag.toUpperCase(),
              nonce: "",
              type: "",
              attrs: {},
              textContent: "",
              setAttribute(k, v) { this.attrs[k] = String(v); },
              getAttribute(k) { return this.attrs[k] ?? null; }
            };
          },
          getElementById(id) {
            return id === "initial-loading" ? loadingEl : null;
          },
          querySelector() {
            return null;
          },
          addEventListener: (t, fn) => addL(docListeners, t, fn)
        }
      };
      sandbox.document.documentElement = sandbox.document.head;
      sandbox.window = sandbox;

      return {
        sandbox,
        appended,
        replayedMessages,
        createdPolicies,
        loadingEl,
        getReplacedUrl: () => replacedUrl,
        emitDoc: (type, ev) => emit(docListeners, type, ev),
        emitWin: (type, ev) => emit(winListeners, type, ev)
      };
    }

    // 1. Cross-site iframe 401 failure -> authenticated X-Sidecar-Token recovery + Trusted Types + message replay
    const fetchedPaths = [];
    const expectedCss = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.css"), "utf8");
    const sb1 = makeBootstrapSandbox({
      fetchImpl: async (reqPath, opts = {}) => {
        const hdrTok = opts.headers && (opts.headers["X-Sidecar-Token"] || opts.headers["x-sidecar-token"]);
        if (hdrTok !== daemon.token) {
          return { ok: false, status: 401, text: async () => "unauthorized" };
        }
        fetchedPaths.push(reqPath);
        const r = await daemon.request("GET", reqPath);
        return { ok: r.status === 200, status: r.status, text: async () => r.body };
      }
    });
    vm.runInNewContext(bootstrapCode, sb1.sandbox);
    assert.equal(sb1.getReplacedUrl(), `http://127.0.0.1:${daemon.port}/ui.html`, "Bootstrap must strip ?token= from URL");

    // Simulate gateway 401 errors on static tags + early host postMessages
    sb1.emitDoc("error", { target: { tagName: "LINK", getAttribute: (k) => (k === "href" ? "/ui.css" : null) } });
    sb1.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/preload.js" : null) } });
    sb1.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/ui.js" : null) } });
    sb1.emitWin("message", { data: { type: "theme-change", payload: { cssVariables: { "--background": "#0d1117" } } } });
    sb1.emitWin("message", { data: { type: "workspace-change", payload: { workspaceUris: ["file:///tmp/ws"] } } });

    sb1.sandbox.document.readyState = "interactive";
    sb1.emitDoc("DOMContentLoaded", {});
    await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(new Set(fetchedPaths), new Set(["/ui.css", "/preload.js", "/ui.js"]));
    assert.deepEqual(sb1.createdPolicies, ["agy-sidecar-bootstrap"]);

    const styleEl = sb1.appended.find((el) => el.tagName === "STYLE");
    const scriptEls = sb1.appended.filter((el) => el.tagName === "SCRIPT");
    assert.ok(styleEl, "Fallback <style> must be appended for /ui.css");
    assert.equal(styleEl.nonce, nonce);
    assert.equal(styleEl.attrs.nonce, nonce);
    assert.equal(styleEl.textContent, expectedCss);

    assert.equal(scriptEls.length, 2, "Must inject both /preload.js and /ui.js");
    assert.equal(scriptEls[0].attrs["data-agy-fallback"], "/preload.js");
    assert.equal(scriptEls[0].type, "");
    assert.equal(scriptEls[0].nonce, nonce);
    assert.equal(scriptEls[0].textContent.__trustedScript, true);
    assert.equal(scriptEls[1].attrs["data-agy-fallback"], "/ui.js");
    assert.equal(scriptEls[1].type, "module");
    assert.equal(scriptEls[1].nonce, nonce);
    assert.equal(scriptEls[1].textContent.__trustedScript, true);
    assert.equal(sb1.replayedMessages.length, 2, "Early theme-change and workspace-change messages must be replayed");

    // 2. Native load (top-level / cookie-enabled) -> zero fallback fetches or injected elements
    const nativeFetches = [];
    const sb2 = makeBootstrapSandbox({
      fetchImpl: async (reqPath) => {
        nativeFetches.push(reqPath);
        return { ok: true, status: 200, text: async () => "" };
      }
    });
    vm.runInNewContext(bootstrapCode, sb2.sandbox);
    sb2.sandbox.sidecar = { ready: true };
    sb2.sandbox.__AGY_PROJECT_HUB_BOOTED__ = true;
    sb2.emitDoc("load", { target: { tagName: "LINK", getAttribute: (k) => (k === "href" ? "/ui.css" : null) } });
    sb2.emitDoc("load", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/preload.js" : null) } });
    sb2.emitDoc("load", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/ui.js" : null) } });
    sb2.sandbox.document.readyState = "interactive";
    sb2.emitDoc("DOMContentLoaded", {});
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(nativeFetches.length, 0, "Native cookie-enabled load must not trigger duplicate fallback fetches");
    assert.equal(sb2.appended.length, 0, "Native load must not inject fallback elements");

    // 3. Authenticated fallback failure surfaces error in #initial-loading instead of spinning forever (zero unhandled rejections)
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const sb3 = makeBootstrapSandbox({
        fetchImpl: async () => ({ ok: false, status: 500, text: async () => "server error" })
      });
      vm.runInNewContext(bootstrapCode, sb3.sandbox);
      sb3.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/preload.js" : null) } });
      sb3.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/ui.js" : null) } });
      sb3.sandbox.document.readyState = "interactive";
      sb3.emitDoc("DOMContentLoaded", {});
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sb3.loadingEl.attrs["aria-busy"], undefined);
      assert.match(sb3.loadingEl.textContent, /Failed to load Project Hub UI/i);

      // 4. /preload.js 500 failure must NOT block /ui.js from booting, and early theme vars must still be preserved
      const sb4 = makeBootstrapSandbox({
        fetchImpl: async (reqPath, opts = {}) => {
          const hdrTok = opts.headers && (opts.headers["X-Sidecar-Token"] || opts.headers["x-sidecar-token"]);
          if (hdrTok !== daemon.token) return { ok: false, status: 401, text: async () => "unauthorized" };
          if (reqPath === "/preload.js") return { ok: false, status: 500, text: async () => "preload down" };
          const r = await daemon.request("GET", reqPath);
          return { ok: r.status === 200, status: r.status, text: async () => r.body };
        }
      });
      vm.runInNewContext(bootstrapCode, sb4.sandbox);
      sb4.emitWin("message", { data: { type: "theme-change", payload: { cssVariables: { "--background": "#11161c" } } } });
      sb4.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/preload.js" : null) } });
      sb4.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/ui.js" : null) } });
      sb4.sandbox.document.readyState = "interactive";
      sb4.emitDoc("DOMContentLoaded", {});
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(sb4.sandbox.__AGY_PROJECT_HUB_BOOTED__, true, "/ui.js must still boot even if /preload.js returns 500");
      assert.equal(sb4.sandbox.__AGY_EARLY_THEME_VARS__?.["--background"], "#11161c");

      // 5. Boot watchdog surfaces error in #initial-loading when async /ui.js module throws before setting __AGY_PROJECT_HUB_BOOTED__
      const watchdogTimers = [];
      const sb5 = makeBootstrapSandbox({
        fetchImpl: async (reqPath) => ({ ok: true, status: 200, text: async () => (reqPath === "/ui.js" ? "throw new Error('boom')" : "") })
      });
      sb5.sandbox.setTimeout = (fn) => { watchdogTimers.push(fn); return watchdogTimers.length; };
      sb5.sandbox.document.head.appendChild = (el) => {
        sb5.appended.push(el);
        // Simulate async module crash: do NOT set __AGY_PROJECT_HUB_BOOTED__, emit window error instead
        if (el.tagName === "SCRIPT" && el.attrs["data-agy-fallback"] === "/ui.js") {
          sb5.emitWin("error", { error: new Error("UI_CRASH_BEFORE_BOOT"), message: "UI_CRASH_BEFORE_BOOT" });
        }
        return el;
      };
      vm.runInNewContext(bootstrapCode, sb5.sandbox);
      sb5.sandbox.sidecar = { ready: true };
      sb5.emitDoc("load", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/preload.js" : null) } });
      sb5.emitDoc("error", { target: { tagName: "SCRIPT", getAttribute: (k) => (k === "src" ? "/ui.js" : null) } });
      sb5.sandbox.document.readyState = "interactive";
      sb5.emitDoc("DOMContentLoaded", {});
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(watchdogTimers.length >= 1, "Boot watchdog timer must be armed after /ui.js fallback injection");
      for (const fn of watchdogTimers) fn();
      assert.equal(sb5.loadingEl.attrs["aria-busy"], undefined);
      assert.match(sb5.loadingEl.textContent, /UI_CRASH_BEFORE_BOOT/);

      assert.equal(unhandled.length, 0, `Bootstrap must never emit unhandled promise rejections, got: ${unhandled.join("; ")}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 6. ui.js boot marker & cross-site/cookie-safe reload invariants
    const uiJs = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.js"), "utf8");
    const bootMarkerIdx = uiJs.indexOf("window.__AGY_PROJECT_HUB_BOOTED__ = true;");
    const initialRefreshIdx = uiJs.lastIndexOf("refreshState(false)");
    assert.ok(bootMarkerIdx > 0 && initialRefreshIdx > bootMarkerIdx, "Boot marker must be set after synchronous setup right before top-level refreshState(false)");
    assert.ok(bootMarkerIdx > 1000, "Boot marker must not be set on line 1 before synchronous top-level initialization completes");
    assert.ok(uiJs.includes('function reloadPageSafely(reason = "hot-reload")'));
    assert.ok(uiJs.includes('reloadPageSafely("auth")'));
    assert.ok(uiJs.includes('reloadPageSafely("hot-reload")'));
    assert.ok(uiJs.includes('fetchWithTimeout("/ui.html", { headers: buildAuthHeaders(false), cache: "no-store" }'));
  });

  await t.test("Coordinator Auto-Spawn: POST /api/projects/create (--title, --model, host ANTIGRAVITY_PROJECT_ID, 400 invalid ID, concurrency, GAP-18, Refinement #2)", async () => {
    const auth = { "X-Sidecar-Token": daemon.token };
    const readLogs = () =>
      fs.existsSync(agentLogPath)
        ? fs
            .readFileSync(agentLogPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];

    // 1. Invalid coordinatorConversationId on uninitialized workspace -> 400 without creating coordinator_spawn.lock
    const wsInvalid = env.makeWorkspace("http-invalid-coord");
    const badCreate = await daemon.request("POST", "/api/projects/create", auth, {
      name: "Invalid Coord",
      workspacePath: wsInvalid,
      coordinatorConversationId: "bad id with spaces!"
    });
    assert.equal(badCreate.status, 400);
    assert.equal(fs.existsSync(path.join(wsInvalid, ".agy-project", "state", "coordinator_spawn.lock")), false);
    assert.equal(fs.existsSync(path.join(wsInvalid, ".agy-project", "config.json")), false);

    // 2. --title, omitted --model when inherit, hostProjectId forwarding (not cfg.projectId), and Turn-1 self-bootstrap prompt
    const beforeCount1 = readLogs().length;
    const wsSpawn1 = env.makeWorkspace("http-auto-spawn-1");
    const res1 = await daemon.request("POST", "/api/projects/create", auth, {
      name: "Spawn Alpha",
      workspacePath: wsSpawn1,
      goal: "Ship feature",
      hostProjectId: "host-ls-proj-123"
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.json.coordinatorSpawned, true);
    assert.equal(res1.json.coordinatorStatus, "spawned");
    assert.ok(res1.json.coordinatorConversationId);
    const logsAfter1 = readLogs();
    assert.equal(logsAfter1.length, beforeCount1 + 1);
    const last1 = logsAfter1[logsAfter1.length - 1];
    assert.equal(last1.envPid, "host-ls-proj-123");
    assert.notEqual(last1.envPid, res1.json.config.projectId);
    assert.ok(last1.args.includes("--title"));
    assert.equal(last1.args[last1.args.indexOf("--title") + 1], "Spawn Alpha Coordinator");
    assert.equal(last1.args.some((a) => a.startsWith("--model=")), false, "inherit coordinatorModel must omit --model");
    const prompt1 = last1.args[last1.args.length - 1];
    assert.ok(prompt1.includes("get_project_overview"));

    // 3. Re-creating on already-bound workspace returns already_bound with 0 new spawns
    const resRe = await daemon.request("POST", "/api/projects/create", auth, {
      name: "Spawn Alpha",
      workspacePath: wsSpawn1
    });
    assert.equal(resRe.status, 200);
    assert.equal(resRe.json.coordinatorAlreadyBound, true);
    assert.equal(resRe.json.coordinatorSpawned, false);
    assert.equal(resRe.json.coordinatorStatus, "already_bound");
    assert.equal(resRe.json.coordinatorConversationId, res1.json.coordinatorConversationId);
    assert.equal(readLogs().length, logsAfter1.length);

    // 4. --model=<coordinatorModel> forwarded when configured
    const wsModel = env.makeWorkspace("http-auto-model");
    const createdModel = await daemon.request("POST", "/api/projects/create", auth, {
      name: "Model Proj",
      workspacePath: wsModel,
      autoStartCoordinator: false
    });
    assert.equal(createdModel.status, 200);
    assert.equal(createdModel.json.coordinatorStatus, "skipped");
    assert.equal(createdModel.json.coordinatorConversationId, null);
    db.updateProjectSettings(wsModel, { models: { coordinatorModel: "pro" } });

    const beforeModelLogs = readLogs().length;
    const ensuredModel = await daemon.request("POST", "/api/coordinator/ensure", auth, {
      workspacePath: wsModel,
      hostProjectId: "host-ls-proj-model"
    });
    assert.equal(ensuredModel.status, 200);
    assert.equal(ensuredModel.json.spawned, true);
    const logsModel = readLogs();
    assert.equal(logsModel.length, beforeModelLogs + 1);
    assert.ok(logsModel[logsModel.length - 1].args.includes("--model=pro"));
    assert.equal(logsModel[logsModel.length - 1].envPid, "host-ls-proj-model");

    // 5. Lock idempotency & concurrency (two concurrent ensure + autoSpawn:false -> callCount === 1)
    const wsConc = env.makeWorkspace("http-conc-lock");
    await daemon.request("POST", "/api/projects/create", auth, {
      name: "Conc Lock",
      workspacePath: wsConc,
      autoStartCoordinator: false
    });
    const beforeConc = readLogs().length;
    const [e1, e2, eFalse] = await Promise.all([
      daemon.request("POST", "/api/coordinator/ensure", auth, { workspacePath: wsConc }),
      daemon.request("POST", "/api/coordinator/ensure", auth, { workspacePath: wsConc }),
      daemon.request("POST", "/api/coordinator/ensure", auth, { workspacePath: wsConc, autoSpawn: false })
    ]);
    assert.equal(e1.status, 200);
    assert.equal(e2.status, 200);
    assert.equal(e1.json.coordinatorConversationId, e2.json.coordinatorConversationId);
    if (eFalse.status === 200) {
      assert.equal(eFalse.json.coordinatorConversationId, e1.json.coordinatorConversationId);
    }
    assert.equal(readLogs().length - beforeConc, 1, "Concurrent /api/coordinator/ensure calls must invoke agentapi exactly once");

    // 6. GAP-18 non-stealing when hostConversationId is supplied without bindCurrentAsCoordinator
    const wsExisting = env.makeWorkspace("http-gap18-existing");
    await daemon.request("POST", "/api/projects/create", auth, {
      name: "Existing Owner",
      workspacePath: wsExisting,
      coordinatorConversationId: "chat-existing-host"
    });
    const wsNewA = env.makeWorkspace("http-gap18-a");
    const wsNewB = env.makeWorkspace("http-gap18-b");
    const gA = await daemon.request("POST", "/api/projects/create", auth, {
      name: "GAP18 A",
      workspacePath: wsNewA,
      hostConversationId: "chat-existing-host"
    });
    const gB = await daemon.request("POST", "/api/projects/create", auth, {
      name: "GAP18 B",
      workspacePath: wsNewB,
      hostConversationId: "chat-existing-host"
    });
    assert.equal(gA.json.coordinatorSpawned, true);
    assert.equal(gB.json.coordinatorSpawned, true);
    assert.notEqual(gA.json.coordinatorConversationId, "chat-existing-host");
    assert.notEqual(gB.json.coordinatorConversationId, "chat-existing-host");
    assert.notEqual(gA.json.coordinatorConversationId, gB.json.coordinatorConversationId);
    assert.equal(db.loadProjectConfig(wsExisting).coordinatorConversationId, "chat-existing-host");

    // 7. Refinement #2: partial-init config.json-only reports already_bound, and explicit override reports bound_explicit
    const wsPartial = env.makeWorkspace("http-partial-init");
    fs.mkdirSync(path.join(wsPartial, ".agy-project"), { recursive: true });
    fs.writeFileSync(
      path.join(wsPartial, ".agy-project", "config.json"),
      JSON.stringify({ projectId: "p-partial-http", name: "Partial HTTP", coordinatorConversationId: "conv-partial-http", status: "active" }),
      "utf8"
    );
    const pRes1 = await daemon.request("POST", "/api/projects/create", auth, {
      name: "Partial HTTP",
      workspacePath: wsPartial
    });
    assert.equal(pRes1.status, 200);
    assert.equal(pRes1.json.coordinatorAlreadyBound, true);
    assert.equal(pRes1.json.coordinatorStatus, "already_bound");
    assert.equal(pRes1.json.coordinatorConversationId, "conv-partial-http");

    const pRes2 = await daemon.request("POST", "/api/projects/create", auth, {
      name: "Partial HTTP",
      workspacePath: wsPartial,
      coordinatorConversationId: "conv-override-http"
    });
    assert.equal(pRes2.status, 200);
    assert.equal(pRes2.json.coordinatorStatus, "bound_explicit");
    assert.equal(pRes2.json.coordinatorConversationId, "conv-override-http");
  });

  await t.test("Coordinator Auto-Spawn: non-fatal HTTP 200 degradation on ENOENT & ETIMEDOUT + /api/coordinator/ensure retry", async () => {
    // 1. ENOENT degradation
    const envEnoent = createTestEnv("agy-t06-enoent-");
    const dEnoent = await envEnoent.startDaemon({
      ANTIGRAVITY_AGENTAPI_EXE: "/nonexistent/agentapi-missing-bin",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "tok-enoent"
    });
    try {
      const ws = envEnoent.makeWorkspace("ws-enoent");
      const r = await dEnoent.request("POST", "/api/projects/create", { "X-Sidecar-Token": dEnoent.token }, {
        name: "ENOENT Proj",
        workspacePath: ws
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.coordinatorSpawned, false);
      assert.equal(r.json.spawnFailed, true);
      assert.equal(r.json.coordinatorStatus, "spawn_failed");
      assert.equal(r.json.config.coordinatorConversationId, null);
    } finally {
      await dEnoent.stop();
      await envEnoent.cleanup();
    }

    // 2. ETIMEDOUT degradation + retry with working agentapi
    const envTout = createTestEnv("agy-t06-tout-");
    const modePath = path.join(envTout.tmpRoot, "mode.txt");
    fs.writeFileSync(modePath, "sleep", "utf8");
    const toggleFake = envTout.createFakeAgentApi(`#!/usr/bin/env node
const fs = require("node:fs");
const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();
if (mode === "sleep") {
  setTimeout(() => console.log(JSON.stringify({ ok: true, conversationId: "conv-too-late" })), 2500);
} else {
  console.log(JSON.stringify({ ok: true, conversationId: "conv-retry-ok" }));
}
`);
    const dTout = await envTout.startDaemon({
      ANTIGRAVITY_AGENTAPI_EXE: toggleFake,
      AGY_AGENTAPI_TIMEOUT_MS: "650",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "tok-tout"
    });
    try {
      const ws = envTout.makeWorkspace("ws-tout");
      const auth = { "X-Sidecar-Token": dTout.token };
      const r = await dTout.request("POST", "/api/projects/create", auth, {
        name: "Timeout Proj",
        workspacePath: ws
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.coordinatorSpawned, false);
      assert.equal(r.json.timedOut, true);
      assert.equal(r.json.coordinatorStatus, "timed_out");
      assert.equal(r.json.config.coordinatorConversationId, null);

      // Switch stub to healthy mode and retry via POST /api/coordinator/ensure
      fs.writeFileSync(modePath, "ok", "utf8");
      const retry = await dTout.request("POST", "/api/coordinator/ensure", auth, {
        workspacePath: ws,
        autoSpawn: true
      });
      assert.equal(retry.status, 200);
      assert.equal(retry.json.ok, true);
      assert.equal(retry.json.spawned, true);
      assert.equal(retry.json.coordinatorConversationId, "conv-retry-ok");
    } finally {
      await dTout.stop();
      await envTout.cleanup();
    }
  });

  await t.test("Coordinator Auto-Spawn: Static UI/CSP, timeout budget, opt-in checkboxes, and retry UX checks", () => {
    const uiDir = path.join(env.REPO_ROOT, "sidecars", "project_hub");
    const uiHtml = fs.readFileSync(path.join(uiDir, "ui.html"), "utf8");
    const uiJs = fs.readFileSync(path.join(uiDir, "ui.js"), "utf8");

    // 1. ui.html opt-in checkbox & CSP invariants
    assert.ok(uiHtml.includes('id="np-bind-current-wrap" class="checkbox-row" hidden'));
    assert.ok(uiHtml.includes('id="np-bind-current" name="bindCurrentAsCoordinator"'));
    assert.equal(/\bstyle\s*=/i.test(uiHtml), false);
    assert.equal(/<style\b/i.test(uiHtml), false);
    assert.equal(/\bon[a-z]+\s*=/i.test(uiHtml), false);

    // 2. ui.js no unconditional HOST_CONVERSATION_ID binding
    assert.equal(
      uiJs.includes("coordinatorConversationId: HOST_CONVERSATION_ID || null"),
      false,
      "ui.js must not unconditionally send coordinatorConversationId: HOST_CONVERSATION_ID || null"
    );

    // 3. Required UI auto-spawn tokens & Refinement #3 meta.project_id fallback
    for (const token of [
      "autoStartCoordinator",
      "bindCurrentAsCoordinator",
      "lastCoordinatorAttempt",
      "btn-banner-start-coordinator",
      "inline-np-bind-current",
      "meta?.project_id"
    ]) {
      assert.ok(uiJs.includes(token), `ui.js missing ${token}`);
    }

    // 4. defaultApiTimeoutMs >= 35000 for both /api/projects/create and /api/coordinator/ensure (Refinement #1)
    const fnStart = uiJs.indexOf("function defaultApiTimeoutMs(");
    const fnEnd = uiJs.indexOf("let refreshTokenPromise");
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const timeoutSandbox = {};
    vm.runInNewContext(`${uiJs.slice(fnStart, fnEnd)}\nthis.defaultApiTimeoutMs = defaultApiTimeoutMs;`, timeoutSandbox);
    assert.ok(timeoutSandbox.defaultApiTimeoutMs("/api/projects/create") >= 35000);
    assert.ok(timeoutSandbox.defaultApiTimeoutMs("/api/coordinator/ensure") >= 35000);

    // 5. Ordering & syntax invariants preserved
    const enterIdx = uiJs.indexOf('document.addEventListener("keydown"');
    const openNewIdx = uiJs.indexOf("function openNewProjectDialog(");
    assert.ok(enterIdx > 0 && openNewIdx > enterIdx);
    const snipIdx = uiJs.indexOf("function renderSafeSnippet(");
    const elapsedIdx = uiJs.indexOf("function formatElapsedSeconds(");
    assert.ok(snipIdx > 0 && elapsedIdx > snipIdx);

    const syntaxCheck = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: uiJs,
      encoding: "utf8"
    });
    assert.equal(syntaxCheck.status, 0, `ui.js ES module check failed: ${syntaxCheck.stderr || syntaxCheck.stdout}`);

    // 6. Coordinator rules & skill docs instruct native ask_question usage
    const agentsRules = fs.readFileSync(path.join(env.REPO_ROOT, "rules", "AGENTS.md"), "utf8");
    const coordSkill = fs.readFileSync(path.join(env.REPO_ROOT, "skills", "project-coordinator", "SKILL.md"), "utf8");
    assert.ok(agentsRules.includes("ask_question"), "rules/AGENTS.md must instruct native ask_question usage");
    assert.ok(coordSkill.includes("ask_question"), "skills/project-coordinator/SKILL.md must instruct native ask_question usage");
  });

  await t.test("ConversationService/CreateConversation preferred path, fallback to agentapi, timeout guard, and /_sidecar delete", async () => {
    const envSvc = createTestEnv("agy-t06-convsvc-");
    const agentLogFile = path.join(envSvc.tmpRoot, "svc-fallback-agentapi.jsonl");
    const agentFallbackBin = envSvc.createFakeAgentApi(`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(agentLogFile)}, JSON.stringify({ args: process.argv.slice(2), envPid: process.env.ANTIGRAVITY_PROJECT_ID || null }) + "\\n", "utf8");
console.log(JSON.stringify({ ok: true, conversationId: "conv-agentapi-fallback-1" }));
`);
    const readAgentFallbackLogs = () =>
      fs.existsSync(agentLogFile)
        ? fs.readFileSync(agentLogFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];

    let svcMode = "ok";
    let svcCounter = 0;
    const svcRequests = [];
    const mockLsServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch {}
        svcRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body
        });
        if (req.url === "/product.v1.ConversationService/CreateConversation") {
          if (svcMode === "error") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "internal", message: "mock LS failure" }));
            return;
          }
          if (svcMode === "timeout") {
            const tmr = setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ conversation: { id: "conv-svc-late" } }));
              }
            }, 2000);
            tmr.unref?.();
            return;
          }
          svcCounter += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: `conv-ls-svc-${svcCounter}` } }));
          return;
        }
        if (req.url === "/product.v1.ConversationService/DeleteConversation") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({}));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      });
    });

    await new Promise((resolve) => mockLsServer.listen(0, "127.0.0.1", resolve));
    const lsPort = mockLsServer.address().port;
    const dSvc = await envSvc.startDaemon({
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
      ANTIGRAVITY_CSRF_TOKEN: "csrf-secret-test-tok",
      ANTIGRAVITY_AGENTAPI_EXE: agentFallbackBin,
      AGY_AGENTAPI_TIMEOUT_MS: "650",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "tok-convsvc"
    });

    try {
      const auth = { "X-Sidecar-Token": dSvc.token };

      // 1. Diagnostics reports ConversationService available without leaking CSRF token
      const diag = await dSvc.request("GET", "/api/diagnostics", auth);
      assert.equal(diag.status, 200);
      assert.equal(diag.json.connectors.conversationService.available, true);
      assert.equal(diag.json.connectors.conversationService.preferredMethod, "ConversationService/CreateConversation");
      assert.equal(diag.body.includes("csrf-secret-test-tok"), false, "Diagnostics must never leak CSRF token");

      // 2. Primary CreateConversation path binds conversation.id, sets required Connect headers, skips agentapi
      const wsSvc1 = envSvc.makeWorkspace("ws-convsvc-1");
      const r1 = await dSvc.request("POST", "/api/projects/create", auth, {
        name: "LS Service Proj",
        workspacePath: wsSvc1,
        goal: "Interactive ask_question cards",
        hostProjectId: "host-ls-project-abc"
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.coordinatorSpawned, true);
      assert.equal(r1.json.coordinatorStatus, "spawned");
      assert.equal(r1.json.coordinatorConversationId, "conv-ls-svc-1");
      assert.equal(readAgentFallbackLogs().length, 0, "Primary CreateConversation must not invoke agentapi");
      assert.equal(svcRequests.length, 1);
      assert.equal(svcRequests[0].url, "/product.v1.ConversationService/CreateConversation");
      assert.equal(svcRequests[0].headers["connect-protocol-version"], "1");
      assert.equal(svcRequests[0].headers["x-antigravity-csrf-token"], "csrf-secret-test-tok");
      assert.equal(svcRequests[0].body.title, "LS Service Proj Coordinator");
      assert.equal(svcRequests[0].body.projectId, "host-ls-project-abc");
      assert.equal(svcRequests[0].body.model, undefined, "inherit coordinatorModel must omit model");
      assert.ok(Array.isArray(svcRequests[0].body.prompt) && svcRequests[0].body.prompt.length === 1);
      assert.ok(svcRequests[0].body.prompt[0].text.includes("ask_question"));

      // 3. Configured non-inherit coordinatorModel is passed to CreateConversation
      const wsSvcModel = envSvc.makeWorkspace("ws-convsvc-model");
      await dSvc.request("POST", "/api/projects/create", auth, {
        name: "LS Model Proj",
        workspacePath: wsSvcModel,
        autoStartCoordinator: false
      });
      await dSvc.request("POST", "/api/settings/update", auth, {
        workspacePath: wsSvcModel,
        models: { coordinatorModel: "pro" }
      });
      const rModel = await dSvc.request("POST", "/api/coordinator/ensure", auth, {
        workspacePath: wsSvcModel,
        hostProjectId: "host-ls-project-model"
      });
      assert.equal(rModel.status, 200);
      assert.equal(rModel.json.spawned, true);
      assert.equal(rModel.json.coordinatorConversationId, "conv-ls-svc-2");
      assert.equal(rModel.json.spawnMethod, "ConversationService/CreateConversation");
      assert.equal(svcRequests[svcRequests.length - 1].body.model, "pro");
      assert.equal(svcRequests[svcRequests.length - 1].body.projectId, "host-ls-project-model");

      // 4. /_sidecar/new-conversation (allowEmptyPrompt + internal projectId filtering) & /_sidecar/delete-conversation
      const rEmpty = await dSvc.request("POST", "/_sidecar/new-conversation", auth, {
        title: "Smoke Check Empty",
        projectId: r1.json.config.projectId,
        allowEmptyPrompt: true
      });
      assert.equal(rEmpty.status, 200);
      assert.equal(rEmpty.json.conversationId, "conv-ls-svc-3");
      const emptyReq = svcRequests[svcRequests.length - 1];
      assert.equal(emptyReq.body.prompt, undefined, "allowEmptyPrompt with no message must omit prompt");
      assert.equal(emptyReq.body.projectId, undefined, "Internal agy-projects projectId must not leak to LS CreateConversation");

      const rDel = await dSvc.request("POST", "/_sidecar/delete-conversation", auth, {
        conversationId: "conv-ls-svc-3"
      });
      assert.equal(rDel.status, 200);
      assert.equal(rDel.json.ok, true);
      assert.equal(svcRequests[svcRequests.length - 1].url, "/product.v1.ConversationService/DeleteConversation");
      assert.deepEqual(svcRequests[svcRequests.length - 1].body, { conversationId: "conv-ls-svc-3" });

      // 5. HTTP 500 from ConversationService falls back cleanly to agentapi new-conversation
      svcMode = "error";
      const wsFallback = envSvc.makeWorkspace("ws-convsvc-fallback");
      const rFb = await dSvc.request("POST", "/api/projects/create", auth, {
        name: "Fallback Proj",
        workspacePath: wsFallback,
        hostProjectId: "host-ls-fallback"
      });
      assert.equal(rFb.status, 200);
      assert.equal(rFb.json.coordinatorSpawned, true);
      assert.equal(rFb.json.coordinatorConversationId, "conv-agentapi-fallback-1");
      const fbLogs = readAgentFallbackLogs();
      assert.equal(fbLogs.length, 1);
      assert.equal(fbLogs[0].envPid, "host-ls-fallback");

      // 6. Timeout from ConversationService does NOT spawn a duplicate via agentapi
      svcMode = "timeout";
      const wsSvcTout = envSvc.makeWorkspace("ws-convsvc-timeout");
      const rTout = await dSvc.request("POST", "/api/projects/create", auth, {
        name: "Timeout Svc Proj",
        workspacePath: wsSvcTout
      });
      assert.equal(rTout.status, 200);
      assert.equal(rTout.json.coordinatorSpawned, false);
      assert.equal(rTout.json.timedOut, true);
      assert.equal(rTout.json.coordinatorStatus, "timed_out");
      assert.equal(readAgentFallbackLogs().length, 1, "Timeout on CreateConversation must not spawn duplicate via agentapi");
    } finally {
      await dSvc.stop();
      mockLsServer.closeAllConnections?.();
      await new Promise((resolve) => mockLsServer.close(resolve));
      await envSvc.cleanup();
    }
  });

  await t.test("Repo bind hardening: non-blocking slow git + timeout, HTTP 400 validation, SSE 8-client cap & cleanup, aborted body safety, and UI bindings", async () => {
    const envBind = createTestEnv("agy-t06-repobind-");
    const slowBinDir = path.join(envBind.tmpRoot, "slow-git-bin");
    fs.mkdirSync(slowBinDir, { recursive: true });
    const slowGitBin = path.join(slowBinDir, "git");
    fs.writeFileSync(
      slowGitBin,
      "#!/bin/sh\nsleep 2\nexit 0\n",
      { mode: 0o755 }
    );

    // Create git repo using real git BEFORE spawning daemon with slow git shim
    const wsSlow = envBind.makeWorkspace("ws-slow-bind");
    const slowRepo = envBind.makeGitRepo("slow-git-repo");
    const plainNonGitDir = envBind.makeWorkspace("plain-non-git");
    const regularFile = path.join(wsSlow, "regular.txt");
    fs.writeFileSync(regularFile, "not a directory\n", "utf8");

    const dSlow = await envBind.startDaemon({
      PATH: `${slowBinDir}${path.delimiter}${process.env.PATH || ""}`,
      AGY_GIT_TIMEOUT_MS: "650",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "tok-repobind"
    });

    const openStreams = [];
    const openSseStream = (streamPath) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: dSlow.port,
            path: streamPath,
            method: "GET",
            headers: { "X-Sidecar-Token": dSlow.token }
          },
          (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`SSE status ${res.statusCode}`));
              return;
            }
            const handle = {
              req,
              res,
              frames: [],
              evictedFrames: [],
              ended: false,
              closed: false,
              buf: ""
            };
            openStreams.push(handle);
            let resolved = false;
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              handle.buf += chunk;
              let idx;
              while ((idx = handle.buf.indexOf("\n\n")) !== -1) {
                const rawFrame = handle.buf.slice(0, idx);
                handle.buf = handle.buf.slice(idx + 2);
                if (rawFrame.includes("event: snapshot")) {
                  handle.frames.push(rawFrame);
                  if (!resolved) {
                    resolved = true;
                    resolve(handle);
                  }
                } else if (rawFrame.includes("event: evicted")) {
                  handle.evictedFrames.push(rawFrame);
                }
              }
            });
            res.on("end", () => { handle.ended = true; });
            res.on("close", () => { handle.closed = true; });
          }
        );
        req.on("error", (err) => {
          if (!openStreams.some((h) => h.req === req)) reject(err);
        });
        req.end();
      });

    try {
      const auth = { "X-Sidecar-Token": dSlow.token };
      const mainAuth = { "X-Sidecar-Token": daemon.token };
      const rCreate = await dSlow.request("POST", "/api/projects/create", auth, {
        name: "Slow Bind Proj",
        workspacePath: wsSlow,
        autoStartCoordinator: false
      });
      assert.equal(rCreate.status, 200);

      // 1. HTTP 400 validation errors on POST /api/repos/bind
      for (const [label, payload, re] of [
        ["empty string", { workspacePath: wsSlow, localPath: "" }, /localPath is required/i],
        ["missing localPath", { workspacePath: wsSlow }, /localPath is required/i],
        ["relative path", { workspacePath: wsSlow, localPath: "./relative-repo" }, /absolute local path/i],
        ["HTTPS GitHub URL", { workspacePath: wsSlow, localPath: "https://github.com/org/repo.git" }, /not a remote URL/i],
        ["SSH GitHub URL", { workspacePath: wsSlow, localPath: "git@github.com:org/repo.git" }, /not a remote URL/i],
        ["regular file", { workspacePath: wsSlow, localPath: regularFile }, /must be a directory/i]
      ]) {
        const bad = await dSlow.request("POST", "/api/repos/bind", auth, payload);
        assert.equal(bad.status, 400, `${label}: expected 400, got ${bad.status} (${bad.body})`);
        assert.match(bad.json?.error || "", re, `${label}: unexpected error "${bad.json?.error}"`);
      }

      // Non-git dir: returns HTTP 400 with real git (main daemon), and HTTP 504 when git rev-parse times out (dSlow)
      const wsRealCheck = env.makeWorkspace("ws-nongit-check");
      db.createProject({ name: "NonGit Check", workspacePath: wsRealCheck });
      const badNonGit400 = await daemon.request("POST", "/api/repos/bind", mainAuth, {
        workspacePath: wsRealCheck,
        localPath: plainNonGitDir
      });
      assert.equal(badNonGit400.status, 400, `Expected 400 for non-git dir on real git, got ${badNonGit400.status}: ${badNonGit400.body}`);
      assert.match(badNonGit400.json?.error || "", /Not a Git repository/i);

      const badNonGit504 = await dSlow.request("POST", "/api/repos/bind", auth, {
        workspacePath: wsSlow,
        localPath: plainNonGitDir
      });
      assert.equal(badNonGit504.status, 504, `Expected 504 when git rev-parse times out, got ${badNonGit504.status}: ${badNonGit504.body}`);
      assert.match(badNonGit504.json?.error || "", /Timed out inspecting Git repository/i);

      // 2. Non-blocking POST /api/repos/bind under slow/hung git: GET /health stays fast (< 500ms) while bind waits, and git times out cleanly
      const bindStartMs = Date.now();
      const bindPromise = dSlow.request("POST", "/api/repos/bind", auth, {
        workspacePath: wsSlow,
        localPath: `${slowRepo}/`
      });

      await new Promise((r) => setTimeout(r, 100));
      const healthStartMs = Date.now();
      const healthDuringBind = await dSlow.request("GET", "/health");
      const healthElapsedMs = Date.now() - healthStartMs;
      assert.equal(healthDuringBind.status, 200);
      assert.equal(healthDuringBind.json.ok, true);
      assert.ok(
        healthElapsedMs < 1000,
        `GET /health must stay non-blocking during slow git bind (took ${healthElapsedMs}ms)`
      );

      const bindRes = await bindPromise;
      const bindElapsedMs = Date.now() - bindStartMs;
      assert.equal(bindRes.status, 200, `Expected 200 after git timeout fallback, got ${bindRes.status}: ${bindRes.body}`);
      assert.equal(bindRes.json.repository.local_path, fs.realpathSync(slowRepo));
      assert.equal(bindRes.json.repository.default_branch, "main");
      assert.equal(bindRes.json.repository.remote_url, null);
      assert.ok(
        bindElapsedMs < 1900,
        `Slow git should be terminated by timeout instead of running full 2s+ (took ${bindElapsedMs}ms)`
      );

      // 3. SSE client cap (max 8): opening 10 streams evicts oldest 2 with event: evicted + retry: 30000
      const streams = [];
      for (let i = 0; i < 10; i++) {
        streams.push(await openSseStream(`/api/events?workspacePath=${encodeURIComponent(wsSlow)}`));
      }
      // Wait briefly for eviction frames + EOF to propagate to client sockets
      await new Promise((r) => setTimeout(r, 80));
      for (const idx of [0, 1]) {
        assert.equal(streams[idx].ended || streams[idx].closed, true, `Oldest SSE stream #${idx} must be evicted`);
        assert.equal(streams[idx].evictedFrames.length, 1, `Evicted stream #${idx} must receive event: evicted frame`);
        assert.ok(streams[idx].evictedFrames[0].includes("retry: 30000"), `Evicted stream #${idx} must include retry: 30000`);
        assert.ok(streams[idx].evictedFrames[0].includes('"retryAfterMs":30000'), `Evicted stream #${idx} payload must include retryAfterMs`);
      }
      for (let i = 2; i < 10; i++) {
        assert.equal(streams[i].ended, false, `Active SSE stream #${i} should stay open`);
        assert.equal(streams[i].evictedFrames.length, 0);
      }

      const diagCapped = await dSlow.request("GET", `/api/diagnostics?workspacePath=${encodeURIComponent(wsSlow)}`, auth);
      assert.equal(diagCapped.status, 200);
      assert.equal(diagCapped.json.sse.maxClients, 8);
      assert.equal(diagCapped.json.sse.activeClients, 8);

      // Re-bind with explicit branch while 8 SSE streams are open -> completes fast and broadcasts to active streams
      const secondRepo = envBind.makeGitRepo("second-sse-repo");
      const bindUnderSse = await dSlow.request("POST", "/api/repos/bind", auth, {
        workspacePath: wsSlow,
        localPath: secondRepo,
        defaultBranch: "develop"
      });
      assert.equal(bindUnderSse.status, 200);
      assert.equal(bindUnderSse.json.repository.default_branch, "develop");

      // Wait briefly for deferred setImmediate broadcastSnapshot to reach active SSE streams
      const waitBroadcastDeadline = Date.now() + 1000;
      while (Date.now() < waitBroadcastDeadline && streams.slice(2).some((s) => s.frames.length < 2)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      for (let i = 2; i < 10; i++) {
        assert.ok(streams[i].frames.length >= 2, `Active SSE stream #${i} should receive broadcast snapshot`);
        assert.ok(streams[i].frames[streams[i].frames.length - 1].includes("second-sse-repo"));
      }

      // Closing/destroying active SSE streams removes them from daemon sseClients
      for (const s of streams) {
        try { s.req.destroy(); } catch {}
        try { s.res.destroy(); } catch {}
      }
      let activeAfterClose = -1;
      const closeDeadline = Date.now() + 1000;
      while (Date.now() < closeDeadline) {
        const dAfter = await dSlow.request("GET", `/api/diagnostics?workspacePath=${encodeURIComponent(wsSlow)}`, auth);
        activeAfterClose = dAfter.json?.sse?.activeClients ?? -1;
        if (activeAfterClose === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(activeAfterClose, 0, "Closed SSE streams must be removed from sseClients");

      // 4. Aborted request body cleanup (readRequestBody rejects cleanly without hanging or crashing daemon)
      await new Promise((resolve) => {
        const abortReq = http.request({
          hostname: "127.0.0.1",
          port: dSlow.port,
          path: "/api/repos/bind",
          method: "POST",
          headers: {
            ...auth,
            "Content-Type": "application/json",
            "Content-Length": "512"
          }
        });
        abortReq.on("error", () => resolve());
        abortReq.write('{"localPath": "/tmp/partial');
        setTimeout(() => {
          abortReq.destroy();
          resolve();
        }, 30);
      });
      await new Promise((r) => setTimeout(r, 40));
      const healthAfterAbort = await dSlow.request("GET", "/health");
      assert.equal(healthAfterAbort.status, 200);
      assert.equal(healthAfterAbort.json.ok, true);

      // 5. Static UI checks for bind-repo modal & SSE eviction backoff
      const uiDir = path.join(envBind.REPO_ROOT, "sidecars", "project_hub");
      const uiJs = fs.readFileSync(path.join(uiDir, "ui.js"), "utf8");
      const uiHtml = fs.readFileSync(path.join(uiDir, "ui.html"), "utf8");
      const formIdx = uiJs.indexOf('registerFormHandler("form-bind-repo"');
      assert.ok(formIdx >= 0);
      const formEndIdx = uiJs.indexOf("\n});", formIdx);
      const formSnippet = uiJs.slice(formIdx, formEndIdx > formIdx ? formEndIdx + 4 : formIdx + 1200);
      assert.ok(formSnippet.includes("workspacePath: state.workspacePath"), "form-bind-repo must pass state.workspacePath");
      assert.ok(formSnippet.includes("await refreshState();"), "form-bind-repo must call full refreshState()");
      assert.ok(uiHtml.includes('id="br-path-hint"'), "ui.html should clarify local clone path vs GitHub URL");
      assert.ok(uiJs.includes('const SSE_EVICTED_BACKOFF_MS = 30000;'), "ui.js must define >=30s backoff on SSE eviction");
      assert.ok(uiJs.includes('const SSE_STABLE_LIFETIME_MS = 10000;'), "ui.js must require stable SSE lifetime before resetting backoff");
      assert.ok(uiJs.includes('eventType === "evicted"'), "ui.js must handle evicted SSE frames");
    } finally {
      for (const s of openStreams) {
        try { s.req.destroy(); } catch {}
        try { s.res.destroy(); } catch {}
      }
      await dSlow.stop();
      await envBind.cleanup();
    }
  });

  await t.test("P1-2: submitRolloverCoordinator removes sidecar.agent.startConversation fallback and coordinator_launcher strips internal projectId from ANTIGRAVITY_PROJECT_ID", async () => {
    const coordinatorLauncher = require("../server/coordinator_launcher.cjs");
    const uiJs = fs.readFileSync(path.join(env.REPO_ROOT, "sidecars", "project_hub", "ui.js"), "utf8");

    // 1. Static & VM behavioral checks on submitRolloverCoordinator in ui.js
    const rollStart = uiJs.indexOf("async function submitRolloverCoordinator(");
    const rollEnd = uiJs.indexOf('registerFormHandler("form-rollover"', rollStart);
    assert.ok(rollStart > 0 && rollEnd > rollStart, "Could not locate submitRolloverCoordinator in ui.js");
    const rollSrc = uiJs.slice(rollStart, rollEnd);
    assert.equal(
      rollSrc.includes("startConversation"),
      false,
      "submitRolloverCoordinator must never fall back to degraded sidecar.agent.startConversation"
    );
    assert.ok(rollSrc.includes('"/api/coordinator/ensure"'), "submitRolloverCoordinator must route through /api/coordinator/ensure");

    const openCoordStart = uiJs.indexOf("async function openCoordinatorChat(");
    const openCoordEnd = uiJs.indexOf("async function startSuggestedThreadFromUi(", openCoordStart);
    assert.ok(openCoordStart > 0 && openCoordEnd > openCoordStart);
    assert.equal(
      uiJs.slice(openCoordStart, openCoordEnd).includes("startConversation"),
      false,
      "openCoordinatorChat must never invoke sidecar.agent.startConversation"
    );

    // Execute submitRolloverCoordinator in a VM sandbox where /api/coordinator/ensure rejects and startConversation spy exists
    let startConvCalled = 0;
    const apiCalls = [];
    const rollSandbox = {
      state: {
        config: { projectId: "internal-pid-roll-1", name: "Quantile Regression", status: "active" },
        workspacePath: "/tmp/quantile",
        wrapupCheckpoint: "checkpoint"
      },
      HOST_CONVERSATION_ID: "host-conv-1",
      lastCoordinatorAttempt: null,
      resolveHostProjectIdInUi: async () => "",
      window: {
        sidecar: {
          agent: {
            startConversation: async () => {
              startConvCalled++;
              return { conversationId: "degraded-conv-id" };
            }
          }
        }
      },
      api: async (ep, body) => {
        apiCalls.push({ ep, body });
        if (ep === "/api/coordinator/ensure") {
          throw new Error("ConversationService temporarily unavailable");
        }
        return { ok: true };
      }
    };
    vm.runInNewContext(
      `${rollSrc}\nthis.submitRolloverCoordinator = submitRolloverCoordinator;\nthis.getAttempt = () => lastCoordinatorAttempt;`,
      rollSandbox
    );
    const failedNextId = await rollSandbox.submitRolloverCoordinator({ summary: "Wrap turn", newConvId: "" });
    assert.equal(failedNextId, "");
    assert.equal(startConvCalled, 0, "window.sidecar.agent.startConversation must NOT be called when /api/coordinator/ensure fails");
    assert.deepEqual(apiCalls.map((c) => c.ep), ["/api/projects/rollover", "/api/coordinator/ensure"]);
    assert.equal(rollSandbox.getAttempt()?.status, "spawn_failed");
    assert.match(rollSandbox.getAttempt()?.error || "", /ConversationService temporarily unavailable/);

    // 2. coordinator_launcher.cjs: runAgentApi & ensureCoordinatorBound never pass internal agy-projects projectId as ANTIGRAVITY_PROJECT_ID
    const envP12 = createTestEnv("agy-t06-p12-");
    const pidLogFile = path.join(envP12.tmpRoot, "p12-agent-pid.jsonl");
    const fakeAgentExe = envP12.createFakeAgentApi(`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(pidLogFile)}, JSON.stringify({
  args: process.argv.slice(2),
  envPid: process.env.ANTIGRAVITY_PROJECT_ID || null
}) + "\\n", "utf8");
console.log(JSON.stringify({ ok: true, conversationId: "conv-p12-clean" }));
`);
    const prevEnv = {
      ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
      AGY_PROJECTS_DATA_DIR: process.env.AGY_PROJECTS_DATA_DIR,
      ANTIGRAVITY_AGENTAPI_EXE: process.env.ANTIGRAVITY_AGENTAPI_EXE,
      ANTIGRAVITY_PROJECT_ID: process.env.ANTIGRAVITY_PROJECT_ID
    };
    const dP12 = await envP12.startDaemon({
      ANTIGRAVITY_AGENTAPI_EXE: fakeAgentExe,
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "tok-p12"
    });
    try {
      process.env.ANTIGRAVITY_APP_DATA_DIR = envP12.appData;
      process.env.AGY_PROJECTS_DATA_DIR = envP12.sharedData;
      process.env.ANTIGRAVITY_AGENTAPI_EXE = fakeAgentExe;

      const wsQuantile = envP12.makeWorkspace("quantile-regression");
      const created = db.createProject({ name: "Quantile Regression", workspacePath: wsQuantile });
      const internalPid = created.config.projectId;
      assert.equal(coordinatorLauncher.isInternalAgyProjectId(internalPid, wsQuantile), true);
      assert.equal(coordinatorLauncher.isInternalAgyProjectId("real-host-project-id", wsQuantile), false);

      // Direct runAgentApi with projectId = internalPid AND process.env.ANTIGRAVITY_PROJECT_ID = internalPid -> both stripped!
      process.env.ANTIGRAVITY_PROJECT_ID = internalPid;
      await coordinatorLauncher.runAgentApi(["new-conversation", "hello"], {
        projectId: internalPid,
        cwd: wsQuantile
      });

      // Legitimate external host projectId is preserved
      delete process.env.ANTIGRAVITY_PROJECT_ID;
      await coordinatorLauncher.runAgentApi(["new-conversation", "hello"], {
        projectId: "real-host-project-id",
        cwd: wsQuantile
      });

      // Daemon /api/coordinator/ensure given hostProjectId = internalPid -> strips internalPid cleanly and binds Coordinator
      const ensureHttp = await dP12.request(
        "POST",
        "/api/coordinator/ensure",
        { "X-Sidecar-Token": dP12.token },
        {
          workspacePath: wsQuantile,
          projectId: internalPid,
          hostProjectId: internalPid,
          autoSpawn: true
        }
      );
      assert.equal(ensureHttp.status, 200);
      assert.equal(ensureHttp.json.ok, true);
      assert.equal(ensureHttp.json.coordinatorConversationId, "conv-p12-clean");

      const loggedCalls = fs
        .readFileSync(pidLogFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.equal(loggedCalls.length, 3);
      assert.equal(loggedCalls[0].envPid, null, "Internal cfg.projectId must be stripped from ANTIGRAVITY_PROJECT_ID");
      assert.equal(loggedCalls[1].envPid, "real-host-project-id", "Verified host projectId must still be passed");
      assert.equal(loggedCalls[2].envPid, null, "/api/coordinator/ensure must not forward internal cfg.projectId as ANTIGRAVITY_PROJECT_ID");
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await dP12.stop();
      await envP12.cleanup();
    }
  });
});
