import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  buildAppServerSandboxPolicy,
  buildAppServerThreadConfig,
  CodexAppServerPool,
} from './codex-app-server.mjs';
import {
  composeOutboundUserPayload,
  composePersonaProfileBlock,
  composeTurnGuidanceHeader,
  evaluateAnchorSync,
} from './prompt-composer.mjs';
import {
  atomicWriteFileSync,
  buildAugmentedEnv,
  getCodexBundledToolDirs,
  normalizePathForCompare,
  redactSecrets,
} from './security.mjs';
import {
  computeShadowDiff,
  createShadowCopyAsync,
  inspectDirectGitStatus,
  verifySourceUntouched,
} from './shadow-engine.mjs';
import {
  normalizeContextUsage,
  normalizePermissions,
  permissionsFromSandbox,
  permissionsToSandbox,
  readCodexUserDefaults,
  VALID_SANDBOXES,
} from './store.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_COLD_START_TIMEOUT_MS = 45_000;

export const ANTI_ESCAPE_GUARDRAIL = [
  '【绝对工作目录与安全红线】',
  '1. 你当前运行在隔离的影子副本工作目录中。严禁读写、修改、删除或触碰当前工作目录（.）以外的任何外部绝对路径（包括原工程目录、用户主目录、桌面、系统盘或其他盘符路径）。',
  '2. 一切文件读写、搜索和命令执行（包括 PowerShell / Python / Node 脚本）必须严格限制在当前相对工作目录内。',
  '3. 严禁访问上级目录（..）或尝试修改外部任何配置文件与源码目录。',
].join('\n');

export function buildDirectModeInstructions(absSourceDir) {
  return [
    '【Turbo 直通模式说明】',
    `你当前直接在真实工程目录（${absSourceDir}）下执行，无影子副本隔离与沙箱限制。`,
    '允许按任务需要直接读写当前工程文件、读取外部参考路径，以及调用本机 Python / Node / Git / 编译器等工具链运行测试与脚本。',
    '修改原工程文件前请保持克制精准，改完后务必核查验证。',
  ].join('\n');
}

export function buildUserProfileInstruction(userProfile) {
  const name = typeof userProfile?.userName === 'string' ? userProfile.userName.trim() : '';
  if (!name || name === '我') return '';
  return `用户的名字/称呼是「${name}」，请在交流中自然地这样称呼用户。`;
}

export function buildInheritedSummaryInstruction(inheritedSummary) {
  const summary = typeof inheritedSummary?.summary === 'string' ? inheritedSummary.summary.trim() : '';
  if (!summary) return '';
  const srcTitle = String(inheritedSummary?.sourceTitle || '上一话题').trim();
  return [
    `【延续自话题「${srcTitle}」的压缩上下文摘要】`,
    summary,
    '（以上为前序话题的浓缩上下文，请在此基础上直接衔接交流，无需让用户从头讲起。）',
  ].join('\n');
}

function toTomlBasicString(text) {
  return JSON.stringify(String(text || ''));
}

export function buildDeveloperInstructions(
  persona,
  { isDirect = false, absSourceDir = '', permissions = null, userProfile = null, inheritedSummary = null } = {}
) {
  const effectivePerms = normalizePermissions(
    permissions,
    isDirect ? 'turbo-direct' : 'workspace-write'
  );
  const direct = Boolean(isDirect || effectivePerms.fileScope === 'direct');
  const parts = [];

  // Security & workspace rules + structured 5-part persona profile block
  if (direct) {
    parts.push(buildDirectModeInstructions(absSourceDir || '.'));
  } else {
    parts.push(ANTI_ESCAPE_GUARDRAIL);
  }
  if (effectivePerms.commandPolicy === 'disabled') {
    parts.push('【命令执行策略】当前已设为禁止执行 Shell/终端命令，请勿调用任何命令行工具。');
  }
  if (direct && effectivePerms.networkPolicy === 'deny') {
    parts.push('【联网策略】当前已设为禁止联网，请仅使用本地工作区文件与已有知识完成任务。');
  }

  parts.push(composePersonaProfileBlock(persona, userProfile));

  const inheritedInst = buildInheritedSummaryInstruction(inheritedSummary);
  if (inheritedInst) parts.push(inheritedInst);

  return parts.join('\n\n');
}

export function buildCodexArgs({
  isDirect = false,
  isResume = false,
  sandbox = 'workspace-write',
  permissions = null,
  workDir,
  effectiveModel = '',
  effectiveEffort = 'high',
  fastMode = false,
  cleanCodexConfig = true,
  windowsSandbox = '',
  devInst = '',
  validImages = [],
  lastMsgFile,
  codexThreadId = '',
}) {
  const effectivePerms = normalizePermissions(
    permissions,
    isDirect ? 'turbo-direct' : sandbox
  );
  const direct = Boolean(isDirect || effectivePerms.fileScope === 'direct');
  const resolvedSandbox = permissionsToSandbox(effectivePerms);

  const commonFlags = ['--skip-git-repo-check', '--json'];
  if (cleanCodexConfig !== false) {
    commonFlags.push(
      '--ignore-user-config',
      '-c',
      'features.apps=false',
      '-c',
      'features.plugins=false',
      '-c',
      'features.skip_host_skill_discovery=true',
      '-c',
      'suppress_unstable_features_warning=true'
    );
    if (process.platform === 'win32' && !direct && windowsSandbox) {
      commonFlags.push('-c', `windows.sandbox="${windowsSandbox}"`);
    }
  }
  if (direct) {
    commonFlags.push(
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'shell_environment_policy.inherit="all"'
    );
  } else {
    commonFlags.push('-c', 'approval_policy="never"');
    if (effectivePerms.fileScope === 'shadow') {
      commonFlags.push(
        '-c',
        `sandbox_workspace_write.network_access=${effectivePerms.networkPolicy === 'allow' ? 'true' : 'false'}`
      );
    }
  }
  if (effectivePerms.commandPolicy === 'disabled') {
    commonFlags.push(
      '-c',
      'features.shell_tool=false',
      '-c',
      'features.unified_exec=false'
    );
  }
  if (fastMode === true) {
    commonFlags.push('-c', 'service_tier="fast"');
  } else {
    commonFlags.push('-c', 'service_tier="default"');
  }
  commonFlags.push(
    '-c',
    `model_reasoning_effort="${effectiveEffort}"`,
    '-c',
    `developer_instructions=${toTomlBasicString(devInst)}`,
    '-o',
    lastMsgFile
  );
  if (effectiveModel) commonFlags.push('-m', effectiveModel);
  for (const img of validImages) commonFlags.push('-i', img);

  if (isResume && codexThreadId) {
    if (direct) {
      return ['exec', 'resume', '--all', ...commonFlags, codexThreadId, '-'];
    }
    return [
      'exec',
      'resume',
      ...commonFlags,
      '-c',
      `sandbox_mode="${resolvedSandbox}"`,
      codexThreadId,
      '-',
    ];
  }

  if (direct) {
    return ['exec', '-C', workDir, ...commonFlags, '-'];
  }
  return ['exec', '-s', resolvedSandbox, '-C', workDir, ...commonFlags, '-'];
}

export class CodexRunner {
  constructor(store, quotaReader = null) {
    this.store = store;
    this.quotaReader = quotaReader;
    this.runningJobs = new Map(); // jobId -> { controller, child, pid, lastMsgFile, coldStartTimer, appServerClient, threadId, turnId, abortFallbackTimer }
    this.waiters = new Map(); // jobId -> Set<resolveFn>
    this.cacheFile = join(store.dataDir, 'codex-cache.json');
    this._binCache = this._loadDiskCache();
    this._probePromise = null;
    this._liveModelsCache = null;
    this._liveModelsPromise = null;
    this.appServerPool = new CodexAppServerPool({
      onRateLimits: (rl) => {
        if (this.quotaReader && typeof this.quotaReader.updateLiveRateLimits === 'function') {
          this.quotaReader.updateLiveRateLimits(rl);
        }
      },
    });

    // Non-blocking startup warm-up only if cache is missing or cached binary path disappeared
    if (!this._binCache.path || !existsSync(this._binCache.path)) {
      this.refreshCodexBinaryAsync().catch(() => {});
    }
  }

  getLiveModelsFast() {
    return this._liveModelsCache;
  }

  async refreshLiveModelsAsync({ force = false } = {}) {
    if (!force && this._liveModelsPromise) return this._liveModelsPromise;
    const bin = this.getCodexBinaryFast();
    if (!bin?.path) return this._liveModelsCache;
    this._liveModelsPromise = this.appServerPool
      .listModels({
        codexBinPath: bin.path,
        extraPath: this.store.getExtraPath(),
        force,
      })
      .then((res) => {
        if (res?.models?.length) {
          this._liveModelsCache = res;
        }
        return res;
      })
      .catch(() => this._liveModelsCache)
      .finally(() => {
        this._liveModelsPromise = null;
      });
    return this._liveModelsPromise;
  }

