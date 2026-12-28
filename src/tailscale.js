const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DOWNLOAD_URL = 'https://tailscale.com/download/windows';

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

function findTailscaleExe() {
  const candidates = [];
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(programFiles, 'Tailscale', 'tailscale.exe'),
      path.join(programFilesX86, 'Tailscale', 'tailscale.exe'),
    );
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Tailscale', 'tailscale.exe'));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'tailscale'; // fall back to PATH lookup
}

function findApprovalUrl(text) {
  const match = text.match(/https:\/\/[^\s"'<>]+/i);
  return match ? match[0].replace(/[),.]+$/, '') : null;
}

function serveProxiesPort(serveJsonText, port) {
  // `tailscale serve status --json` shape:
  // { "TCP": {"443": {"HTTPS": true}},
  //   "Web": {"host.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:8765"}}}} }
  try {
    const parsed = JSON.parse(serveJsonText);
    const web = parsed?.Web || {};
    for (const site of Object.values(web)) {
      const handlers = site?.Handlers || {};
      for (const handler of Object.values(handlers)) {
        const proxy = String(handler?.Proxy || '');
        if (proxy.includes(`:${port}`)) return true;
      }
    }
    return false;
  } catch {
    return serveJsonText.includes(String(port));
  }
}

async function getTailscaleStatus(port = 8765) {
  const exe = findTailscaleExe();
  const status = await run(exe, ['status', '--json'], 10000);
  if (!status.ok) {
    const notFound = status.error?.code === 'ENOENT';
    return {
      installed: false,
      connected: false,
      serveEnabled: false,
      url: null,
      mcpUrl: null,
      downloadUrl: DOWNLOAD_URL,
      message: notFound
        ? '还没装 Tailscale。装好并登录后，Rime 才能从外面安全连到这台电脑。'
        : 'Tailscale 没有在运行。打开它并登录后，再点下面的按钮。',
    };
  }
  let parsed = {};
  try { parsed = JSON.parse(status.stdout); } catch { /* keep defaults */ }
  const dnsName = String(parsed?.Self?.DNSName || '').replace(/\.$/, '');
  const connected = parsed?.BackendState === 'Running';
  let serveEnabled = false;
  if (connected) {
    const serve = await run(exe, ['serve', 'status', '--json'], 10000);
    serveEnabled = serve.ok && serveProxiesPort(serve.stdout, port);
  }
  const url = dnsName ? `https://${dnsName}` : null;
  return {
    installed: true,
    connected,
    serveEnabled,
    url,
    mcpUrl: url ? `${url}/mcp` : null,
    downloadUrl: DOWNLOAD_URL,
    message: !connected
      ? 'Tailscale 已安装但还没登录。点托盘里的 Tailscale 图标登录，然后回来点开启。'
      : serveEnabled
        ? '通道已开启，Rime 可以通过下面的地址连到这台电脑。'
        : 'Tailscale 已登录。点“开启通道”，把桌面控制服务接到这条安全通道上。',
  };
}

async function enableTailscaleServe(port = 8765) {
  const exe = findTailscaleExe();
  const result = await run(exe, ['serve', '--bg', String(port)], 30000);
  const text = `${result.stdout}\n${result.stderr}`.trim();
  if (result.ok) {
    return { ok: true, message: '通道已开启。', approvalUrl: null, needsAdmin: false };
  }
  const approvalUrl = findApprovalUrl(text);
  return {
    ok: false,
    message: approvalUrl
      ? '需要在浏览器里确认开启 Serve，确认完再回来点一次。'
      : (text || result.error?.message || '开启通道失败。先确认 Tailscale 已登录。'),
    approvalUrl,
    needsAdmin: /access is denied|administrator|permission|privilege/i.test(text),
  };
}

function enableTailscaleServeAsAdmin(port = 8765) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const exe = findTailscaleExe().replace(/'/g, "''");
  const script = [
    `$p = Start-Process -FilePath '${exe}' -ArgumentList @('serve','--bg','${port}') -Verb RunAs -Wait -PassThru`,
    'exit $p.ExitCode',
  ].join('; ');
  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: false, stdio: 'ignore' },
    );
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

module.exports = {
  DOWNLOAD_URL,
  findTailscaleExe,
  getTailscaleStatus,
  enableTailscaleServe,
  enableTailscaleServeAsAdmin,
};
