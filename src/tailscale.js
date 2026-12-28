const { execFile, spawn } = require('node:child_process');

function run(command, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error?.code ?? 0,
        stdout: stdout?.toString() || '',
        stderr: stderr?.toString() || '',
        error,
      });
    });
  });
}

function findApprovalUrl(text) {
  const match = text.match(/https:\/\/[^\s"'<>]+/i);
  return match ? match[0].replace(/[),.]+$/, '') : null;
}

async function getTailscaleStatus(port = 8765) {
  const status = await run('tailscale', ['status', '--json'], 10000);
  if (!status.ok) {
    return {
      installed: false,
      connected: false,
      serveEnabled: false,
      url: null,
      message: 'Tailscale was not found or is not running.',
    };
  }
  let parsed = {};
  try { parsed = JSON.parse(status.stdout); } catch { /* keep defaults */ }
  const dnsName = String(parsed?.Self?.DNSName || '').replace(/\.$/, '');
  const connected = parsed?.BackendState === 'Running';
  const serve = await run('tailscale', ['serve', 'status', '--json'], 10000);
  const serveText = `${serve.stdout}\n${serve.stderr}`;
  const serveEnabled = serve.ok && (
    serveText.includes(String(port)) || (dnsName && serveText.includes(dnsName))
  );
  return {
    installed: true,
    connected,
    serveEnabled,
    url: dnsName ? `https://${dnsName}` : null,
    message: connected
      ? (serveEnabled ? 'Tailscale Serve is enabled.' : 'Tailscale is connected; Serve is not enabled for this app yet.')
      : 'Tailscale is installed but not connected.',
  };
}

async function enableTailscaleServe(port = 8765) {
  const result = await run('tailscale', ['serve', '--bg', String(port)], 30000);
  const text = `${result.stdout}\n${result.stderr}`.trim();
  if (result.ok) return { ok: true, message: text || 'Tailscale Serve enabled.', approvalUrl: null };
  return {
    ok: false,
    message: text || result.error?.message || 'Tailscale Serve failed.',
    approvalUrl: findApprovalUrl(text),
    needsAdmin: /access is denied|administrator|permission|privilege/i.test(text),
  };
}

function enableTailscaleServeAsAdmin(port = 8765) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const script = [
    `$p = Start-Process -FilePath 'tailscale' -ArgumentList @('serve','--bg','${port}') -Verb RunAs -Wait -PassThru`,
    'exit $p.ExitCode',
  ].join('; ');
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: false,
      stdio: 'ignore',
    });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

module.exports = { getTailscaleStatus, enableTailscaleServe, enableTailscaleServeAsAdmin };