  async readLiveRateLimitsAsync() {
    const fast = this.getCodexBinaryFast();
    const binPath = fast?.path || (await this.refreshCodexBinaryAsync())?.path || '';
    if (!binPath) return null;
    return this.appServerPool.readRateLimits({
      codexBinPath: binPath,
      extraPath: this.store.getExtraPath(),
    });
  }

  _loadDiskCache() {
    try {
      if (existsSync(this.cacheFile)) {
        const raw = JSON.parse(readFileSync(this.cacheFile, 'utf8'));
        // Require non-empty `version` so broken/ACL-locked WindowsApps paths are re-probed cleanly
        if (raw?.path && raw?.version && existsSync(raw.path)) {
          return {
            path: String(raw.path),
            version: String(raw.version),
            detectedAt: Number(raw.detectedAt) || Date.now(),
          };
        }
      }
    } catch {
      // ignore corrupt cache
    }
    return { path: null, version: null, detectedAt: 0 };
  }

  _saveDiskCache(info) {
    try {
      atomicWriteFileSync(this.cacheFile, JSON.stringify(info, null, 2));
    } catch {
      // ignore
    }
  }

  /**
   * Strictly 0ms non-blocking lookup for hot paths (app_get_state / sidedesk_open / list_personas).
   * NEVER spawns PowerShell or codex --version synchronously!
   */
  getCodexBinaryFast() {
    if (this._binCache.path && existsSync(this._binCache.path)) {
      return {
        path: this._binCache.path,
        version: this._binCache.version,
        checking: Boolean(this._probePromise),
      };
    }
    // Cached path vanished (e.g. Store app auto-updated) -> kick off async probe in background
    if (!this._probePromise) {
      this.refreshCodexBinaryAsync().catch(() => {});
    }
    return {
      path: null,
      version: null,
      checking: Boolean(this._probePromise),
    };
  }

  async _probeBinaryVersion(binPath) {
    try {
      const { stdout } = await execFileAsync(binPath, ['--version'], {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
      });
      return (stdout || '').trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Async non-blocking cross-platform probe (deduplicated for auto-probe).
   * Supports optional `customPath` override (if provided, validates and probes it first).
   */
  async refreshCodexBinaryAsync(customPath = '') {
    const cleanedCustom = String(customPath || '').trim();
    if (cleanedCustom) {
      if (existsSync(cleanedCustom) && statSync(cleanedCustom).isFile()) {
        const version = await this._probeBinaryVersion(cleanedCustom);
        return { path: cleanedCustom, version, detectedAt: Date.now(), custom: true };
      }
      return { path: null, version: null, detectedAt: Date.now(), custom: true };
    }

    if (this._probePromise) return this._probePromise;
    this._probePromise = (async () => {
      const candidates = [];
      const pushCandidate = (p) => {
        const s = String(p || '').trim();
        if (s && !candidates.includes(s) && existsSync(s)) {
          candidates.push(s);
        }
      };

      if (process.platform === 'win32') {
        const addNpmVendorCandidatesFromPrefix = (prefixDir) => {
          if (!prefixDir) return;
          const pkgRoot = join(prefixDir, 'node_modules', '@openai', 'codex');
          const triples = ['x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc'];
          for (const t of triples) {
            pushCandidate(join(pkgRoot, 'vendor', t, 'codex', 'codex.exe'));
            // Newer @openai/codex optional platform subpackages
            pushCandidate(
              join(prefixDir, 'node_modules', '@openai', `codex-win32-${t.startsWith('aarch64') ? 'arm64' : 'x64'}`, 'vendor', t, 'codex', 'codex.exe')
            );
            pushCandidate(
              join(pkgRoot, 'node_modules', '@openai', `codex-win32-${t.startsWith('aarch64') ? 'arm64' : 'x64'}`, 'vendor', t, 'codex', 'codex.exe')
            );
          }
        };

        // 1. Prefer standalone CLI (`npm i -g @openai/codex` native vendor binary or direct codex.exe on PATH)
        try {
          const { stdout } = await execFileAsync('where.exe', ['codex'], {
            encoding: 'utf8',
            timeout: 4_000,
            windowsHide: true,
          });
          const lines = (stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          for (const hit of lines) {
            if (/\.exe$/i.test(hit)) {
              pushCandidate(hit);
            } else {
              addNpmVendorCandidatesFromPrefix(dirname(hit));
            }
          }
        } catch {
          // ignore
        }

        const appData = process.env.APPDATA || '';
        const localAppData = process.env.LOCALAPPDATA || '';
        addNpmVendorCandidatesFromPrefix(dirname(process.execPath));
        if (appData) {
          addNpmVendorCandidatesFromPrefix(join(appData, 'npm'));
          pushCandidate(join(appData, 'npm', 'codex.exe'));
        }
        if (localAppData) {
          pushCandidate(join(localAppData, 'Programs', 'codex', 'codex.exe'));
          // 2. Codex Desktop unpacked user-space CLI binaries (`%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`)
          const unpackedRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
          try {
            if (existsSync(unpackedRoot)) {
              const entries = readdirSync(unpackedRoot, { withFileTypes: true });
              const unpackedHits = [];
              for (const ent of entries) {
                if (!ent.isDirectory()) continue;
                const candExe = join(unpackedRoot, ent.name, 'codex.exe');
                if (existsSync(candExe)) {
                  let mtimeMs = 0;
                  try {
                    mtimeMs = statSync(candExe).mtimeMs || 0;
                  } catch {
                    mtimeMs = 0;
                  }
                  unpackedHits.push({ candExe, mtimeMs });
                }
              }
              unpackedHits.sort((a, b) => b.mtimeMs - a.mtimeMs);
              for (const h of unpackedHits) pushCandidate(h.candExe);
            }
          } catch {
            // ignore
          }
        }

        // 3. Microsoft Store `OpenAI.Codex` package (`WindowsApps\...\codex.exe`)
        try {
          const { stdout } = await execFileAsync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation',
            ],
            { encoding: 'utf8', timeout: 10_000, windowsHide: true }
          );
          const loc = (stdout || '').trim();
          if (loc) {
            pushCandidate(join(loc, 'app', 'resources', 'codex.exe'));
          }
        } catch {
          // ignore
        }
      } else {
        try {
          const { stdout } = await execFileAsync('which', ['codex'], {
            encoding: 'utf8',
            timeout: 4_000,
          });
          const first = (stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
          pushCandidate(first);
        } catch {
          // ignore
        }

        const home = homedir();
        for (const c of [
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
          '/usr/bin/codex',
          join(home, '.local', 'bin', 'codex'),
          join(home, '.npm-global', 'bin', 'codex'),
          '/Applications/Codex.app/Contents/Resources/codex',
        ]) {
          pushCandidate(c);
        }
      }

      // Verify candidate actually executes `--version` (skips ACL-locked WindowsApps binaries!)
      let found = null;
      let version = null;
      for (const cand of candidates) {
        const ver = await this._probeBinaryVersion(cand);
        if (ver) {
          found = cand;
          version = ver;
          break;
        }
      }

      const next = { path: found, version, detectedAt: Date.now() };
      this._binCache = next;
      if (found && version) this._saveDiskCache(next);
      return next;
    })().finally(() => {
      this._probePromise = null;
    });
    return this._probePromise;
  }

  async ensureCodexBinaryAsync(customPath = '') {
    const cleanedCustom = String(customPath || '').trim();
    if (cleanedCustom) {
      if (!existsSync(cleanedCustom) || !statSync(cleanedCustom).isFile()) {
        throw new Error(`自定义的 Codex 路径不存在或不是可执行文件: ${cleanedCustom}`);
      }
      return { path: cleanedCustom, version: null, custom: true };
    }
    const fast = this.getCodexBinaryFast();
    if (fast.path) return fast;
    return this.refreshCodexBinaryAsync();
  }

  hasRunningJob(jobId) {
    return this.runningJobs.has(jobId);
  }

  _setStage(job, stage, stageLabel) {
    job.stage = stage;
    job.stageLabel = stageLabel;
    this.store.scheduleSave();
  }

  _notifyWaiters(jobId, job) {
    const set = this.waiters.get(jobId);
    if (!set) return;
    this.waiters.delete(jobId);
    for (const fn of set) {
      try {
        fn(job);
      } catch {
        // ignore
      }
    }
  }

  waitForJob(jobId, timeoutSec = 0) {
    const job = this.store.getJob(jobId);
    if (!job) return Promise.resolve(null);
    if (job.status !== 'running' || timeoutSec <= 0) {
      return Promise.resolve(job);
    }
    return new Promise((resolveDone) => {
      let set = this.waiters.get(jobId);
      if (!set) {
        set = new Set();
        this.waiters.set(jobId, set);
      }
      const timer = setTimeout(() => {
        set.delete(onDone);
        resolveDone(this.store.getJob(jobId));
      }, Math.min(timeoutSec, 180) * 1000);

      const onDone = (finishedJob) => {
        clearTimeout(timer);
        resolveDone(finishedJob);
      };
      set.add(onDone);
    });
  }

  _killProcessTree(pid, child) {
    if (process.platform === 'win32') {
      try {
        if (pid) {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            timeout: 5000,
          });
        }
      } catch {
        // ignore
      }
    } else if (pid) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        // ignore
      }
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      if (child && !child.killed) {
        child.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
  }

