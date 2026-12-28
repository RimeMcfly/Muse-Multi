const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');

class ServiceClient extends EventEmitter {
  constructor({ app, log }) {
    super();
    this.app = app;
    this.log = log;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.status = {
      running: false,
      port: 8765,
      allowControl: false,
      confirmEachAction: false,
      emergencyStopped: false,
      sidecarRunning: false,
    };
  }

  startProcess() {
    if (this.child && !this.child.killed) return;
    const { command, args, cwd } = this.launchSpec();
    this.log(`Starting desktop service: ${path.basename(command)}`);
    this.child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });
    this.status.sidecarRunning = true;
    this.emit('status', this.status);

    const lines = readline.createInterface({ input: this.child.stdout });
    lines.on('line', (line) => this.handleLine(line));
    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.log(`Desktop service: ${text}`);
    });
    this.child.on('error', (error) => {
      this.log(`Desktop service failed to start: ${error.message}`);
      this.rejectAll(error);
    });
    this.child.on('exit', (code, signal) => {
      this.log(`Desktop service exited (${signal || code}).`);
      this.child = null;
      this.status = {
        ...this.status,
        running: false,
        allowControl: false,
        sidecarRunning: false,
      };
      this.emit('status', this.status);
      this.rejectAll(new Error('Desktop service exited'));
    });
  }

  launchSpec() {
    if (this.app.isPackaged) {
      return {
        command: path.join(process.resourcesPath, 'backend', 'MuseMultiAccountDesktopService.exe'),
        args: [],
        cwd: process.resourcesPath,
      };
    }
    const appPath = this.app.getAppPath();
    const script = path.join(appPath, 'service_main.py');
    const configured = process.env.RIME_DESKTOP_PYTHON;
    if (configured) return { command: configured, args: [script], cwd: appPath };
    if (process.platform === 'win32') {
      const venvPython = path.join(appPath, '.venv', 'Scripts', 'python.exe');
      if (fs.existsSync(venvPython)) return { command: venvPython, args: [script], cwd: appPath };
      return { command: 'python', args: [script], cwd: appPath };
    }
    return { command: 'python3', args: [script], cwd: appPath };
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
    };
    this.emit('status', this.status);
    return this.status;
  }

  request(command, params = {}, timeoutMs = 15000) {
    this.startProcess();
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
    const result = await this.request(command, params);
    if (result.status) this.updateStatus(result.status);
    return result;
  }

  sendConfirmResponse(id, approved) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify({ type: 'confirm_response', id, approved })}\n`);
  }

  async shutdown() {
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
