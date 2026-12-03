"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const db = require("./db.cjs");

const inProcessLocks = new Map(); // absWs -> Promise
const hostProjectIdCache = new Map(); // hostConversationId -> string

function extractNewConversationId(agentRes) {
  if (!agentRes || typeof agentRes !== "object") return null;
  return (
    agentRes.conversationId ||
    agentRes.id ||
    agentRes.sessionId ||
    agentRes.conversation?.id ||
    agentRes.json?.conversation?.id ||
    agentRes.response?.conversationId ||
    agentRes.response?.newConversation?.conversationId ||
    null
  );
}

function resolveCoordinatorModelArg(cfg) {
  const raw = typeof cfg?.models?.coordinatorModel === "string" ? cfg.models.coordinatorModel.trim() : "";
  if (!raw || raw === "inherit") return null;
  if (raw === "flash" || raw === "flash_lite" || raw === "pro") return raw;
  return db.VALID_MODEL_ID_RE.test(raw) ? raw : null;
}

function runAgentApi(args, opts = {}) {
  const safeOpts = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const explicitPid = typeof safeOpts.projectId === "string" ? safeOpts.projectId.trim() : "";
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (explicitPid) {
      env.ANTIGRAVITY_PROJECT_ID = explicitPid;
    }
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
    const file = exe || "agentapi";
    const execArgs = exe && path.basename(exe) !== "agentapi" ? ["agentapi", ...args] : args;
    const rawTimeout = Number(safeOpts.timeoutMs || process.env.AGY_AGENTAPI_TIMEOUT_MS || 15000);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 15000;
    const execOpts = {
      encoding: "utf8",
      env,
      timeout: timeoutMs
    };
    if (safeOpts.cwd) execOpts.cwd = path.resolve(safeOpts.cwd);
    execFile(file, execArgs, execOpts, (err, stdout, stderr) => {
      if (err) {
        const spawnFailed = err.code === "ENOENT" || err.code === "EACCES";
        const timedOut = Boolean(err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT");
        resolve({
          ok: false,
          status: typeof err.code === "number" ? err.code : null,
          stdout: stdout ? String(stdout) : "",
          stderr: stderr ? String(stderr) : "",
          json: null,
          spawnFailed,
          timedOut,
          code: err.code ?? null,
          error: err.message
        });
        return;
      }
      const out = String(stdout || "").trim();
      try {
        const parsed = out ? JSON.parse(out) : { success: true };
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const hasErr = Boolean(parsed.error);
          resolve({
            ok: !hasErr,
            status: 0,
            stdout: out,
            stderr: stderr ? String(stderr) : "",
            json: parsed,
            spawnFailed: false,
            timedOut: false,
            ...parsed
          });
        } else {
          resolve({
            ok: true,
            status: 0,
            stdout: out,
            stderr: stderr ? String(stderr) : "",
            json: parsed,
            spawnFailed: false,
            timedOut: false,
            data: parsed
          });
        }
      } catch {
        resolve({
          ok: true,
          status: 0,
          stdout: out,
          stderr: stderr ? String(stderr) : "",
          json: null,
          spawnFailed: false,
          timedOut: false,
          success: true,
          raw: out
        });
      }
    });
  });
}

async function resolveHostProjectId({ explicitHostProjectId = null, hostConversationId = null, timeoutMs = 1500 } = {}) {
  const explicit = typeof explicitHostProjectId === "string" ? explicitHostProjectId.trim() : "";
  if (explicit) return explicit;

  const envPid = typeof process.env.ANTIGRAVITY_PROJECT_ID === "string" ? process.env.ANTIGRAVITY_PROJECT_ID.trim() : "";
  if (envPid) return envPid;

  const cid = typeof hostConversationId === "string" ? hostConversationId.trim() : "";
  if (!cid || !db.VALID_CONV_ID_RE.test(cid)) return null;
  if (hostProjectIdCache.has(cid)) return hostProjectIdCache.get(cid);

  try {
    const res = await runAgentApi(["get-conversation-metadata", cid], { timeoutMs });
    const meta =
      res?.response?.conversationMetadata?.metadata ||
      res?.response?.conversation_metadata?.metadata ||
      res?.conversationMetadata?.metadata ||
      res?.json?.response?.conversationMetadata?.metadata ||
      res?.json?.response?.conversation_metadata?.metadata ||
      null;
    const rawPid = meta?.projectId || meta?.project_id || "";
    const pid = typeof rawPid === "string" ? rawPid.trim() : "";
    if (pid) {
      hostProjectIdCache.set(cid, pid);
      return pid;
    }
  } catch {}
  return null;
}