  _clearColdStartTimer(jobId) {
    const active = this.runningJobs.get(jobId);
    if (active?.coldStartTimer) {
      clearTimeout(active.coldStartTimer);
      active.coldStartTimer = null;
    }
  }

  _handleCodexEvent(job, session, evt) {
    if (!evt || typeof evt !== 'object') return;
    if (job.status === 'aborted') return;
    const type = evt.type;

    if (type === 'thread.started' && evt.thread_id) {
      this._clearColdStartTimer(job.id);
      job.codexThreadId = evt.thread_id;
      if (session) {
        session.codexThreadId = evt.thread_id;
        session.updatedAt = Date.now();
      }
      this._setStage(job, 'executing', '思考与执行中');
      this.store.appendJobEvent(job, 'system', `已建立 Codex 会话 ${evt.thread_id.slice(0, 8)}...`, evt);
      return;
    }

    if (type === 'turn.started') {
      this._clearColdStartTimer(job.id);
      job._lastTransientError = '';
      this._setStage(job, 'executing', '思考与执行中');
      this.store.appendJobEvent(job, 'system', '开始推理与执行...', evt);
      return;
    }

    if (type === 'turn.completed') {
      this._clearColdStartTimer(job.id);
      job._lastTransientError = '';
      if (evt.usage) job.usage = evt.usage;
      this.store.scheduleSave();
      return;
    }

    if (type === 'turn.failed' || type === 'error') {
      this._clearColdStartTimer(job.id);
      const msg = String(evt.error?.message || evt.message || JSON.stringify(evt)).trim();
      if (type === 'error' && /^Reconnecting\.\.\.\s*\d+\/\d+/i.test(msg)) {
        job._lastTransientError = msg;
        this._setStage(job, 'executing', '网络波动重连中...');
        this.store.appendJobEvent(job, 'system', `网络波动自动重连: ${msg}`, evt);
        return;
      }
      job.error = msg;
      this.store.appendJobEvent(job, 'error', `执行异常: ${msg}`, evt);
      return;
    }

    if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
      this._clearColdStartTimer(job.id);
      const item = evt.item;
      if (!item || typeof item !== 'object') return;

      if (item.type === 'error') {
        const msg = String(item.message || item.error?.message || '').trim();
        if (!msg || /^Under-development features enabled:/i.test(msg)) return;
        if (/^Reconnecting\.\.\.\s*\d+\/\d+/i.test(msg)) {
          job._lastTransientError = msg;
          this._setStage(job, 'executing', '网络波动重连中...');
          this.store.appendJobEvent(job, 'system', `网络波动自动重连: ${msg}`, evt);
          return;
        }
        job.error = msg;
        this.store.appendJobEvent(job, 'error', `执行异常: ${msg}`, evt);
        return;
      }

      job._lastTransientError = '';

      if (item.type === 'reasoning') {
        if (type === 'item.started') {
          this._setStage(job, 'thinking', '正在深度思考...');
          this.store.appendJobEvent(job, 'reasoning', '正在深度思考...', evt);
        } else if (type === 'item.completed' && typeof item.text === 'string' && item.text.trim()) {
          this.store.appendJobEvent(job, 'reasoning', item.text.slice(0, 260), evt);
        }
        return;
      }

      if (item.type === 'agent_message') {
        const txt = typeof item.text === 'string' ? item.text : '';
        if (txt) {
          this._setStage(job, 'executing', '正在输出回复...');
          job.liveReply = txt;
          if (type === 'item.completed') {
            job.finalReply = txt;
            this.store.appendJobEvent(job, 'message', txt.slice(0, 260), evt);
          } else {
            this.store.scheduleSave();
          }
        }
        return;
      }

      if (item.type === 'command_execution') {
        const cmd = item.command || item.cmd || '(command)';
        if (type === 'item.started') {
          this._setStage(job, 'executing', '执行命令中...');
          this.store.appendJobEvent(job, 'command', `执行命令: ${cmd}`, evt);
        } else if (type === 'item.completed') {
          const exitCode = item.exit_code ?? item.exitCode ?? null;
          job.commandsRun = job.commandsRun || [];
          job.commandsRun.push({
            command: String(cmd).slice(0, 300),
            exitCode,
          });
          this.store.appendJobEvent(job, 'command', `命令结束 (exit ${exitCode ?? '?'}): ${cmd}`, evt);
        }
        return;
      }

      if (item.type === 'file_change' && type === 'item.completed') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        if (changes.length > 0) {
          const summary = changes.map((c) => `${c.kind || 'edit'} ${c.path || ''}`).join(', ');
          this.store.appendJobEvent(job, 'file', `文件变更事件: ${summary}`, evt);
        }
        return;
      }

