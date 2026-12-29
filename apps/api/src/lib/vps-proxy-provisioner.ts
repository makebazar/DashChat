import crypto from 'node:crypto';
import { Client } from 'ssh2';

export interface ProvisionVpsProxyInput {
  host: string;
  sshPort?: number;
  username: string;
  password: string;
  allowedIp?: string;
  includeHttp?: boolean;
}

export interface ProvisionVpsProxyResult {
  socks5Url: string;
  httpUrl: string | null;
  socks5Port: number;
  httpPort: number | null;
  proxyUser: string;
  proxyPass: string;
  osInfo: string;
  bbrEnabled: boolean;
}

const GOST_VERSION = '3.3.3';

function isValidHost(host: string): boolean {
  const h = host.trim();
  if (!h || h.length > 253) return false;
  return (
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(h) ||
    /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(h)
  );
}

function isValidIpOrCidr(val: string): boolean {
  const v = val.trim();
  if (!v) return true;
  return /^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?$/.test(v);
}

function randomHighPort(exclude?: number): number {
  for (let i = 0; i < 20; i++) {
    const port = 25000 + crypto.randomInt(0, 34000);
    if (port !== exclude) return port;
  }
  return exclude === 38421 ? 38422 : 38421;
}

function randomAlnum(length: number): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function buildProvisionScript(opts: {
  socks5Port: number;
  httpPort: number | null;
  proxyUser: string;
  proxyPass: string;
  allowedIp: string;
}): string {
  const { socks5Port, httpPort, proxyUser, proxyPass, allowedIp } = opts;

  const httpServiceBlock = httpPort
    ? `  - name: dc-http
    addr: ":${httpPort}"
    handler:
      type: http
      auth:
        username: "${proxyUser}"
        password: "${proxyPass}"
    listener:
      type: tcp
    resolver: dc-dns`
    : '';

  const portsList = httpPort ? `${socks5Port} ${httpPort}` : `${socks5Port}`;

  return `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

OS_INFO=$(. /etc/os-release 2>/dev/null && echo "\${PRETTY_NAME:-Linux}" || uname -srm)
echo "DC_OS_INFO=\${OS_INFO}"

ARCH_RAW=$(uname -m)
case "$ARCH_RAW" in
  x86_64|amd64) GOST_ARCH="amd64" ;;
  aarch64|arm64) GOST_ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq curl tar ca-certificates >/dev/null
fi

# 1. Install gost v${GOST_VERSION} static binary (zero AppArmor/libc issues on Ubuntu 25)
GOST_BIN="/usr/local/bin/gost"
NEED_INSTALL=1
if [ -x "$GOST_BIN" ]; then
  if "$GOST_BIN" -V 2>&1 | grep -q "${GOST_VERSION}"; then
    NEED_INSTALL=0
  fi
fi

if [ "$NEED_INSTALL" -eq 1 ]; then
  TMP_DIR=$(mktemp -d)
  trap 'rm -rf "$TMP_DIR"' EXIT
  URL="https://github.com/go-gost/gost/releases/download/v${GOST_VERSION}/gost_${GOST_VERSION}_linux_\${GOST_ARCH}.tar.gz"
  curl -fsSL --retry 3 --connect-timeout 15 "$URL" -o "$TMP_DIR/gost.tar.gz"
  tar -xzf "$TMP_DIR/gost.tar.gz" -C "$TMP_DIR"
  install -m 0755 "$TMP_DIR/gost" "$GOST_BIN"
  rm -rf "$TMP_DIR"
  trap - EXIT
fi

# 2. Kernel tuning: enable TCP BBR + FQ for resilient RF <-> VPS links under DPI throttling
cat >/etc/sysctl.d/99-dashchat-proxy.conf <<'SYSCTL_EOF'
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_keepalive_time = 60
net.ipv4.tcp_keepalive_intvl = 15
net.ipv4.tcp_keepalive_probes = 5
SYSCTL_EOF
sysctl --system >/dev/null 2>&1 || true

BBR_NOW=$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo "unknown")
echo "DC_BBR=\${BBR_NOW}"

# 3. Prefer IPv4 over broken IPv6 routes for WhatsApp/Telegram stability
if [ -f /etc/gai.conf ]; then
  if ! grep -q '^precedence ::ffff:0:0/96  100' /etc/gai.conf; then
    echo 'precedence ::ffff:0:0/96  100' >> /etc/gai.conf
  fi
fi

# 4. Write gost v3 config with strong auth, high random ports & clean remote DNS (1.1.1.1 / 8.8.8.8)
mkdir -p /etc/dashchat-proxy
cat >/etc/dashchat-proxy/config.yaml <<'YAML_EOF'
resolvers:
  - name: dc-dns
    nameservers:
      - addr: 1.1.1.1:53
        prefer: ipv4
      - addr: 8.8.8.8:53
        prefer: ipv4

services:
  - name: dc-socks5
    addr: ":${socks5Port}"
    handler:
      type: socks5
      auth:
        username: "${proxyUser}"
        password: "${proxyPass}"
      metadata:
        udp: true
    listener:
      type: tcp
    resolver: dc-dns
${httpServiceBlock}
YAML_EOF
chmod 600 /etc/dashchat-proxy/config.yaml

# 5. Systemd service
cat >/etc/systemd/system/dashchat-proxy.service <<'UNIT_EOF'
[Unit]
Description=DashChat Resilient Proxy (gost v3)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/gost -C /etc/dashchat-proxy/config.yaml
Restart=always
RestartSec=3
LimitNOFILE=65535
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT_EOF

systemctl daemon-reload
systemctl enable dashchat-proxy >/dev/null 2>&1
systemctl restart dashchat-proxy

# 6. Firewall rules (never touch SSH!)
ALLOWED_IP="${allowedIp}"
for P in ${portsList}; do
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi "Status: active"; then
    if [ -n "$ALLOWED_IP" ]; then
      ufw allow from "$ALLOWED_IP" to any port "$P" proto tcp >/dev/null 2>&1 || true
      ufw allow from "$ALLOWED_IP" to any port "$P" proto udp >/dev/null 2>&1 || true
    else
      ufw allow "$P"/tcp >/dev/null 2>&1 || true
      ufw allow "$P"/udp >/dev/null 2>&1 || true
    fi
  elif [ -n "$ALLOWED_IP" ] && command -v iptables >/dev/null 2>&1; then
    iptables -C INPUT -p tcp --dport "$P" -s "$ALLOWED_IP" -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport "$P" -s "$ALLOWED_IP" -j ACCEPT
    iptables -C INPUT -p tcp --dport "$P" -j DROP 2>/dev/null || iptables -A INPUT -p tcp --dport "$P" -j DROP
  fi
done

sleep 1.5
if ! systemctl is-active --quiet dashchat-proxy; then
  echo "Service failed to start:" >&2
  journalctl -u dashchat-proxy -n 25 --no-pager >&2 || true
  exit 1
fi

if ! ss -tln 2>/dev/null | grep -q ":${socks5Port} "; then
  echo "Proxy port ${socks5Port} is not listening:" >&2
  journalctl -u dashchat-proxy -n 25 --no-pager >&2 || true
  exit 1
fi

echo "DC_PROVISION_OK=1"
`;
}

