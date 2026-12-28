const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');

// Owns the Python desktop-control sidecar. The connection token and the
// persisted switches are supplied by the main process and sent over stdin
// in the init command: never via argv, environment, or files.
class ServiceClient extends EventEmitter {
  constructor({ app, log, getInitParams }) {
    super();
    this.app = app;
    this.log = log;
    this.getInitParams = getInitParams;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = null;
    this.shuttingDown = false;
    this.restartCount = 0;
    this.status = {
      running: false,
      port: 8765,
      allowControl: false,
      confirmEachAction: false,
      emergencyStopped: false,
      sidecarRunning: false,
      error: null,
    };
  }

  launchSpec() {
    if (this.app.isPackaged) {
      return {
        command: path.join(
          process.resourcesPath,
          'backend',
          'MuseMultiAccountDesktopService.exe',
        ),
        args: [],
        cwd: process.resourcesPath,
      };
    }
    const appPath = this.app.getAppPath();
    const script = path.join(appPath, 'service_main.py');
    const configured = process.env.MUSE_DESKTOP_PYTHON;
    if (configured) return { command: configured, args: [script], cwd: appPath };
    if (process.platform === 'win32') {
      const venvPython = path.join(appPath, '.venv', 'Scripts', 'python.exe');
      if (fs.existsSync(venvPython)) return { command: venvPython, args: [script], cwd: appPath };
      return { command: 'python', args: [script], cwd: appPath };
    }
    return { command: 'python3', args: [script], cwd: appPath };
  }

  startProcess() {
    if (this.child && !this.child.killed) return this.ready;
    const { command, args, cwd } = this.launchSpec();
    this.log(`Starting desktop service: ${path.basename(command)}`);
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });
    this.child = child;
    this.status = { ...this.status, sidecarRunning: true, error: null };
    this.emit('status', this.status);

    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => this.handleLine(line));
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.log(`Desktop service: ${text}`);
    });
    child.on('error', (error) => {
      this.log(`Desktop service failed to start: ${error.message}`);
      this.status = { ...this.status, error: error.message, sidecarRunning: false };
      this.emit('status', this.status);
      this.rejectAll(error);
    });
    child.on('exit', (code, signal) => {
      const wasChild = this.child === child;
      if (wasChild) this.child = null;
      this.log(`Desktop service exited (${signal || code}).`);
      this.status = {
        ...this.status,
        running: false,
        sidecarRunning: false,
        error: this.shuttingDown ? null : `服务进程退出（${signal || code}）`,
      };
      this.emit('status', this.status);
      this.rejectAll(new Error('Desktop service exited'));
      if (wasChild && !this.shuttingDown && this.restartCount < 3) {
        this.restartCount += 1;
        const delayMs = 1000 * this.restartCount;
        setTimeout(() => {
          if (!this.shuttingDown) this.startProcess();
        }, delayMs).unref?.();
      }
    });

    // Handshake: init (token + switches) then start the MCP listener.
    this.ready = (async () => {
      const init = await this.request('init', this.getInitParams());
      if (init.status) this.updateStatus(init.status);
      const started = await this.request('start', {});
      if (started.status) this.updateStatus(started.status);
      this.restartCount = 0;
      return this.status;
    })();
    this.ready.catch((error) => {
      this.status = { ...this.status, error: error.message };
      this.emit('status', this.status);
    });
    return this.ready;
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log(`Desktop service: ${line}`);
      return;
    }
    if (message.type === 'response') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result || {});
      else pending.reject(new Error(message.error || 'Desktop service request failed'));
      return;
    }
    if (message.type === 'event') {
      if (message.event === 'log') this.log(message.message || '');
      if (message.event === 'status' && message.status) this.updateStatus(message.status);
      if (message.event === 'emergency_stop' && message.status) {
        this.updateStatus(message.status);
      }
      this.emit(message.event, message);
    }
  }

  updateStatus(status) {
    this.status = {
      running: Boolean(status.running),
      port: Number(status.port || 8765),
      allowControl: Boolean(status.allow_control),
      confirmEachAction: Boolean(status.confirm_each_action),
      emergencyStopped: Boolean(status.emergency_stopped),
      sidecarRunning: Boolean(this.child),
      error: this.status.error || null,
    };
    if (this.status.running) this.status.error = null;
    this.emit('status', this.status);
    return this.status;
  }

  request(command, params = {}, timeoutMs = 15000) {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error('Desktop service is not available'));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ type: 'command', id, command, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Desktop service command timed out: ${command}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${payload}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async command(command, params = {}) {
    if (!this.child) this.startProcess();
    if (command !== 'init' && command !== 'start' && this.ready) {
      await this.ready.catch(() => {});
    }
    const result = await this.request(command, params);
    if (result.status) this.updateStatus(result.status);
    return result;
  }

  sendConfirmResponse(id, approved) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(
      `${JSON.stringify({ type: 'confirm_response', id, approved })}\n`,
    );
  }

  async shutdown() {
    this.shuttingDown = true;
    if (!this.child) return;
    try {
      await this.request('shutdown', {}, 3000);
    } catch {
      this.child?.kill();
    }
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

module.exports = { ServiceClient };