      if (item.type === 'mcp_tool_call') {
        const name = item.tool || item.name || 'mcp';
        this.store.appendJobEvent(
          job,
          'tool',
          type === 'item.started' ? `调用工具: ${name}` : `工具完成: ${name}`,
          evt
        );
      }
    }
  }

  /**
   * Returns IMMEDIATELY (< 50ms) with { job, session, shadow }.
   * Shadow preparation, binary resolution, and codex execution all happen asynchronously.
   */
  startJob({
    sourceDir,
    prompt,
    persona,
    session = null,
    sandbox = '',
    permissions = null,
    model = '',
    reasoningEffort = '',
    fastMode = undefined,
    cleanCodexConfig = undefined,
    createdBy = 'hakimi',
    title = '',
    images = [],
    attachments = [],
    shadowLimits = {},
    coldStartTimeoutMs = DEFAULT_COLD_START_TIMEOUT_MS,
    _overrideCommand = null, // internal hook for unit/e2e watchdog testing
  }) {
    const rawSourceDir = String(sourceDir || session?.sourceDir || '').trim();
    if (!rawSourceDir) {
      throw new Error('请指定目标工程目录 sourceDir');
    }
    const absSourceDir = resolve(rawSourceDir);
    if (!existsSync(absSourceDir) || !statSync(absSourceDir).isDirectory()) {
      throw new Error(`源工程目录不存在或不是文件夹: ${absSourceDir}`);
    }

    const effectiveModel = String(model || session?.model || persona.model).trim();
    const effectiveEffort = String(
      reasoningEffort || session?.reasoningEffort || persona.reasoningEffort || 'high'
    ).trim();
    const effectiveFastMode = typeof fastMode === 'boolean' ? fastMode : Boolean(persona.fastMode);
    const effectiveCleanConfig =
      typeof cleanCodexConfig === 'boolean' ? cleanCodexConfig : persona.cleanCodexConfig !== false;
    const effectivePerms = permissions
      ? normalizePermissions(permissions, sandbox || persona.defaultSandbox)
      : VALID_SANDBOXES.includes(sandbox)
        ? permissionsFromSandbox(sandbox)
        : normalizePermissions(persona.permissions, persona.defaultSandbox);
    const effectiveSandbox = permissionsToSandbox(effectivePerms);
    const isDirect = effectivePerms.fileScope === 'direct';

    const attachmentImages = Array.isArray(attachments)
      ? attachments.map((a) => a?.filePath).filter(Boolean)
      : [];
    const mergedImages = [...(Array.isArray(images) ? images : []), ...attachmentImages];
    const msgAttachments = Array.isArray(attachments)
      ? attachments.map((a) => ({
          id: a.id,
          name: a.name,
          mime: a.mime,
          previewDataUrl: a.previewDataUrl || '',
        }))
      : [];

    // Check existing active shadow on this session (skipped completely in turbo-direct)
    const existingShadow =
      !isDirect && session?.shadowId ? this.store.getShadow(session.shadowId) : null;
    const reusableShadow =
      existingShadow && existingShadow.status !== 'discarded' && existsSync(existingShadow.workDir)
        ? existingShadow
        : null;

    // Prevent concurrent or still-stopping child processes on same session, same shadow, or same direct sourceDir
    const normAbsSource = normalizePathForCompare(absSourceDir);
    const liveStopping = Array.from(this.runningJobs.keys())
      .map((id) => this.store.getJob(id))
      .find(
        (j) =>
          j &&
          ((session && j.sessionId === session.id) ||
            (reusableShadow && j.shadowId === reusableShadow.id) ||
            (isDirect && j.directMode && normalizePathForCompare(j.sourceDir) === normAbsSource))
      );
    if (liveStopping) {
      throw new Error(
        `上一轮进程 (${liveStopping.id.slice(0, 8)}) 正在收尾退出，请稍候片刻再发。`
      );
    }

    const busyJob = this.store.state.jobs.find(
      (j) =>
        j.status === 'running' &&
        ((session && j.sessionId === session.id) ||
          (reusableShadow && j.shadowId === reusableShadow.id) ||
          (isDirect && j.directMode && normalizePathForCompare(j.sourceDir) === normAbsSource))
    );
    if (busyJob) {
      throw new Error(
        `当前工位已有运行中的任务 (${busyJob.id.slice(0, 8)})，请等待完成或先点击中止。`
      );
    }

    if (!session) {
      const autoTitle =
        String(title || '').trim() || String(prompt).trim().replace(/\s+/g, ' ').slice(0, 24);
      session = this.store.createSession({
        personaId: persona.id,
        provider: 'codex-cli',
        title: autoTitle,
        sourceDir: absSourceDir,
        shadowId: reusableShadow ? reusableShadow.id : null,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
      });
    } else {
      session.provider = 'codex-cli';
      session.model = effectiveModel;
      session.reasoningEffort = effectiveEffort;
      session.updatedAt = Date.now();
    }

    const needsShadow = !isDirect && !reusableShadow;
    const jobId = `job-${randomUUID().slice(0, 12)}`;
    const job = this.store.addJob({
      id: jobId,
      sessionId: session.id,
      personaId: persona.id,
      personaName: persona.name,
      provider: 'codex-cli',
      createdBy: createdBy === 'boss' ? 'boss' : 'hakimi',
      sourceDir: absSourceDir,
      shadowId: isDirect ? null : reusableShadow ? reusableShadow.id : null,
      shadowWorkDir: isDirect ? absSourceDir : reusableShadow ? reusableShadow.workDir : null,
      directMode: isDirect,
      directSummary: null,
      sandbox: effectiveSandbox,
      permissions: effectivePerms,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      fastMode: effectiveFastMode,
      cleanCodexConfig: effectiveCleanConfig,
      prompt: String(prompt),
      status: 'running',
      stage: needsShadow ? 'preparing_shadow' : 'starting_engine',
      stageLabel: needsShadow
        ? '准备隔离副本'
        : isDirect
          ? '启动引擎（Turbo 直通）'
          : '启动引擎',
      codexThreadId: session.codexThreadId || null,
      resumed: Boolean(session.codexThreadId),
      events: [],
      commandsRun: [],
      liveReply: '',
      finalReply: '',
      usage: null,
      exitCode: null,
      error: null,
      abortReason: '',
      diffSummary: null,
      sourceIntegrity: null,
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
    });

    this.store.appendSessionMessage(session.id, {
      role: createdBy === 'boss' ? 'boss' : 'hakimi',
      text: String(prompt),
      jobId: job.id,
      attachments: msgAttachments,
    });

    const controller = new AbortController();
    this.runningJobs.set(job.id, {
      controller,
      child: null,
      pid: null,
      lastMsgFile: null,
      coldStartTimer: null,
      appServerClient: null,
      threadId: null,
      turnId: null,
      unsubscribe: null,
      abortFallbackTimer: null,
      _interruptSent: false,
    });

    setImmediate(() => {
      this._runPipeline({
        job,
        session,
        reusableShadow,
        absSourceDir,
        isDirect,
        persona,
        effectiveModel,
        effectiveEffort,
        effectiveFastMode,
        effectiveCleanConfig,
        effectiveSandbox,
        effectivePerms,
        prompt: String(prompt),
        images: mergedImages,
        shadowLimits,
        coldStartTimeoutMs,
        controller,
        _overrideCommand,
      });
    });

    return { job, session, shadow: reusableShadow };
  }

  async _runPipeline({
    job,
    session,
    reusableShadow,
    absSourceDir,
    isDirect = false,
    persona,
    effectiveModel,
    effectiveEffort,
    effectiveFastMode = false,
    effectiveCleanConfig = true,
    effectiveSandbox,
    effectivePerms,
    prompt,
    images,
    shadowLimits,
    coldStartTimeoutMs,
    controller,
    _overrideCommand,
  }) {
    const hadPriorThread = Boolean(session.codexThreadId);
    const prevAnchorSnapshot = session.anchorState ? { ...session.anchorState } : null;
    const rollbackUncommittedFirstTurn = () => {
      if (!hadPriorThread && session) {
        const hasAnyAssistantReply = Array.isArray(session.messages)
          ? session.messages.some((m) => m && m.role === 'assistant')
          : false;
        if (!hasAnyAssistantReply) {
          session.codexThreadId = null;
          if (prevAnchorSnapshot) {
            session.anchorState = prevAnchorSnapshot;
          }
        }
      }
    };

    const clearAbortFallbackTimer = () => {
      const cur = this.runningJobs.get(job.id);
      if (cur?.abortFallbackTimer) {
        clearTimeout(cur.abortFallbackTimer);
        cur.abortFallbackTimer = null;
      }
    };

    const finishFailure = (errMsg) => {
      this._clearColdStartTimer(job.id);
      clearAbortFallbackTimer();
      const cur = this.runningJobs.get(job.id);
      if (cur?.unsubscribe) {
        try {
          cur.unsubscribe();
        } catch {
          // ignore
        }
        cur.unsubscribe = null;
      }
      this.runningJobs.delete(job.id);
      delete job._lastTransientError;
      rollbackUncommittedFirstTurn();
      job.finishedAt = Date.now();
      if (job.status === 'aborted' || controller.signal.aborted) {
        job.status = 'aborted';
        job.stage = 'aborted';
        job.stageLabel = '已中止';
        this.store.appendJobEvent(
          job,
          'system',
          `任务已中止${job.abortReason ? `：${job.abortReason}` : ''}`
        );
        this.store.appendSessionMessage(session.id, {
          role: 'system',
          text: `已中止本次执行${job.abortReason ? `：${job.abortReason}` : ''}（不会自动重发）`,
          jobId: job.id,
        });
      } else {
        job.status = 'failed';
        job.stage = 'failed';
        job.stageLabel = '执行失败';
        job.error = redactSecrets(String(errMsg || '未知错误'), this.store.getKnownSecrets()).slice(0, 1000);
        this.store.appendJobEvent(job, 'error', job.error.slice(0, 320));
        this.store.appendSessionMessage(session.id, {
          role: 'system',
          text: `执行失败：${job.error.slice(0, 400)}`,
          jobId: job.id,
        });
      }
      this.store.flush();
      this._notifyWaiters(job.id, job);
    };

    // Stage 1: Prepare isolated shadow copy asynchronously (completely skipped in turbo-direct)
    let shadow = isDirect ? null : reusableShadow;
    if (!isDirect && !shadow) {
      this._setStage(job, 'preparing_shadow', '准备隔离副本');
      this.store.appendJobEvent(job, 'system', `正在为 ${absSourceDir} 准备隔离影子副本...`);
      try {
        shadow = await createShadowCopyAsync(this.store, absSourceDir, {
          ...shadowLimits,
          signal: controller.signal,
        });
        job.shadowId = shadow.id;
        job.shadowWorkDir = shadow.workDir;
        session.shadowId = shadow.id;
        session.sourceDir = shadow.sourceDir;
        this.store.appendJobEvent(
          job,
          'system',
          `影子副本 ${shadow.id} 就绪（${shadow.fileCount} 文件，已跳过 ${shadow.skippedDirs.length} 个重目录）`
        );
      } catch (err) {
        finishFailure(err?.name === 'AbortError' ? '影子副本准备阶段被用户中止' : err.message);
        return;
      }
    }

    const runWorkDir = isDirect ? absSourceDir : shadow.workDir;

    if (controller.signal.aborted || job.status === 'aborted') {
      finishFailure('已中止');
      return;
    }

    const finalizeTurn = async ({
      code,
      timedOutColdStart = false,
      stderrText = '',
      lastMsgFilePath = '',
      hasLiveContextUsage = false,
    }) => {
      this._clearColdStartTimer(job.id);
      clearAbortFallbackTimer();
      const cur = this.runningJobs.get(job.id);
      if (cur?.unsubscribe) {
        try {
          cur.unsubscribe();
        } catch {
          // ignore
        }
        cur.unsubscribe = null;
      }
      this.runningJobs.delete(job.id);

      let fileReply = '';
      if (lastMsgFilePath) {
        try {
          if (existsSync(lastMsgFilePath)) {
            fileReply = readFileSync(lastMsgFilePath, 'utf8').trim();
            unlinkSync(lastMsgFilePath);
          }
        } catch {
          // ignore
        }
      }

      if (fileReply) {
        job.finalReply = fileReply;
      } else if (!job.finalReply && job.liveReply) {
        job.finalReply = job.liveReply;
      }

      if (isDirect) {
        job.directSummary = await inspectDirectGitStatus(absSourceDir);
        job.diffSummary = null;
        job.sourceIntegrity = null;
      } else {
        // Stage 4: Compute ground-truth red/green Diff & source integrity verification
        this._setStage(job, 'computing_diff', '汇总红绿 Diff');
        let diff = null;
        try {
          if (shadow && existsSync(shadow.workDir)) {
            diff = computeShadowDiff(shadow);
            shadow.hasChanges = diff.hasChanges;
            shadow.changedCount = diff.stats.totalFiles;
            shadow.updatedAt = Date.now();
            job.diffSummary = {
              hasChanges: diff.hasChanges,
              stats: diff.stats,
              files: diff.files.map((f) => ({
                path: f.path,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
              })),
            };
          }
        } catch (err) {
          this.store.appendJobEvent(job, 'error', `影子 Diff 计算失败: ${err.message}`);
        }

        try {
          if (shadow && existsSync(shadow.manifestFile)) {
            job.sourceIntegrity = verifySourceUntouched(shadow, diff);
            if (!job.sourceIntegrity.untouched) {
              this.store.appendJobEvent(
                job,
                'error',
                `⚠️ 源目录基线完整性警告：检测到 ${job.sourceIntegrity.tamperedFiles.length} 个原目录文件发生变化！`
              );
            }
          }
        } catch (err) {
          this.store.appendJobEvent(job, 'error', `源目录校验失败: ${err.message}`);
        }
      }

      job.exitCode = code;
      job.finishedAt = Date.now();
      const transientErr = job._lastTransientError || '';
      delete job._lastTransientError;

      if (job.status === 'aborted' || controller.signal.aborted) {
        rollbackUncommittedFirstTurn();
        job.status = 'aborted';
        job.stage = 'aborted';
        job.stageLabel = '已中止';
        this.store.appendJobEvent(
          job,
          'system',
          `任务已中止${job.abortReason ? `：${job.abortReason}` : ''}`
        );
        this.store.appendSessionMessage(session.id, {
          role: 'system',
          text: `已中止本次执行${job.abortReason ? `：${job.abortReason}` : ''}（不会自动重发）`,
          jobId: job.id,
        });
      } else if (timedOutColdStart) {
        rollbackUncommittedFirstTurn();
        job.status = 'failed';
        job.stage = 'failed';
        job.stageLabel = '冷启动超时';
        this.store.appendSessionMessage(session.id, {
          role: 'system',
          text: job.error,
          jobId: job.id,
        });
      } else if (code === 0) {
        job.error = null;
        job.status = 'completed';
        job.stage = 'completed';
        job.stageLabel = '已完成';
        const dur = ((job.finishedAt - job.startedAt) / 1000).toFixed(1);
        this.store.appendJobEvent(job, 'system', `执行完成（耗时 ${dur}s）`);
        this.store.appendSessionMessage(session.id, {
          role: 'assistant',
          text: job.finalReply || '（任务已完成，无文本回复）',
          jobId: job.id,
          model: job.model,
          usage: job.usage,
        });
      } else {
        rollbackUncommittedFirstTurn();
        job.status = 'failed';
        job.stage = 'failed';
        job.stageLabel = '执行失败';
        job.error = redactSecrets(
          (job.error || transientErr || stderrText || `codex 退出码 ${code}`).trim(),
          this.store.getKnownSecrets()
        ).slice(0, 1000);
        this.store.appendJobEvent(job, 'error', `执行失败 (exit ${code}): ${job.error.slice(0, 260)}`);
        this.store.appendSessionMessage(session.id, {
          role: 'system',
          text: `执行失败 (exit ${code})：${job.error.slice(0, 400)}`,
          jobId: job.id,
        });
      }

      if (this.quotaReader) {
        try {
          const { contextUsage } = await this.quotaReader.refreshAll({
            threadId: hasLiveContextUsage ? '' : session.codexThreadId || job.codexThreadId || '',
          });
          if (contextUsage && !hasLiveContextUsage) {
            session.contextUsage = contextUsage;
          }
        } catch {
          // best-effort local quota/context snapshot refresh
        }
      }
      if (!session.contextUsage && code === 0 && job.usage && typeof job.usage === 'object') {
        const defaults = readCodexUserDefaults();
        const maxTokens = Number(defaults.modelContextWindows?.[effectiveModel]) || 0;
        const inputTokens = Math.max(0, Math.round(Number(job.usage.input_tokens) || 0));
        const outputTokens = Math.max(0, Math.round(Number(job.usage.output_tokens) || 0));
        const cachedTokens = Math.max(0, Math.round(Number(job.usage.cached_input_tokens) || 0));
        const reasoningTokens = Math.max(
          0,
          Math.round(Number(job.usage.reasoning_output_tokens) || 0)
        );
        const fallbackCtx = normalizeContextUsage({
          usedTokens: inputTokens + outputTokens,
          inputTokens,
          outputTokens,
          cachedTokens,
          reasoningTokens,
          maxTokens,
          source: 'codex-turn-usage',
          updatedAt: Date.now(),
        });
        if (fallbackCtx) {
          session.contextUsage = fallbackCtx;
        }
      }

      this.store.flush();
      this._notifyWaiters(job.id, job);
    };

    // Stage 2: Resolve Codex executable & launch engine (persistent app-server first, exec fallback)
    this._setStage(job, 'starting_engine', isDirect ? '启动引擎（Turbo 直通）' : '启动引擎');

    let execPath;
    let execArgs;
    let outboundPrompt = String(prompt || '');
    let devInst = '';
    let validImages = [];
    let winSandbox = '';
    const lastMsgFile = join(this.store.tmpDir, `last_${job.id}.txt`);
    const timeoutMs = Math.max(500, Number(coldStartTimeoutMs) || DEFAULT_COLD_START_TIMEOUT_MS);

    if (_overrideCommand) {
      execPath = _overrideCommand.command;
      execArgs = _overrideCommand.args || [];
    } else {
      let bin;
      try {
        bin = await this.ensureCodexBinaryAsync(persona?.customCodexPath || '');
      } catch (err) {
        finishFailure(err.message);
        return;
      }
      if (!bin?.path) {
        finishFailure('未找到本机 Codex CLI（请确认已安装 Codex CLI / Codex 桌面端，或在人物卡中填写自定义 Codex 路径）');
        return;
      }
      execPath = bin.path;

      const userProfile = this.store.getUserProfile();
      const profileBlock = composePersonaProfileBlock(persona, userProfile);
      const hadRollback = Boolean(session.pendingDiskRollbackNotice);
      if (hadRollback) {
        session.pendingDiskRollbackNotice = false;
      }
      const anchorEval = evaluateAnchorSync(session, profileBlock, prompt);
      this.store.scheduleSave();

      const turnGuidanceHeader = composeTurnGuidanceHeader({
        workDir: runWorkDir,
        permissions: effectivePerms,
        directMode: isDirect,
        hadRollback,
        inheritedSummary: session.inheritedSummary,
        isFirstTurnWithInherited: Boolean(session.inheritedSummary?.summary && !session.codexThreadId),
      });
      outboundPrompt = composeOutboundUserPayload({
        userPrompt: prompt,
        turnGuidanceHeader,
        recencySyncBlock: anchorEval.recencySyncBlock,
      });

      devInst = buildDeveloperInstructions(persona, {
        isDirect,
        absSourceDir: runWorkDir,
        permissions: effectivePerms,
        userProfile,
        inheritedSummary: session.inheritedSummary,
      });
      validImages = Array.isArray(images)
        ? images.map((x) => String(x || '').trim()).filter((p) => p && existsSync(p))
        : [];

      winSandbox =
        effectiveCleanConfig && !isDirect
          ? readCodexUserDefaults().windowsSandbox || 'unelevated'
          : '';

      // Primary path: persistent `codex app-server --stdio` JSON-RPC daemon
      const forceExecTransport =
        String(process.env.SIDEDESK_CODEX_TRANSPORT || '').trim().toLowerCase() === 'exec';

      if (!forceExecTransport) {
        const handledByAppServer = await this._tryRunViaAppServer({
          job,
          session,
          persona,
          execPath,
          runWorkDir,
          isDirect,
          effectiveModel,
          effectiveEffort,
          effectiveFastMode,
          effectiveCleanConfig,
          effectiveSandbox,
          effectivePerms,
          winSandbox,
          devInst,
          outboundPrompt,
          validImages,
          timeoutMs,
          controller,
          finishFailure,
          finalizeTurn,
        });
        if (handledByAppServer) {
          return;
        }
        if (controller.signal.aborted || job.status === 'aborted') {
          finishFailure('已中止');
          return;
        }
      }

      execArgs = buildCodexArgs({
        isDirect,
        isResume: Boolean(session.codexThreadId),
        sandbox: effectiveSandbox,
        permissions: effectivePerms,
        workDir: runWorkDir,
        effectiveModel,
        effectiveEffort,
        fastMode: effectiveFastMode,
        cleanCodexConfig: effectiveCleanConfig,
        windowsSandbox: winSandbox,
        devInst,
        validImages,
        lastMsgFile,
        codexThreadId: session.codexThreadId || '',
      });
    }

    if (controller.signal.aborted || job.status === 'aborted') {
      finishFailure('已中止');
      return;
    }

    job.transport = 'exec';
    this.store.appendJobEvent(
      job,
      'system',
      `启动 ${persona.name} [Codex exec] (${effectiveModel} / ${effectiveEffort} / ${isDirect ? '⚡ Turbo 直通' : effectiveSandbox}${session.codexThreadId ? ' / resume' : ''})`
    );

    let child;
    try {
      child = spawn(execPath, execArgs, {
        cwd: runWorkDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: buildAugmentedEnv(
          process.env,
          this.store.getExtraPath(),
          { NO_COLOR: '1' },
          getCodexBundledToolDirs(execPath)
        ),
      });
    } catch (err) {
      finishFailure(`拉起 Codex CLI 失败: ${err.message}`);
      return;
    }

    const active = this.runningJobs.get(job.id);
    if (!active || controller.signal.aborted || job.status === 'aborted') {
      this._killProcessTree(child.pid, child);
      finishFailure('已中止');
      return;
    }
    active.child = child;
    active.pid = child.pid;
    active.lastMsgFile = lastMsgFile;

    // Cold-start watchdog: abort cleanly if thread.started is not received within timeoutMs
    let timedOutColdStart = false;
    active.coldStartTimer = setTimeout(() => {
      if (job.status !== 'running') return;
      timedOutColdStart = true;
      job.error = `Codex 冷启动超时（${(timeoutMs / 1000).toFixed(0)}s 内未收到 thread.started 首包），可能是网络异常、登录过期或进程假死。已自动强杀进程，绝不自动重发。`;
      this.store.appendJobEvent(job, 'error', job.error);
      this._killProcessTree(child.pid, child);
    }, timeoutMs);

    let stdoutBuf = '';
    let stderrText = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const evt = JSON.parse(trimmed);
          this._handleCodexEvent(job, session, evt);
        } catch {
          this.store.appendJobEvent(job, 'system', trimmed.slice(0, 300));
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
      if (stderrText.length > 8000) stderrText = stderrText.slice(-8000);
    });

    child.on('error', (err) => {
      finishFailure(`进程启动错误: ${err.message}`);
    });

    child.on('close', async (code) => {
      if (stdoutBuf.trim()) {
        try {
          this._handleCodexEvent(job, session, JSON.parse(stdoutBuf.trim()));
        } catch {
          // ignore
        }
      }
      await finalizeTurn({
        code,
        timedOutColdStart,
        stderrText,
        lastMsgFilePath: lastMsgFile,
      });
    });

    try {
      child.stdin.end(outboundPrompt, 'utf8');
    } catch {
      // ignore
    }
  }

  /**
   * Executes a turn on the persistent `codex app-server --stdio` JSON-RPC daemon.
   * Returns `true` if handled (completed, failed, or aborted), or `false` if pre-turn setup
   * failed cleanly and the caller may safely fall back to legacy `codex exec`.
   */
  async _tryRunViaAppServer({
    job,
    session,
    persona,
    execPath,
    runWorkDir,
    isDirect,
    effectiveModel,
    effectiveEffort,
    effectiveFastMode,
    effectiveCleanConfig,
    effectiveSandbox,
    effectivePerms,
    winSandbox,
    devInst,
    outboundPrompt,
    validImages,
    timeoutMs,
    controller,
    finishFailure,
    finalizeTurn,
  }) {
    let client;
    try {
      client = await this.appServerPool.acquire({
        codexBinPath: execPath,
        cleanCodexConfig: effectiveCleanConfig,
        extraPath: this.store.getExtraPath(),
      });
    } catch (err) {
      if (controller.signal.aborted || job.status === 'aborted') return true;
      this.store.appendJobEvent(
        job,
        'system',
        `常驻 App-Server 不可用（${String(err.message || err).slice(0, 120)}），自动回退到 codex exec`
      );
      return false;
    }

    if (controller.signal.aborted || job.status === 'aborted') {
      finishFailure('已中止');
      return true;
    }

    const { sandboxMode, sandboxPolicy } = buildAppServerSandboxPolicy({
      isDirect,
      permissions: effectivePerms,
      sandbox: effectiveSandbox,
      workDir: runWorkDir,
    });
    const threadConfig = buildAppServerThreadConfig({
      isDirect,
      permissions: effectivePerms,
      sandbox: effectiveSandbox,
      cleanCodexConfig: effectiveCleanConfig,
      windowsSandbox: winSandbox,
    });
    const serviceTier = effectiveFastMode ? 'fast' : 'default';
    const isResume = Boolean(session.codexThreadId);

    let threadId = session.codexThreadId || '';
    try {
      if (isResume) {
        const res = await client.resumeThread({
          threadId,
          model: effectiveModel || null,
          serviceTier,
          cwd: runWorkDir,
          approvalPolicy: 'never',
          sandbox: sandboxMode,
          config: threadConfig,
          developerInstructions: devInst,
          excludeTurns: true,
        });
        threadId = res?.thread?.id || threadId;
      } else {
        const res = await client.startThread({
          model: effectiveModel || null,
          serviceTier,
          cwd: runWorkDir,
          approvalPolicy: 'never',
          sandbox: sandboxMode,
          config: threadConfig,
          developerInstructions: devInst,
          ephemeral: false,
        });
        threadId = res?.thread?.id || '';
      }
      if (!threadId) {
        throw new Error('app-server 未返回有效 threadId');
      }
    } catch (err) {
      if (controller.signal.aborted || job.status === 'aborted') {
        finishFailure('已中止');
        return true;
      }
      this.store.appendJobEvent(
        job,
        'system',
        `App-Server 会话准备失败（${String(err.message || err).slice(0, 140)}），自动回退到 codex exec`
      );
      return false;
    }

    if (controller.signal.aborted || job.status === 'aborted') {
      finishFailure('已中止');
      return true;
    }

    const active = this.runningJobs.get(job.id);
    if (!active) {
      finishFailure('已中止');
      return true;
    }

    job.transport = 'app-server';
    job.codexThreadId = threadId;
    if (session) {
      session.codexThreadId = threadId;
      session.updatedAt = Date.now();
    }
    this.store.appendJobEvent(
      job,
      'system',
      `启动 ${persona.name} [Codex App-Server 常驻] (${effectiveModel} / ${effectiveEffort} / ${isDirect ? '⚡ Turbo 直通' : effectiveSandbox}${isResume ? ' / resume' : ''})`
    );
    this.store.appendJobEvent(job, 'system', `已接入常驻 Codex 会话 ${threadId.slice(0, 8)}...`, {
      transport: 'app-server',
      threadId,
      resumed: isResume,
    });

    const inputItems = [{ type: 'text', text: outboundPrompt, text_elements: [] }];
    for (const imgPath of validImages) {
      inputItems.push({ type: 'localImage', path: imgPath });
    }

    const liveAgentBuffers = new Map();
    let currentTurnId = '';
    let hasLiveContextUsage = false;
    let timedOutColdStart = false;
    let settled = false;
    let resolveTurnDone;
    const turnDonePromise = new Promise((res) => {
      resolveTurnDone = res;
    });

    const finishTurnPromise = (result) => {
      if (settled) return;
      settled = true;
      resolveTurnDone(result);
    };

    const onNotification = (method, params = {}) => {
      if (settled) return;
      if (method === '__transport_closed__') {
        const msg = String(params.message || '常驻 App-Server 进程意外断开');
        if (job.status !== 'aborted' && !controller.signal.aborted && !timedOutColdStart) {
          job.error = job.error || msg;
          this.store.appendJobEvent(job, 'error', `常驻通道断开: ${msg}`, params);
        }
        finishTurnPromise({ code: 1, stderrText: msg });
        return;
      }

      const notifTurnId = params.turnId || params.turn?.id || '';
      if (currentTurnId && notifTurnId && notifTurnId !== currentTurnId) {
        return;
      }

      if (method === 'turn/started') {
        this._clearColdStartTimer(job.id);
        if (!currentTurnId && params.turn?.id) {
          currentTurnId = params.turn.id;
          active.turnId = currentTurnId;
        }
        job._lastTransientError = '';
        this._setStage(job, 'executing', '思考与执行中');
        this.store.appendJobEvent(job, 'system', '开始推理与执行...', {
          transport: 'app-server',
          turnId: currentTurnId,
        });
        if ((job.status === 'aborted' || controller.signal.aborted) && currentTurnId && !active._interruptSent) {
          active._interruptSent = true;
          client.interruptTurn(threadId, currentTurnId).catch(() => {});
        }
        return;
      }

      if (method === 'thread/tokenUsage/updated') {
        const tu = params.tokenUsage;
        const last = tu?.last || tu?.total || null;
        if (last && typeof last === 'object') {
          const inputTokens = Math.max(0, Math.round(Number(last.inputTokens) || 0));
          const outputTokens = Math.max(0, Math.round(Number(last.outputTokens) || 0));
          const cachedTokens = Math.max(0, Math.round(Number(last.cachedInputTokens) || 0));
          const reasoningTokens = Math.max(0, Math.round(Number(last.reasoningOutputTokens) || 0));
          const totalTokens = Math.max(
            0,
            Math.round(Number(last.totalTokens) || inputTokens + outputTokens)
          );
          job.usage = {
            input_tokens: inputTokens,
            cached_input_tokens: cachedTokens,
            output_tokens: outputTokens,
            reasoning_output_tokens: reasoningTokens,
          };
          const maxTokens =
            Number(tu?.modelContextWindow) ||
            Number(readCodexUserDefaults().modelContextWindows?.[effectiveModel]) ||
            0;
          const ctx = normalizeContextUsage({
            usedTokens: totalTokens,
            inputTokens,
            outputTokens,
            cachedTokens,
            reasoningTokens,
            maxTokens,
            source: 'codex-app-server',
            updatedAt: Date.now(),
          });
          if (ctx) {
            session.contextUsage = ctx;
            hasLiveContextUsage = true;
          }
          this.store.scheduleSave();
        }
        return;
      }

      if (method === 'error') {
        this._clearColdStartTimer(job.id);
        const msg = String(
          params.error?.message || params.message || JSON.stringify(params)
        ).trim();
        if (params.willRetry || /^Reconnecting\.\.\.\s*\d+\/\d+/i.test(msg)) {
          job._lastTransientError = msg;
          this._setStage(job, 'executing', '网络波动重连中...');
          this.store.appendJobEvent(job, 'system', `网络波动自动重连: ${msg}`, {
            willRetry: true,
            message: msg,
          });
          return;
        }
        job.error = msg;
        this.store.appendJobEvent(job, 'error', `执行异常: ${msg}`, {
          willRetry: false,
          message: msg,
          additionalDetails: params.error?.additionalDetails || null,
        });
        return;
      }

      if (method === 'item/agentMessage/delta') {
        this._clearColdStartTimer(job.id);
        job._lastTransientError = '';
        const itemId = String(params.itemId || '__default__');
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) {
          const next = (liveAgentBuffers.get(itemId) || '') + delta;
          liveAgentBuffers.set(itemId, next);
          job.liveReply = next;
          this._setStage(job, 'executing', '正在输出回复...');
        }
        return;
      }

      if (
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/textDelta'
      ) {
        this._clearColdStartTimer(job.id);
        if (job.stage !== 'thinking') {
          this._setStage(job, 'thinking', '正在深度思考...');
        }
        return;
      }

      if (method === 'item/started' || method === 'item/completed') {
        this._clearColdStartTimer(job.id);
        job._lastTransientError = '';
        const item = params.item;
        if (!item || typeof item !== 'object') return;
        const isStarted = method === 'item/started';
        const isCompleted = method === 'item/completed';

        if (item.type === 'reasoning') {
          if (isStarted) {
            this._setStage(job, 'thinking', '正在深度思考...');
            this.store.appendJobEvent(job, 'reasoning', '正在深度思考...', {
              itemType: 'reasoning',
              phase: 'started',
            });
          } else if (isCompleted) {
            const sumText = [
              ...(Array.isArray(item.summary) ? item.summary : []),
              ...(Array.isArray(item.content) ? item.content : []),
            ]
              .map((x) => String(x || '').trim())
              .filter(Boolean)
              .join('\n');
            if (sumText) {
              this.store.appendJobEvent(job, 'reasoning', sumText.slice(0, 260), {
                itemType: 'reasoning',
                phase: 'completed',
                summary: sumText.slice(0, 2000),
              });
            }
          }
          return;
        }

        if (item.type === 'agentMessage') {
          const txt =
            (typeof item.text === 'string' && item.text) ||
            (item.id ? liveAgentBuffers.get(String(item.id)) || '' : '');
          if (txt) {
            this._setStage(job, 'executing', '正在输出回复...');
            job.liveReply = txt;
            if (isCompleted) {
              job.finalReply = txt;
              this.store.appendJobEvent(job, 'message', txt.slice(0, 260), {
                itemType: 'agentMessage',
                phase: item.phase || null,
                text: txt.slice(0, 4000),
              });
            } else {
              this.store.scheduleSave();
            }
          }
          return;
        }

        if (item.type === 'commandExecution') {
          const cmd = String(item.command || '(command)');
          if (isStarted) {
            this._setStage(job, 'executing', '执行命令中...');
            this.store.appendJobEvent(job, 'command', `执行命令: ${cmd}`, {
              itemType: 'commandExecution',
              phase: 'started',
              command: cmd.slice(0, 600),
              cwd: String(item.cwd || ''),
            });
          } else if (isCompleted) {
            const exitCode = item.exitCode ?? null;
            const durationMs = item.durationMs ?? null;
            const output = String(item.aggregatedOutput || '');
            job.commandsRun = job.commandsRun || [];
            job.commandsRun.push({
              command: cmd.slice(0, 300),
              exitCode,
            });
            this.store.appendJobEvent(
              job,
              'command',
              `命令结束 (exit ${exitCode ?? '?'}): ${cmd}`,
              {
                itemType: 'commandExecution',
                phase: 'completed',
                command: cmd.slice(0, 600),
                cwd: String(item.cwd || ''),
                exitCode,
                durationMs,
                status: item.status || '',
                output: output.slice(0, 4000),
                outputTruncated: output.length > 4000,
              }
            );
          }
          return;
        }

        if (item.type === 'fileChange' && isCompleted) {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          if (changes.length > 0) {
            const normalized = changes.slice(0, 30).map((c) => {
              const kindStr = typeof c?.kind === 'string' ? c.kind : c?.kind?.type || 'edit';
              return {
                path: String(c?.path || ''),
                kind: kindStr,
                movePath: c?.kind?.move_path || null,
                diff: String(c?.diff || '').slice(0, 2000),
              };
            });
            const summary = normalized.map((c) => `${c.kind} ${c.path}`).join(', ');
            this.store.appendJobEvent(job, 'file', `文件变更事件: ${summary}`, {
              itemType: 'fileChange',
              status: item.status || '',
              changes: normalized,
            });
          }
          return;
        }

        if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
          const toolName = item.server
            ? `${item.server}.${item.tool || 'mcp'}`
            : item.tool || item.name || 'tool';
          this.store.appendJobEvent(
            job,
            'tool',
            isStarted ? `调用工具: ${toolName}` : `工具完成: ${toolName}`,
            {
              itemType: item.type,
              phase: isStarted ? 'started' : 'completed',
              tool: toolName,
              server: item.server || null,
              status: item.status || '',
              durationMs: item.durationMs ?? null,
              error: item.error?.message || null,
            }
          );
          return;
        }

        if (item.type === 'webSearch' && isCompleted) {
          const q = String(item.query || '').trim();
          this.store.appendJobEvent(job, 'tool', `网页检索: ${q || '(search)'}`, {
            itemType: 'webSearch',
            query: q.slice(0, 300),
          });
        }
        return;
      }

      if (method === 'turn/completed') {
        this._clearColdStartTimer(job.id);
        job._lastTransientError = '';
        const turn = params.turn || {};
        if (Array.isArray(turn.items)) {
          for (let i = turn.items.length - 1; i >= 0; i--) {
            const it = turn.items[i];
            if (it?.type === 'agentMessage' && typeof it.text === 'string' && it.text.trim()) {
              if (!job.finalReply) job.finalReply = it.text;
              break;
            }
          }
        }
        const st = String(turn.status || 'completed');
        if (st === 'completed') {
          finishTurnPromise({ code: 0, stderrText: '' });
        } else if (st === 'interrupted') {
          const errMsg = turn.error?.message || '任务已中断';
          if (job.status !== 'aborted' && !controller.signal.aborted && !timedOutColdStart) {
            job.error = job.error || errMsg;
          }
          finishTurnPromise({ code: 130, stderrText: errMsg });
        } else {
          const detail = [turn.error?.message, turn.error?.additionalDetails]
            .filter(Boolean)
            .join(' — ');
          if (detail) job.error = detail;
          finishTurnPromise({ code: 1, stderrText: detail || `turn ${st}` });
        }
      }
    };

    const unsubscribe = client.subscribeThread(threadId, onNotification);
    active.appServerClient = client;
    active.threadId = threadId;
    active.unsubscribe = unsubscribe;

    active.coldStartTimer = setTimeout(() => {
      if (job.status !== 'running' || settled) return;
      timedOutColdStart = true;
      job.error = `Codex 冷启动超时（${(timeoutMs / 1000).toFixed(0)}s 内未收到首包响应），可能是网络异常、登录过期或进程假死。已自动中断，绝不自动重发。`;
      this.store.appendJobEvent(job, 'error', job.error);
      if (currentTurnId) {
        client.interruptTurn(threadId, currentTurnId).catch(() => {});
      }
      active.abortFallbackTimer = setTimeout(() => {
        if (!settled) {
          this.appServerPool.disposeClient(client, '冷启动超时强制重置 App-Server');
        }
      }, 2_500);
    }, timeoutMs);

    try {
      const turnRes = await client.startTurn({
        threadId,
        input: inputItems,
        cwd: runWorkDir,
        approvalPolicy: 'never',
        sandboxPolicy,
        model: effectiveModel || null,
        serviceTier,
        effort: effectiveEffort || null,
      });
      if (turnRes?.turn?.id) {
        currentTurnId = turnRes.turn.id;
        active.turnId = currentTurnId;
      }
      if ((job.status === 'aborted' || controller.signal.aborted) && currentTurnId && !active._interruptSent) {
        active._interruptSent = true;
        client.interruptTurn(threadId, currentTurnId).catch(() => {});
      }
    } catch (err) {
      this._clearColdStartTimer(job.id);
      unsubscribe();
      active.unsubscribe = null;
      active.appServerClient = null;
      active.threadId = null;
      active.turnId = null;
      if (controller.signal.aborted || job.status === 'aborted') {
        finishFailure('已中止');
        return true;
      }
      const msg = String(err?.message || err || '');
      const isProtocolReject =
        /method not found|invalid params|unknown variant|missing field|deserialize/i.test(msg);
      if (isProtocolReject) {
        this.store.appendJobEvent(
          job,
          'system',
          `App-Server 协议不兼容（${msg.slice(0, 120)}），自动回退到 codex exec`
        );
        return false;
      }
      finishFailure(`App-Server 启动回合失败: ${msg}`);
      return true;
    }

    const result = await turnDonePromise;
    await finalizeTurn({
      code: result.code,
      timedOutColdStart,
      stderrText: result.stderrText || '',
      hasLiveContextUsage,
    });
    return true;
  }

  abortJob(jobId, reason = '用户手动中止') {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error(`未找到任务: ${jobId}`);
    if (job.status !== 'running') {
      return { aborted: false, status: job.status, job };
    }

    job.status = 'aborted';
    job.stage = 'aborted';
    job.stageLabel = '已中止';
    job.abortReason = String(reason || '用户手动中止').trim();

    const active = this.runningJobs.get(job.id);
    if (active) {
      this._clearColdStartTimer(job.id);
      active.controller.abort();
      if (active.appServerClient && active.threadId) {
        if (active.turnId && !active._interruptSent) {
          active._interruptSent = true;
          active.appServerClient.interruptTurn(active.threadId, active.turnId).catch(() => {});
        }
        if (!active.abortFallbackTimer) {
          const targetClient = active.appServerClient;
          active.abortFallbackTimer = setTimeout(() => {
            if (this.runningJobs.has(job.id)) {
              this.appServerPool.disposeClient(
                targetClient,
                '中止任务等待超时，重置常驻 App-Server'
              );
            }
          }, 4_000);
        }
      } else if (active.child || active.pid) {
        this._killProcessTree(active.pid, active.child);
      }
    }

    this.store.flush();
    return { aborted: true, status: 'aborted', job };
  }

  abortAllJobs(reason = '全局急停熔断') {
    const ids = Array.from(this.runningJobs.keys());
    const abortedIds = [];
    for (const id of ids) {
      try {
        const res = this.abortJob(id, reason);
        if (res.aborted) abortedIds.push(id);
      } catch {
        // ignore
      }
    }
    return abortedIds;
  }

  /**
   * Ephemeral, read-only, low-effort summarization call using local codex.exe.
   * Zero shadow copy, no shell commands, never persists thread history.
   */
  async runOneShotSummary(persona, promptText, { timeoutMs = 90_000 } = {}) {
    const bin = await this.ensureCodexBinaryAsync(persona?.customCodexPath || '');
    if (!bin?.path) {
      throw new Error('未检测到本机 Codex CLI，无法使用该成员整理摘要');
    }

    // Fast path: reuse persistent app-server with ephemeral read-only low-effort thread
    const forceExec =
      String(process.env.SIDEDESK_CODEX_TRANSPORT || '').trim().toLowerCase() === 'exec';
    if (!forceExec) {
      try {
        const client = await this.appServerPool.acquire({
          codexBinPath: bin.path,
          cleanCodexConfig: true,
          extraPath: this.store.getExtraPath(),
        });
        const tRes = await client.startThread({
          model: persona?.model || null,
          serviceTier: 'default',
          cwd: this.store.tmpDir,
          approvalPolicy: 'never',
          sandbox: 'read-only',
          config: {
            'features.shell_tool': false,
            'features.unified_exec': false,
          },
          ephemeral: true,
        });
        const threadId = tRes?.thread?.id;
        if (threadId) {
          const text = await new Promise((resolveSum, rejectSum) => {
            let liveBuf = '';
            let finalText = '';
            let settled = false;
            let turnId = '';
            const done = (err, val) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              unsub();
              if (err) rejectSum(err);
              else resolveSum(val);
            };
            const unsub = client.subscribeThread(threadId, (method, params = {}) => {
              if (method === '__transport_closed__') {
                done(new Error(params.message || 'app-server 断开'));
                return;
              }
              if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
                liveBuf += params.delta;
              } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
                if (typeof params.item.text === 'string' && params.item.text.trim()) {
                  finalText = params.item.text;
                }
              } else if (method === 'turn/completed') {
                const st = params.turn?.status || 'completed';
                if (st === 'completed') {
                  const out = (finalText || liveBuf).trim();
                  if (out) done(null, out);
                  else done(new Error('app-server 摘要返回空内容'));
                } else {
                  done(new Error(params.turn?.error?.message || `app-server 摘要失败 (${st})`));
                }
              }
            });
            const timer = setTimeout(() => {
              if (turnId) client.interruptTurn(threadId, turnId).catch(() => {});
              done(new Error(`压缩摘要超时 (${Math.round(timeoutMs / 1000)}s)`));
            }, timeoutMs);

            client
              .startTurn({
                threadId,
                input: [{ type: 'text', text: String(promptText || ''), text_elements: [] }],
                cwd: this.store.tmpDir,
                approvalPolicy: 'never',
                sandboxPolicy: { type: 'readOnly', networkAccess: false },
                model: persona?.model || null,
                serviceTier: 'default',
                effort: 'low',
              })
              .then((res) => {
                turnId = res?.turn?.id || '';
              })
              .catch((err) => done(err));
          });
          if (text) return text;
        }
      } catch {
        // fall back to one-shot codex exec --ephemeral
      }
    }

    const outFile = join(this.store.tmpDir, `sum_${randomUUID().slice(0, 10)}.txt`);
    const args = [
      'exec',
      '--ephemeral',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--json',
      '-s',
      'read-only',
      '-c',
      'approval_policy="never"',
      '-c',
      'features.apps=false',
      '-c',
      'features.plugins=false',
      '-c',
      'features.skip_host_skill_discovery=true',
      '-c',
      'suppress_unstable_features_warning=true',
      '-c',
      'features.shell_tool=false',
      '-c',
      'features.unified_exec=false',
      '-c',
      'service_tier="default"',
      '-c',
      'model_reasoning_effort="low"',
      '-C',
      this.store.tmpDir,
      '-o',
      outFile,
    ];
    if (persona?.model) args.push('-m', persona.model);
    args.push('-');

    return new Promise((resolveSum, rejectSum) => {
      let stdoutBuf = '';
      let lastAgentMsg = '';
      let stderrText = '';
      let settled = false;

      const child = spawn(bin.path, args, {
        cwd: this.store.tmpDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: buildAugmentedEnv(
          process.env,
          this.store.getExtraPath(),
          { NO_COLOR: '1' },
          getCodexBundledToolDirs(bin.path)
        ),
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._killProcessTree(child.pid, child);
        rejectSum(new Error(`压缩摘要超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const evt = JSON.parse(trimmed);
            if (evt?.item?.type === 'agent_message' && typeof evt.item.text === 'string') {
              lastAgentMsg = evt.item.text;
            }
          } catch {
            // ignore
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrText += chunk;
        if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectSum(new Error(`拉起 codex 压缩摘要失败: ${err.message}`));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.quotaReader) {
          this.quotaReader.getQuota({ force: true }).catch(() => {});
        }
        let fileReply = '';
        try {
          if (existsSync(outFile)) {
            fileReply = readFileSync(outFile, 'utf8').trim();
            unlinkSync(outFile);
          }
        } catch {
          // ignore
        }
        const text = (fileReply || lastAgentMsg || '').trim();
        if (code === 0 && text) {
          resolveSum(text);
        } else {
          rejectSum(
            new Error(stderrText.trim() || `codex 压缩摘要失败 (exit ${code})`)
          );
        }
      });

      try {
        child.stdin.end(String(promptText || ''), 'utf8');
      } catch {
        // ignore
      }
    });
  }

  shutdownAll() {
    for (const [jobId, active] of this.runningJobs.entries()) {
      this._clearColdStartTimer(jobId);
      if (active.abortFallbackTimer) {
        clearTimeout(active.abortFallbackTimer);
        active.abortFallbackTimer = null;
      }
      if (active.unsubscribe) {
        try {
          active.unsubscribe();
        } catch {
          // ignore
        }
        active.unsubscribe = null;
      }
      try {
        active.controller.abort();
      } catch {
        // ignore
      }
      if (active.child || active.pid) {
        this._killProcessTree(active.pid, active.child);
      }
      const job = this.store.getJob(jobId);
      if (job && job.status === 'running') {
        job.status = 'needs_review';
        job.stage = 'needs_review';
        job.stageLabel = '结果待核对';
        job.error = 'MCP Server 退出，原运行中任务已安全终止（结果待核对）';
        job.finishedAt = Date.now();
      }
    }
    this.runningJobs.clear();
    this.appServerPool.shutdownAll();
    try {
      this.store.flush();
    } catch {
      // ignore
    }
  }
}
