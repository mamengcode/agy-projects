"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createTestEnv } = require("./helpers.cjs");

test("Project lifecycle, registry, workspace resolution (GAP-04), and settings/model precedence (GAP-02)", async (t) => {
  const env = createTestEnv("agy-t01-");
  env.applyProcessEnv();
  const db = require("../server/db.cjs");

  t.after(async () => {
    await env.cleanup();
  });

  const wsA = env.makeWorkspace("proj-a");
  const wsB = env.makeWorkspace("proj-b");
  const wsUninit = env.makeWorkspace("uninit");

  await t.test("empty registry resolves omitted workspace to null and rejects explicit uninitialized workspace", () => {
    assert.equal(db.resolveActiveWorkspace(), null);
    assert.equal(db.buildFullWorkspaceSnapshot().initialized, false);
    assert.throws(
      () => db.resolveActiveWorkspace(wsUninit),
      (err) => err.statusCode === 400 && err.code === "UNINITIALIZED_WORKSPACE"
    );
  });

  const createdA = db.createProject({
    name: "Alpha Project",
    workspacePath: wsA,
    goal: "Build alpha",
    instructions: "Keep changes minimal.",
    coordinatorConversationId: "coord-alpha"
  });
  const pidA = createdA.config.projectId;

  const createdB = db.createProject({
    name: "Beta Project",
    workspacePath: wsB,
    goal: "Build beta"
  });
  const pidB = createdB.config.projectId;

  await t.test("project creation, selection, listing, instructions cap, and lifecycle transitions", () => {
    assert.equal(db.hasProjectInitialized(wsA), true);
    assert.equal(fs.existsSync(path.join(wsA, ".agy-project", "config.json")), true);
    assert.equal(fs.existsSync(path.join(wsA, ".agy-project", "state", "project_index.db")), true);

    db.selectProject({ projectId: pidA });
    const listed = db.listProjects({ includeArchived: true });
    assert.equal(listed.projects.length, 2);
    assert.equal(listed.activeProjectId, pidA);

    assert.throws(
      () => db.updateProjectSettings(wsA, { instructions: "x".repeat(16001) }),
      /exceed.*16000/i
    );

    const paused = db.transitionProjectLifecycle(wsA, { status: "paused", starred: true });
    assert.equal(paused.config.status, "paused");
    assert.equal(paused.config.starred, true);

    const resumed = db.transitionProjectLifecycle(wsA, { status: "active" });
    assert.equal(resumed.config.status, "active");
  });

  await t.test("resolveActiveWorkspace strictly enforces explicit workspacePath and projectId (GAP-04)", () => {
    assert.equal(db.resolveActiveWorkspace(wsA), db.resolveRealPathWithAncestor(wsA));
    assert.equal(db.resolveActiveWorkspace(wsA, pidA), db.resolveRealPathWithAncestor(wsA));
    assert.equal(db.resolveActiveWorkspace(undefined, pidB), db.resolveRealPathWithAncestor(wsB));
    assert.equal(db.resolveActiveWorkspace(), db.resolveRealPathWithAncestor(wsA));

    assert.throws(
      () => db.resolveActiveWorkspace(wsUninit),
      (err) => err.statusCode === 400 && err.code === "UNINITIALIZED_WORKSPACE"
    );
    assert.throws(
      () => db.resolveActiveWorkspace(undefined, "nonexistent-pid"),
      (err) => err.statusCode === 400 && err.code === "INVALID_PROJECT_ID"
    );
    assert.throws(
      () => db.resolveActiveWorkspace(wsA, pidB),
      (err) => err.statusCode === 400 && err.code === "PROJECT_WORKSPACE_MISMATCH"
    );
    assert.throws(
      () => db.buildFullWorkspaceSnapshot(wsUninit),
      (err) => err.statusCode === 400 && err.code === "UNINITIALIZED_WORKSPACE"
    );
  });

  await t.test("updateProjectSettings enforces paid-tier guard and clamps GAP-05 fields", () => {
    assert.throws(
      () => db.updateProjectSettings(wsA, { embeddingProvider: "gemini_cloud" }),
      /Paid-Tier/i
    );
    assert.throws(
      () => db.updateProjectSettings(wsA, { contextualHeaderMode: "gemini_flash_lite" }),
      /Paid-Tier/i
    );

    const upd = db.updateProjectSettings(wsA, {
      maxIndexChars: 50000,
      executionEngine: "subagent",
      autoSpawnSwarmMonitor: true,
      dispatchClaimTtlSeconds: 10,
      dispatchMatchTtlSeconds: 99999
    });
    assert.equal(upd.config.memory.maxIndexChars, 16000);
    assert.equal(upd.config.orchestration.executionEngine, "subagent");
    assert.equal(upd.config.orchestration.autoSpawnSwarmMonitor, true);
    assert.equal(upd.config.orchestration.dispatchClaimTtlSeconds, 30);
    assert.equal(upd.config.orchestration.dispatchMatchTtlSeconds, 3600);

    db.updateProjectSettings(wsA, { executionEngine: "swarm", maxConcurrentThreads: 20 });
  });

  await t.test("roleOverrides 'inherit' never shadows defaultThreadModel across all resolution paths (GAP-02)", () => {
    const rawLegacy = {
      models: {
        defaultThreadModel: "claude-opus-5-5-medium",
        roleOverrides: { explorer: "inherit", implementer: "gemini-4-hydrogen-high", pr_fixer: "inherit" }
      }
    };
    assert.equal(db.getRoleModelOverride(rawLegacy, "explorer"), null);
    assert.equal(db.getRoleModelOverride(rawLegacy, "pr-fixer"), null);
    assert.equal(db.getRoleModelOverride(rawLegacy, "implementer"), "gemini-4-hydrogen-high");
    assert.equal(db.resolveConfiguredThreadModel(rawLegacy, "explorer"), "claude-opus-5-5-medium");
    assert.equal(db.resolveConfiguredThreadModel(rawLegacy, "implementer"), "gemini-4-hydrogen-high");
    assert.equal(db.resolveConfiguredThreadModel(rawLegacy, "implementer", "claude-sonnet-5-5-medium"), "claude-sonnet-5-5-medium");

    // Inject legacy config.json containing "inherit" on disk and verify loadProjectConfig strips it
    const cfgPath = path.join(wsA, ".agy-project", "config.json");
    const diskCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    diskCfg.models.defaultThreadModel = "claude-opus-5-5-medium";
    diskCfg.models.roleOverrides = { explorer: "inherit", verifier: "pro", pr_fixer: "inherit" };
    fs.writeFileSync(cfgPath, JSON.stringify(diskCfg, null, 2));

    const loaded = db.loadProjectConfig(wsA);
    assert.deepEqual(loaded.models.roleOverrides, { verifier: "pro" });

    // proposeThreads + explicit swarmModel precedence over roleOverrides in Headless & Subagent
    const [tExp, tVerExplicit] = db.proposeThreads(wsA, [
      { title: "Explore", description: "read", role: "explorer" },
      { title: "Verify fast", description: "qa", role: "verifier", swarmModel: "flash_lite" }
    ]);
    assert.equal(tExp.model, "claude-opus-5-5-medium");
    assert.equal(tVerExplicit.model, "flash_lite");
    assert.equal(tVerExplicit.swarm_model, "flash_lite");
    assert.equal(db.resolveHeadlessModel(tVerExplicit, loaded), "flash_lite");
    assert.equal(db.resolveSubagentModel(tVerExplicit, loaded), "flash_lite");

    // updateProjectSettings strips "inherit" and clears on null
    const cleared = db.updateProjectSettings(wsA, {
      models: { roleOverrides: { explorer: "inherit", verifier: null } }
    });
    assert.deepEqual(cleared.config.models.roleOverrides, {});
    assert.throws(
      () => db.updateProjectSettings(wsA, { models: { roleOverrides: { explorer: "bad model!!" } } }),
      /Invalid model/
    );
  });

  await t.test("GAP-18: re-binding coordinatorConversationId clears stale binding on prior projects", () => {
    const sharedCoord = "coord-rebind-1";
    db.selectProject({ projectId: pidA, bindCoordinatorConversationId: sharedCoord });
    assert.equal(db.loadProjectConfig(wsA).coordinatorConversationId, sharedCoord);

    // Re-bind same conversation to Project B
    db.selectProject({ projectId: pidB, bindCoordinatorConversationId: sharedCoord });
    assert.equal(db.loadProjectConfig(wsA).coordinatorConversationId, null);
    assert.equal(db.loadProjectConfig(wsB).coordinatorConversationId, sharedCoord);

    const reg = db.loadRegistry();
    const regA = reg.projects.find((p) => p.projectId === pidA);
    const regB = reg.projects.find((p) => p.projectId === pidB);
    assert.equal(regA.coordinatorConversationId, null);
    assert.equal(regB.coordinatorConversationId, sharedCoord);
    const binding = db.resolveSessionBinding(sharedCoord, []);
    assert.equal(binding.bound, true);
    assert.equal(binding.workspacePath, db.resolveRealPathWithAncestor(wsB));

    // Creating Project C with same coordinatorConversationId clears Project B too
    const wsC = env.makeWorkspace("proj-c");
    db.createProject({ name: "Gamma", workspacePath: wsC, coordinatorConversationId: sharedCoord });
    assert.equal(db.loadProjectConfig(wsB).coordinatorConversationId, null);
    assert.equal(db.loadProjectConfig(wsC).coordinatorConversationId, sharedCoord);
  });

  await t.test("GAP-14: defaultWorkspaceMode accepts 'worktree' and resolveSwarmWorkspace maps 'worktree' to 'inherit'", () => {
    const wsGit = env.makeGitRepo("proj-wt-mode");
    db.createProject({ name: "Worktree Mode", workspacePath: wsGit });
    const upd = db.updateProjectSettings(wsGit, { defaultWorkspaceMode: "worktree" });
    assert.equal(upd.config.orchestration.defaultWorkspaceMode, "worktree");
    assert.equal(db.resolveSwarmWorkspace(upd.config, wsGit, "implementer", "worktree"), "inherit");
    assert.equal(db.resolveSwarmWorkspace(upd.config, wsGit, "implementer", undefined), "inherit");
    assert.equal(db.resolveSwarmWorkspace(upd.config, wsGit, "implementer", "share"), "share");
    assert.throws(
      () => db.updateProjectSettings(wsGit, { defaultWorkspaceMode: "invalid-mode" }),
      /Invalid defaultWorkspaceMode/
    );
  });

  await t.test("P1-4: canonicalizes symlinked & case-mismatched workspacePath across createProject, saveProjectConfig, selectProject, unregisterProject, and resolveActiveWorkspace", () => {
    const mixedWs = env.makeWorkspace("MixedCaseParent/SchoolResearch");
    const canonicalWs = fs.realpathSync.native(mixedWs);
    const altCaseWs =
      process.platform === "darwin" || process.platform === "win32"
        ? path.join(path.dirname(path.dirname(canonicalWs)), "mixedcaseparent", "schoolresearch")
        : mixedWs; // on Linux, exercises symlink canonicalization if tmpdir has symlinks

    // 1. createProject canonicalizes even when given non-canonical / wrong-case path
    const created = db.createProject({
      name: "School Research",
      workspacePath: altCaseWs,
      coordinatorConversationId: "coord-case-p14"
    });
    assert.equal(created.workspacePath, canonicalWs);
    const pid = created.config.projectId;
    const reg1 = db.loadRegistry();
    const entry1 = reg1.projects.find((p) => p.projectId === pid);
    assert.equal(entry1.workspacePath, canonicalWs);
    assert.equal(reg1.boundConversations["coord-case-p14"].workspacePath, canonicalWs);

    // 2. Simulate legacy lowercase registry entry (e.g. /Users/.../code/mv-sunnyvale-schools)
    const legacyLowerWs =
      process.platform === "darwin" || process.platform === "win32"
        ? path.join(path.dirname(path.dirname(canonicalWs)), "mixedcaseparent", "schoolresearch")
        : canonicalWs;
    db.updateRegistry((reg) => {
      const target = reg.projects.find((p) => p.projectId === pid);
      target.workspacePath = legacyLowerWs;
      reg.boundConversations["coord-case-p14"].workspacePath = legacyLowerWs;
    });

    // resolveActiveWorkspace matches legacy registry entry + explicit canonical path without PROJECT_WORKSPACE_MISMATCH
    assert.equal(db.resolveActiveWorkspace(canonicalWs, pid), canonicalWs);
    assert.equal(db.resolveActiveWorkspace(altCaseWs, pid), canonicalWs);
    assert.equal(db.resolveActiveWorkspace(undefined, pid), canonicalWs);

    // selectProject matches by canonical or inverted-case workspacePath and heals registry workspacePath
    const sel = db.selectProject({ workspacePath: canonicalWs });
    assert.equal(sel.selected.projectId, pid);
    assert.equal(sel.workspacePath, canonicalWs);
    assert.equal(db.loadRegistry().projects.find((p) => p.projectId === pid).workspacePath, canonicalWs);

    // saveProjectConfig with inverted-case path updates in place (zero duplicate registry entries)
    const beforeCount = db.loadRegistry().projects.length;
    const cfg = db.loadProjectConfig(altCaseWs);
    cfg.goal = "Updated via alt case";
    db.saveProjectConfig(altCaseWs, cfg);
    const afterReg = db.loadRegistry();
    assert.equal(afterReg.projects.length, beforeCount);
    assert.equal(afterReg.projects.find((p) => p.projectId === pid).workspacePath, canonicalWs);

    // unregisterProject matches case-insensitively and prunes boundConversations
    db.updateRegistry((reg) => {
      const target = reg.projects.find((p) => p.projectId === pid);
      target.workspacePath = legacyLowerWs;
      reg.boundConversations["worker-case-p14"] = {
        workspacePath: legacyLowerWs,
        role: "worker",
        threadId: "t-case-1",
        projectId: null
      };
    });
    const unreg = db.unregisterProject({ workspacePath: canonicalWs });
    assert.equal(unreg.ok, true);
    assert.equal(unreg.unregistered.projectId, pid);
    assert.equal(Boolean(db.loadRegistry().boundConversations["coord-case-p14"]), false);
    assert.equal(Boolean(db.loadRegistry().boundConversations["worker-case-p14"]), false);

    // 3. resolveRealPathWithAncestor handles non-existent child under case-mismatched parent, symlinked parent, and blocks dangling symlink escapes
    const nonExistentChild = db.resolveRealPathWithAncestor(path.join(altCaseWs, "NotCreatedYet", "NewFile.ts"));
    assert.equal(nonExistentChild, path.join(canonicalWs, "NotCreatedYet", "NewFile.ts"));

    const symParent = path.join(env.tmpRoot, "sym-to-mixed-ws");
    fs.symlinkSync(canonicalWs, symParent);
    assert.equal(
      db.resolveRealPathWithAncestor(path.join(symParent, "future-dir", "doc.md")),
      path.join(canonicalWs, "future-dir", "doc.md")
    );
    assert.equal(db.isPathInsideDir(path.join(symParent, "future-dir", "doc.md"), canonicalWs), true);

    const outsideNonExistent = path.join(env.tmpRoot, "outside-sandbox-secret", "nonexistent");
    const danglingAbs = path.join(canonicalWs, "dangling-abs");
    const danglingRel = path.join(canonicalWs, "dangling-rel");
    fs.symlinkSync(outsideNonExistent, danglingAbs);
    fs.symlinkSync("../../../outside-sandbox-secret/nonexistent", danglingRel);
    assert.equal(db.isPathInsideDir(path.join(danglingAbs, "escape.txt"), canonicalWs), false);
    assert.equal(db.isPathInsideDir(danglingAbs, canonicalWs), false);
    assert.equal(db.isPathInsideDir(path.join(danglingRel, "escape.txt"), canonicalWs), false);

    // Symlink cycle cap fails closed without infinite recursion
    const loopA = path.join(canonicalWs, "loop-a");
    const loopB = path.join(canonicalWs, "loop-b");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    assert.equal(db.isPathInsideDir(path.join(loopA, "file.txt"), canonicalWs), false);
  });

  await t.test("P3-2: workspace-aware Day-1 suggested threads (1 generic doc survey for non-code workspaces vs 2 repo/CI threads for code workspaces)", () => {
    // 1. Plain non-code workspace (e.g. apartment search / documents folder)
    const wsDocs = env.makeWorkspace("housing-for-school");
    fs.writeFileSync(path.join(wsDocs, "lease-notes.md"), "# Apartment Notes\n", "utf8");
    assert.equal(db.isCodeWorkspace(wsDocs), false);
    db.createProject({ name: "Housing for School", workspacePath: wsDocs });
    const docsThreads = db.openProjectDb(wsDocs).prepare("SELECT * FROM threads ORDER BY created_at ASC").all();
    assert.equal(docsThreads.length, 1, "Non-code workspace must seed 1 generic document survey thread");
    assert.equal(docsThreads[0].title, "Survey workspace documents & seed MEMORY.md");
    assert.equal(docsThreads[0].role, "explorer");
    assert.equal(docsThreads[0].ui_bucket, "suggested");

    // 2. Git repository workspace -> 2 software explorer threads
    const wsGitCode = env.makeGitRepo("git-code-proj");
    assert.equal(db.isCodeWorkspace(wsGitCode), true);
    db.createProject({ name: "Git Code Proj", workspacePath: wsGitCode });
    const gitThreads = db.openProjectDb(wsGitCode).prepare("SELECT * FROM threads ORDER BY created_at ASC").all();
    assert.equal(gitThreads.length, 2, "Git code workspace must seed 2 software/CI explorer threads");
    assert.ok(gitThreads.some((th) => th.title.includes("Map repository architecture")));
    assert.ok(gitThreads.some((th) => th.title.includes("Audit build, lint, typecheck & CI workflows")));

    // 3. Manifest-only code workspace (no .git yet, e.g. pyproject.toml / package.json) -> 2 software explorer threads
    const wsManifest = env.makeWorkspace("python-manifest-proj");
    fs.writeFileSync(path.join(wsManifest, "pyproject.toml"), '[project]\nname = "quantile"\n', "utf8");
    assert.equal(db.isCodeWorkspace(wsManifest), true);
    db.createProject({ name: "Quantile Manifest Proj", workspacePath: wsManifest });
    const manifestThreads = db.openProjectDb(wsManifest).prepare("SELECT * FROM threads").all();
    assert.equal(manifestThreads.length, 2, "Manifest code workspace must seed 2 software/CI explorer threads");
  });
});
