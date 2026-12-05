import { spawn, spawnSync } from 'node:child_process';
import { sep } from 'node:path';
import {
  buildAugmentedEnv,
  getCodexBundledToolDirs,
  normalizePathForCompare,
} from './security.mjs';
import { normalizePermissions, permissionsToSandbox, VALID_REASONING_EFFORTS } from './store.mjs';

export const APP_SERVER_INIT_TIMEOUT_MS = 15_000;
export const APP_SERVER_RPC_TIMEOUT_MS = 30_000;

export function buildAppServerSpawnArgs({ cleanCodexConfig = true } = {}) {
  const args = [];
  if (cleanCodexConfig !== false) {
    args.push(
      '-c',
      'mcp_servers={}',
      '-c',
      'notify=[]',
      '-c',
      'approval_policy="never"',
      '-c',
      'features.apps=false',
      '-c',
      'features.plugins=false',
      '-c',
      'features.skip_host_skill_discovery=true',
      '-c',
      'suppress_unstable_features_warning=true'
    );
  }
  args.push('app-server', '--stdio');
  return args;
}

export function buildAppServerSandboxPolicy({
  isDirect = false,
  permissions = null,
  sandbox = 'workspace-write',
  workDir = '',
} = {}) {
  const effectivePerms = normalizePermissions(
    permissions,
    isDirect ? 'turbo-direct' : sandbox
  );
  const direct = Boolean(isDirect || effectivePerms.fileScope === 'direct');
  if (direct) {
    return {
      sandboxMode: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  }
  if (effectivePerms.fileScope === 'read-only') {
    return {
      sandboxMode: 'read-only',
      sandboxPolicy: {
        type: 'readOnly',
        networkAccess: false,
      },
    };
  }
  return {
    sandboxMode: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: workDir ? [workDir] : [],
      networkAccess: effectivePerms.networkPolicy === 'allow',
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}

export function buildAppServerThreadConfig({
  isDirect = false,
  permissions = null,
  sandbox = 'workspace-write',
  cleanCodexConfig = true,
  windowsSandbox = '',
} = {}) {
  const effectivePerms = normalizePermissions(
    permissions,
    isDirect ? 'turbo-direct' : sandbox
  );
  const direct = Boolean(isDirect || effectivePerms.fileScope === 'direct');
  const cfg = {};

  if (direct) {
    cfg['shell_environment_policy.inherit'] = 'all';
  } else {
    if (process.platform === 'win32' && cleanCodexConfig !== false && windowsSandbox) {
      cfg['windows.sandbox'] = windowsSandbox;
    }
    if (effectivePerms.fileScope === 'shadow') {
      cfg['sandbox_workspace_write.network_access'] = effectivePerms.networkPolicy === 'allow';
    }
  }

  if (effectivePerms.commandPolicy === 'disabled') {
    cfg['features.shell_tool'] = false;
    cfg['features.unified_exec'] = false;
  } else {
    cfg['features.shell_tool'] = true;
    cfg['features.unified_exec'] = true;
  }

  return cfg;
}

function killProcessTree(pid, child) {
  if (process.platform === 'win32') {
    try {
      if (pid) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 4_000,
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

export class CodexAppServerClient {
  constructor({
    codexBinPath,
    cleanCodexConfig = true,
    extraPath = '',
    onRateLimits = null,
    onClose = null,
  }) {
    this.codexBinPath = codexBinPath;
    this.cleanCodexConfig = cleanCodexConfig !== false;
    this.extraPath = String(extraPath || '');
    this.onRateLimits = typeof onRateLimits === 'function' ? onRateLimits : null;
    this.onClose = typeof onClose === 'function' ? onClose : null;

    this.child = null;
    this.pid = null;
    this.ready = false;
    this.disposed = false;
    this._exitHandled = false;
    this.lastActivityAt = Date.now();
    this._startPromise = null;
    this._nextId = 1;
    this._stdoutBuf = '';
    this._stderrTail = '';
    this._pending = new Map(); // id -> { resolve, reject, timer, method }
    this._threadListeners = new Map(); // threadId -> Set<fn(method, params)>
    this._touchedCwds = new Set(); // normalized paths referenced by threads on this daemon
    this._cachedModels = null;
    this._cachedModelsAt = 0;
  }

  get activeThreadCount() {
    return this._threadListeners.size;
  }

  get isAlive() {
    return Boolean(!this.disposed && this.child && !this.child.killed && this.child.exitCode === null);
  }

  subscribeThread(threadId, listener) {
    const id = String(threadId || '').trim();
    if (!id || typeof listener !== 'function') return () => {};
    let set = this._threadListeners.get(id);
    if (!set) {
      set = new Set();
      this._threadListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      const cur = this._threadListeners.get(id);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this._threadListeners.delete(id);
    };
  }

  async ensureStarted() {
    if (this.ready && this.isAlive) return;
    if (this.disposed) {
      throw new Error('Codex App-Server 客户端已销毁');
    }
    if (this._startPromise) return this._startPromise;

    this._startPromise = (async () => {
      const spawnArgs = buildAppServerSpawnArgs({ cleanCodexConfig: this.cleanCodexConfig });
      const env = buildAugmentedEnv(
        process.env,
        this.extraPath,
        { NO_COLOR: '1' },
        getCodexBundledToolDirs(this.codexBinPath)
      );

      let child;
      try {
        child = spawn(this.codexBinPath, spawnArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
          env,
        });
      } catch (err) {
        throw new Error(`启动 codex app-server 失败: ${err.message}`);
      }

      this.child = child;
      this.pid = child.pid;
      this._stdoutBuf = '';
      this._stderrTail = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this._onStdoutChunk(chunk));

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        this._stderrTail += chunk;
        if (this._stderrTail.length > 4000) {
          this._stderrTail = this._stderrTail.slice(-4000);
        }
      });

      child.on('error', (err) => {
        this._handleProcessExit(`codex app-server 进程错误: ${err.message}`);
      });

      child.on('close', (code, signal) => {
        const detail = this._stderrTail.trim();
        this._handleProcessExit(
          `codex app-server 已退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail ? `: ${detail.slice(0, 260)}` : ''}`
        );
      });

      await this.request(
        'initialize',
        { clientInfo: { name: 'sidedesk', version: '0.2.0' } },
        APP_SERVER_INIT_TIMEOUT_MS
      );
      this.notify('initialized', {});
      this.ready = true;
      this.lastActivityAt = Date.now();
    })()
      .catch((err) => {
        this.dispose(err.message);
        throw err;
      })
      .finally(() => {
        this._startPromise = null;
      });

    return this._startPromise;
  }

  _writeLine(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('codex app-server 标准输入通道已关闭');
    }
    this.child.stdin.write(JSON.stringify(obj) + '\n');
    this.lastActivityAt = Date.now();
  }

  notify(method, params = {}) {
    this._writeLine({ jsonrpc: '2.0', method, params });
  }

  request(method, params = {}, timeoutMs = APP_SERVER_RPC_TIMEOUT_MS) {
    const id = this._nextId++;
    return new Promise((resolveReq, rejectReq) => {
      if (!this.child || this.child.exitCode !== null || this.disposed) {
        rejectReq(new Error(`codex app-server 未运行，无法调用 ${method}`));
        return;
      }
      const timer = setTimeout(() => {
        this._pending.delete(id);
        rejectReq(new Error(`codex app-server 调用超时 (${method}, ${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      this._pending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        method,
      });

      try {
        this._writeLine({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        rejectReq(err);
      }
    });
  }

  _onStdoutChunk(chunk) {
    this.lastActivityAt = Date.now();
    this._stdoutBuf += chunk;
    let nl;
    while ((nl = this._stdoutBuf.indexOf('\n')) >= 0) {
      const line = this._stdoutBuf.slice(0, nl).trim();
      this._stdoutBuf = this._stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this._dispatchMessage(msg);
    }
  }

  _dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1. Response to client-initiated RPC
    if (msg.id != null && !msg.method) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const errMsg =
          typeof msg.error === 'string'
            ? msg.error
            : msg.error.message || JSON.stringify(msg.error);
        entry.reject(new Error(errMsg));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (must answer so the server never blocks waiting!)
    if (msg.id != null && typeof msg.method === 'string') {
      this._handleServerRequest(msg);
      return;
    }

    // 3. Server notification
    if (typeof msg.method === 'string') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      if (msg.method === 'account/rateLimits/updated' && this.onRateLimits) {
        const rl = params.rateLimits || params.rateLimitsByLimitId?.codex || null;
        if (rl) {
          try {
            this.onRateLimits(rl);
          } catch {
            // ignore callback errors
          }
        }
      }

      const threadId =
        params.threadId ||
        params.thread?.id ||
        params.turn?.threadId ||
        '';
      if (threadId && this._threadListeners.has(threadId)) {
        const listeners = Array.from(this._threadListeners.get(threadId));
        for (const fn of listeners) {
          try {
            fn(msg.method, params);
          } catch {
            // ignore listener error
          }
        }
      }
    }
  }

  _handleServerRequest(msg) {
    const respondResult = (result) => {
      try {
        this._writeLine({ jsonrpc: '2.0', id: msg.id, result });
      } catch {
        // ignore
      }
    };
    const respondError = (code, message) => {
      try {
        this._writeLine({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
      } catch {
        // ignore
      }
    };

    if (
      msg.method === 'item/commandExecution/requestApproval' ||
      msg.method === 'item/fileChange/requestApproval'
    ) {
      respondResult({ decision: 'decline' });
      return;
    }
    if (msg.method === 'item/tool/requestUserInput') {
      respondResult({ answers: {} });
      return;
    }
    respondError(-32601, `SideDesk does not handle interactive server request: ${msg.method}`);
  }

  _handleProcessExit(reason) {
    if (this._exitHandled) return;
    this._exitHandled = true;
    this.ready = false;
    const err = new Error(reason || 'codex app-server 连接已断开');

    for (const [, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch {
        // ignore
      }
    }
    this._pending.clear();

    for (const [threadId, set] of Array.from(this._threadListeners.entries())) {
      for (const fn of Array.from(set)) {
        try {
          fn('__transport_closed__', { threadId, message: err.message });
        } catch {
          // ignore
        }
      }
    }
    this._threadListeners.clear();

    this.child = null;
    this.pid = null;

    if (this.onClose) {
      try {
        this.onClose(this, err);
      } catch {
        // ignore
      }
    }
  }

  async readRateLimits(timeoutMs = 8_000) {
    await this.ensureStarted();
    const res = await this.request('account/rateLimits/read', {}, timeoutMs);
    const rl = res?.rateLimitsByLimitId?.codex || res?.rateLimits || null;
    if (rl && this.onRateLimits) {
      try {
        this.onRateLimits(rl);
      } catch {
        // ignore
      }
    }
    return rl;
  }

  async listModels({ force = false, ttlMs = 300_000 } = {}) {
    if (!force && this._cachedModels && Date.now() - this._cachedModelsAt < ttlMs) {
      return this._cachedModels;
    }
    await this.ensureStarted();
    const res = await this.request('model/list', {}, 10_000);
    const list = Array.isArray(res?.data) ? res.data : [];
    const models = [];
    const modelReasoningLevels = {};
    for (const item of list) {
      if (item?.hidden) continue;
      const slug = String(item?.id || item?.model || '').trim();
      if (!slug || slug === 'codex-auto-review') continue;
      if (!models.includes(slug)) models.push(slug);
      const rawEfforts = Array.isArray(item?.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts
            .map((e) => (typeof e === 'string' ? e : String(e?.reasoningEffort || '').trim()))
            .filter((e) => e && VALID_REASONING_EFFORTS.includes(e))
        : [];
      if (rawEfforts.length > 0) {
        modelReasoningLevels[slug] = Array.from(new Set(rawEfforts));
      }
    }
    const parsed = { models, modelReasoningLevels, fetchedAt: Date.now() };
    this._cachedModels = parsed;
    this._cachedModelsAt = Date.now();
    return parsed;
  }

  async startThread(params) {
    await this.ensureStarted();
    if (params?.cwd) {
      this._touchedCwds.add(normalizePathForCompare(params.cwd));
    }
    return this.request('thread/start', params, 25_000);
  }

  async resumeThread(params) {
    await this.ensureStarted();
    if (params?.cwd) {
      this._touchedCwds.add(normalizePathForCompare(params.cwd));
    }
    return this.request('thread/resume', params, 25_000);
  }

  async startTurn(params) {
    await this.ensureStarted();
    return this.request('turn/start', params, 25_000);
  }

  async interruptTurn(threadId, turnId) {
    if (!this.isAlive || !threadId || !turnId) return false;
    try {
      await this.request('turn/interrupt', { threadId, turnId }, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  dispose(reason = 'Codex App-Server 已关闭') {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    const child = this.child;
    const pid = this.pid;
    try {
      child?.stdin?.end();
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    } catch {
      // ignore
    }
    if (child || pid) {
      killProcessTree(pid, child);
      try {
        child?.unref?.();
      } catch {
        // ignore
      }
    }
    this._handleProcessExit(reason);
  }
}

export class CodexAppServerPool {
  constructor({ onRateLimits = null } = {}) {
    this.onRateLimits = typeof onRateLimits === 'function' ? onRateLimits : null;
    this._clients = new Map(); // poolKey -> CodexAppServerClient
  }

  _makeKey(codexBinPath, cleanCodexConfig, extraPath) {
    const cleanFlag = cleanCodexConfig !== false ? '1' : '0';
    return `${String(codexBinPath || '').trim()}::clean=${cleanFlag}::path=${String(extraPath || '').trim()}`;
  }

  getAnyReadyClient() {
    for (const client of this._clients.values()) {
      if (client.ready && client.isAlive) return client;
    }
    return null;
  }

  async acquire({ codexBinPath, cleanCodexConfig = true, extraPath = '' }) {
    const key = this._makeKey(codexBinPath, cleanCodexConfig, extraPath);
    let client = this._clients.get(key);
    if (client && !client.disposed) {
      try {
        await client.ensureStarted();
        return client;
      } catch {
        this._clients.delete(key);
      }
    }

    // Evict idle stale clients if pool grows beyond 2 (e.g. after extraPath change)
    if (this._clients.size >= 2) {
      for (const [oldKey, oldClient] of Array.from(this._clients.entries())) {
        if (oldKey !== key && oldClient.activeThreadCount === 0) {
          this._clients.delete(oldKey);
          oldClient.dispose('回收闲置的旧配置 App-Server');
        }
      }
    }

    client = new CodexAppServerClient({
      codexBinPath,
      cleanCodexConfig,
      extraPath,
      onRateLimits: this.onRateLimits,
      onClose: (closedClient) => {
        if (this._clients.get(key) === closedClient) {
          this._clients.delete(key);
        }
      },
    });
    this._clients.set(key, client);
    await client.ensureStarted();
    return client;
  }

  async readRateLimits({ codexBinPath, extraPath = '' } = {}) {
    const existing = this.getAnyReadyClient();
    if (existing) {
      return existing.readRateLimits(6_000);
    }
    if (!codexBinPath) return null;
    const client = await this.acquire({
      codexBinPath,
      cleanCodexConfig: true,
      extraPath,
    });
    return client.readRateLimits(8_000);
  }

  async listModels({ codexBinPath, extraPath = '', force = false } = {}) {
    const existing = this.getAnyReadyClient();
    if (existing) {
      return existing.listModels({ force });
    }
    if (!codexBinPath) return null;
    const client = await this.acquire({
      codexBinPath,
      cleanCodexConfig: true,
      extraPath,
    });
    return client.listModels({ force });
  }

  disposeClient(client, reason = '重置 App-Server 连接') {
    if (!client) return;
    for (const [k, c] of Array.from(this._clients.entries())) {
      if (c === client) this._clients.delete(k);
    }
    client.dispose(reason);
  }

  /**
   * On Windows, a persistent `codex app-server` process can keep directory handles open
   * for any thread `cwd` it previously touched, causing `EPERM` when discarding a shadow.
   * Synchronously recycles any idle daemon touching `dirPath` before directory removal.
   */
  releaseDirectoryLock(dirPath) {
    if (process.platform !== 'win32' || !dirPath) return false;
    const normTarget = normalizePathForCompare(dirPath);
    if (!normTarget) return false;
    const prefix = normTarget.endsWith(sep) ? normTarget : normTarget + sep;
    let released = false;
    for (const [key, client] of Array.from(this._clients.entries())) {
      if (client.activeThreadCount > 0) continue;
      const touchesDir = Array.from(client._touchedCwds || []).some(
        (cwd) => cwd === normTarget || cwd.startsWith(prefix)
      );
      if (touchesDir) {
        this._clients.delete(key);
        client.dispose('释放 Windows 影子目录句柄');
        released = true;
      }
    }
    return released;
  }

  shutdownAll() {
    for (const client of Array.from(this._clients.values())) {
      client.dispose('MCP Server 退出，关闭常驻 App-Server');
    }
    this._clients.clear();
  }
}