async function withCoordinatorSpawnLock(absWs, fn, { timeoutMs = 28000, staleMs = 30000, deadPidGraceMs = 500 } = {}) {
  if (!db.loadProjectConfig(absWs) && !db.hasProjectInitialized(absWs)) {
    throw new Error("Project config not found.");
  }

  const stateDir = path.join(db.getProjectDir(absWs), "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "coordinator_spawn.lock");
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  const lockToken = `${process.pid}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}\n`;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, lockToken, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs > deadPidGraceMs) {
          const staleBody = fs.readFileSync(lockPath, "utf8");
          const stalePid = Number(String(staleBody).split(":")[0]);
          const validPid = Number.isInteger(stalePid) && stalePid > 0;
          let pidAlive = false;
          if (validPid) {
            if (stalePid === process.pid) {
              pidAlive = true;
            } else {
              try {
                process.kill(stalePid, 0);
                pidAlive = true;
              } catch (kErr) {
                pidAlive = kErr.code === "EPERM";
              }
            }
          }
          const safeToUnlink =
            (validPid && !pidAlive) ||
            (!validPid && ageMs > staleMs) ||
            ageMs > staleMs * 4;
          if (safeToUnlink) {
            const reapPath = `${lockPath}.reap`;
            let rfd = null;
            try {
              rfd = fs.openSync(reapPath, "wx", 0o600);
            } catch (reapErr) {
              if (reapErr.code === "EEXIST") {
                try {
                  const reapSt = fs.statSync(reapPath);
                  if (Date.now() - reapSt.mtimeMs > Math.max(staleMs, 2000)) {
                    fs.unlinkSync(reapPath);
                  }
                } catch {}
              }
            }
            if (rfd !== null) {
              try { fs.closeSync(rfd); } catch {}
              try {
                let currentBody = null;
                try { currentBody = fs.readFileSync(lockPath, "utf8"); } catch {}
                if (currentBody === staleBody) {
                  try { fs.unlinkSync(lockPath); } catch {}
                }
              } finally {
                try { fs.unlinkSync(reapPath); } catch {}
              }
              continue;
            }
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  if (!acquired) {
    throw new Error("Timed out acquiring coordinator_spawn.lock.");
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.readFileSync(lockPath, "utf8") === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }
}

function buildCoordinatorBootstrapPrompt(cfg, absWs) {
  const parts = [
    `You are the Project Coordinator for "${cfg.name}" (${absWs}) [projectId=${cfg.projectId}].`
  ];
  if (cfg.goal) {
    parts.push(`Goal: ${cfg.goal}`);
  }
  const trimmedInstructions = typeof cfg.instructions === "string" ? cfg.instructions.trim() : "";
  if (trimmedInstructions) {
    const snippet = trimmedInstructions.length > 500
      ? `${trimmedInstructions.slice(0, 500)}… (truncated; read full instructions via get_project_overview)`
      : trimmedInstructions;
    parts.push(`Standing Instructions Summary: ${snippet}`);
  }
  const memPath = path.join(db.getProjectDir(absWs), "memory", "MEMORY.md");
  try {
    if (fs.existsSync(memPath) && fs.statSync(memPath).size > 0) {
      parts.push("Project Memory (MEMORY.md) is initialized in .agy-project/memory/MEMORY.md.");
    }
  } catch {}
  parts.push(
    `Turn-1 Self-Bootstrap Rule: If <ProjectInstructions> / [AGY PROJECT ACTIVE] is not yet injected in your system prompt (Turn-1 bind race), call get_project_overview(workspacePath=${JSON.stringify(absWs)}) first before proposing threads or replying.`
  );
  parts.push(
    `Dispatch Rule: Before acting on any [PROJECT HUB DISPATCH id=... nonce=...] message, ALWAYS call claim_hub_dispatch(workspacePath=${JSON.stringify(absWs)}, dispatchId, nonce) first and perform only its returned structured Swarm action.`
  );
  parts.push(
    "On Turn 1, greet the user concisely and summarize any Day-1 onboarding suggestions returned by get_project_overview."
  );
  return parts.join("\n\n");
}

async function ensureCoordinatorBound(
  workspacePath,
  { autoSpawn = true, hostProjectId = null, hostConversationId = null, onBound = null } = {}
) {
  const absWs = path.resolve(workspacePath);
  const preCfg = db.loadProjectConfig(absWs);
  if (!preCfg) throw new Error("Project config not found.");
  if (preCfg.status !== "active") {
    const err = new Error(`Project '${preCfg.name}' is ${preCfg.status.toUpperCase()}. Resume it before launching Coordinator.`);
    err.statusCode = 409;
    throw err;
  }
  if (preCfg.coordinatorConversationId) {
    return {
      ok: true,
      alreadyBound: true,
      spawned: false,
      coordinatorStatus: "already_bound",
      coordinatorConversationId: preCfg.coordinatorConversationId,
      projectId: preCfg.projectId
    };
  }

  if (!autoSpawn) {
    if (inProcessLocks.has(absWs)) {
      return inProcessLocks.get(absWs);
    }
    return {
      ok: false,
      alreadyBound: false,
      spawned: false,
      coordinatorStatus: "skipped",
      spawnFailed: false,
      timedOut: false,
      error: "No coordinator conversation bound to this project."
    };
  }

  if (inProcessLocks.has(absWs)) {
    return inProcessLocks.get(absWs);
  }

  const p = withCoordinatorSpawnLock(
    absWs,
    async () => {
      const cfg = db.loadProjectConfig(absWs);
      if (!cfg) throw new Error("Project config not found.");
      if (cfg.status !== "active") {
        const err = new Error(`Project '${cfg.name}' is ${cfg.status.toUpperCase()}. Resume it before launching Coordinator.`);
        err.statusCode = 409;
        throw err;
      }
      if (cfg.coordinatorConversationId) {
        return {
          ok: true,
          alreadyBound: true,
          spawned: false,
          coordinatorStatus: "already_bound",
          coordinatorConversationId: cfg.coordinatorConversationId,
          projectId: cfg.projectId
        };
      }

      const modelArg = resolveCoordinatorModelArg(cfg);
      const bootstrapPrompt = buildCoordinatorBootstrapPrompt(cfg, absWs);

      const effectiveHostProjectId = await resolveHostProjectId({
        explicitHostProjectId: hostProjectId,
        hostConversationId,
        timeoutMs: 1500
      });

      const args = ["new-conversation", "--title", `${cfg.name} Coordinator`];
      if (modelArg) args.push(`--model=${modelArg}`);
      args.push(bootstrapPrompt);
      const agentRes = await runAgentApi(args, {
        projectId: effectiveHostProjectId,
        cwd: absWs
      });
      if (!agentRes.ok) {
        return {
          ok: false,
          alreadyBound: false,
          spawned: false,
          coordinatorStatus: agentRes.timedOut ? "timed_out" : "spawn_failed",
          spawnFailed: Boolean(agentRes.spawnFailed),
          timedOut: Boolean(agentRes.timedOut),
          error: agentRes.error || "Failed to start Coordinator conversation.",
          ...(agentRes.method ? { spawnMethod: agentRes.method } : {})
        };
      }

      const newCoordId = extractNewConversationId(agentRes);
      if (!newCoordId || !db.VALID_CONV_ID_RE.test(String(newCoordId))) {
        return {
          ok: false,
          alreadyBound: false,
          spawned: false,
          coordinatorStatus: "spawn_failed",
          spawnFailed: false,
          timedOut: false,
          error: "agentapi new-conversation returned no valid conversationId."
        };
      }

      db.selectProject({
        projectId: cfg.projectId,
        workspacePath: absWs,
        bindCoordinatorConversationId: String(newCoordId)
      });
      if (typeof onBound === "function") {
        await onBound(absWs, String(newCoordId));
      }
      return {
        ok: true,
        alreadyBound: false,
        spawned: true,
        coordinatorStatus: "spawned",
        coordinatorConversationId: String(newCoordId),
        projectId: cfg.projectId,
      };
    },
    { timeoutMs: 28000 }
  );

  inProcessLocks.set(absWs, p);
  try {
    return await p;
  } finally {
    if (inProcessLocks.get(absWs) === p) {
      inProcessLocks.delete(absWs);
    }
  }
}

module.exports = {
  extractNewConversationId,
  resolveCoordinatorModelArg,
  runAgentApi,
  resolveHostProjectId,
  withCoordinatorSpawnLock,
  buildCoordinatorBootstrapPrompt,
  ensureCoordinatorBound
};