function runSshScript(opts: {
  host: string;
  port: number;
  username: string;
  password: string;
  script: string;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const timeoutMs = opts.timeoutMs ?? 90_000;
    let settled = false;
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      conn.end();
      reject(new Error('Превышено время ожидания настройки VPS по SSH (90 сек)'));
    }, timeoutMs);

    const finish = (err?: Error, res?: { stdout: string; stderr: string; exitCode: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.end();
      if (err) reject(err);
      else resolve(res!);
    };

    conn.on('ready', () => {
      const b64 = Buffer.from(opts.script, 'utf8').toString('base64');
      const cmd =
        opts.username === 'root'
          ? `echo '${b64}' | base64 -d | bash`
          : `echo '${b64}' | base64 -d | sudo -S -p '' bash`;

      conn.exec(cmd, (err, stream) => {
        if (err) return finish(err);

        if (opts.username !== 'root') {
          stream.write(`${opts.password}\n`);
        }

        stream.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        stream.on('close', (code: number | null) => {
          finish(undefined, { stdout, stderr, exitCode: code ?? 0 });
        });
      });
    });

    conn.on('error', (err: Error & { level?: string }) => {
      if (err.level === 'client-authentication') {
        finish(new Error('Неверный логин или пароль SSH'));
      } else if (/ECONNREFUSED/i.test(err.message)) {
        finish(new Error(`SSH порт ${opts.port} на ${opts.host} недоступен (ECONNREFUSED)`));
      } else if (/ETIMEDOUT|Timed out/i.test(err.message)) {
        finish(new Error(`Сервер ${opts.host}:${opts.port} не отвечает по SSH (таймаут)`));
      } else {
        finish(new Error(`Ошибка SSH: ${err.message}`));
      }
    });

    conn.connect({
      host: opts.host,
      port: opts.port,
      username: opts.username,
      password: opts.password,
      readyTimeout: 20_000,
      tryKeyboard: true,
    });

    conn.on('keyboard-interactive', (_name, _instr, _lang, prompts, cb) => {
      cb(prompts.map(() => opts.password));
    });
  });
}

export async function provisionVpsProxy(
  input: ProvisionVpsProxyInput
): Promise<ProvisionVpsProxyResult> {
  const host = String(input.host || '').trim();
  const sshPort = Number(input.sshPort || 22);
  const username = String(input.username || 'root').trim();
  const password = String(input.password || '');
  const allowedIp = String(input.allowedIp || '').trim();
  const includeHttp = Boolean(input.includeHttp);

  if (!isValidHost(host)) {
    const err = new Error('Укажите корректный IP-адрес или домен VPS') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    const err = new Error('Некорректный SSH-порт') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  if (!username || !password) {
    const err = new Error('Укажите логин и пароль от VPS') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  if (!isValidIpOrCidr(allowedIp)) {
    const err = new Error('Некорректный формат разрешённого IP (пример: 194.87.161.199)') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  const socks5Port = randomHighPort();
  const httpPort = includeHttp ? randomHighPort(socks5Port) : null;
  const proxyUser = `dc_${crypto.randomBytes(4).toString('hex')}`;
  const proxyPass = randomAlnum(22);

  const script = buildProvisionScript({
    socks5Port,
    httpPort,
    proxyUser,
    proxyPass,
    allowedIp,
  });

  const { stdout, stderr, exitCode } = await runSshScript({
    host,
    port: sshPort,
    username,
    password,
    script,
  });

  if (exitCode !== 0 || !stdout.includes('DC_PROVISION_OK=1')) {
    const tail = (stderr || stdout).trim().slice(-600);
    const err = new Error(
      `Не удалось развернуть прокси на VPS (код ${exitCode}): ${tail || 'неизвестная ошибка'}`
    ) as Error & { status?: number };
    err.status = 502;
    throw err;
  }

  const osMatch = stdout.match(/^DC_OS_INFO=(.+)$/m);
  const bbrMatch = stdout.match(/^DC_BBR=(.+)$/m);

  const socks5Url = `socks5://${proxyUser}:${proxyPass}@${host}:${socks5Port}`;
  const httpUrl = httpPort ? `http://${proxyUser}:${proxyPass}@${host}:${httpPort}` : null;

  return {
    socks5Url,
    httpUrl,
    socks5Port,
    httpPort,
    proxyUser,
    proxyPass,
    osInfo: osMatch?.[1]?.trim() || 'Ubuntu',
    bbrEnabled: bbrMatch?.[1]?.trim() === 'bbr',
  };
}
