// Read-only health & zero-leak hygiene checker (`aegis doctor [--json]`).
// Hard invariant: never prints or returns secret values, tokens, or raw shell config lines.

import fs from 'node:fs';
import path from 'node:path';
import { createKeychain } from './keychain.mjs';
import { resolvePaths } from './profile.mjs';
import { getServiceStatus } from './service.mjs';

const PLACEHOLDERS = new Set(['aegis-work-local', 'aegis-personal-local']);
const LEGACY_SECRET_VARS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
];
const SHELL_RC_FILES = ['.zshrc', '.zprofile', '.bashrc'];
const PROFILE_SECRET_RE =
  /sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{16,}|AQ\.[A-Za-z0-9._-]{16,}|aegis_rt_[A-Za-z0-9_-]{16,}|GOCSPX-[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

function scanShellRcFiles(homeDir) {
  const findings = [];
  const assignRe = new RegExp(
    `^\\s*(?:export\\s+)?(${LEGACY_SECRET_VARS.join('|')})\\s*=\\s*(.+)\\s*$`,
  );
  for (const name of SHELL_RC_FILES) {
    const filePath = path.join(homeDir, name);
    if (!fs.existsSync(filePath)) continue;
    let lines;
    try {
      lines = fs.readFileSync(filePath, 'utf8').split('\n');
    } catch {
      continue;
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;
      const m = line.match(assignRe);
      if (!m) continue;
      const varName = m[1];
      const rhs = m[2].trim().replace(/^["']|["']$/g, '').split('#')[0].trim();
      if (!rhs || PLACEHOLDERS.has(rhs) || rhs.startsWith('$')) continue;
      // Record ONLY variable name and file:line — never the assigned value or raw line.
      findings.push(`${varName} in ~/${name}:${i + 1}`);
    }
  }
  return findings;
}

function checkProfileIsolation(aegisHome) {
  const workDir = path.join(aegisHome, 'profiles', 'work');
  const personalDir = path.join(aegisHome, 'profiles', 'personal');
  const issues = [];

  if (fs.existsSync(workDir)) {
    for (const tool of ['claude', 'codex', 'gemini']) {
      const dir = path.join(workDir, tool);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        const fp = path.join(dir, f);
        if (!fs.statSync(fp).isFile()) continue;
        const content = fs.readFileSync(fp, 'utf8');
        if (PROFILE_SECRET_RE.test(content)) {
          issues.push(`potential secret pattern in profiles/work/${tool}/${f}`);
        }
      }
    }
  }

  if (fs.existsSync(personalDir)) {
    for (const tool of ['claude', 'codex', 'gemini']) {
      const dir = path.join(personalDir, tool);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        const fp = path.join(dir, f);
        if (!fs.statSync(fp).isFile()) continue;
        const content = fs.readFileSync(fp, 'utf8');
        if (content.includes('/zone/work')) {
          issues.push(`forbidden /zone/work reference in profiles/personal/${tool}/${f}`);
        }
      }
    }
  }

  if (issues.length > 0) {
    return {
      name: 'profile_isolation',
      status: 'fail',
      detail: issues.join('; '),
    };
  }
  return {
    name: 'profile_isolation',
    status: 'pass',
    detail: fs.existsSync(workDir)
      ? 'work/personal profiles clean (0 secret patterns, 0 /zone/work leaks)'
      : 'profiles not initialized yet (clean)',
  };
}

export async function runDoctor({ env = process.env } = {}) {
  const paths = resolvePaths(env);
  const keychain = createKeychain(env);
  const checks = [];

  // 1. Local daemon health on 127.0.0.1
  try {
    const res = await fetch(`http://127.0.0.1:${paths.daemonPort}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    const data = await res.json();
    if (res.ok && data?.ok && data?.bind === '127.0.0.1') {
      checks.push({
        name: 'daemon_health',
        status: 'pass',
        detail: `listening on 127.0.0.1:${paths.daemonPort} (stage: ${data.stage || 'unknown'})`,
      });
    } else {
      checks.push({
        name: 'daemon_health',
        status: 'fail',
        detail: `unexpected daemon health response on port ${paths.daemonPort}`,
      });
    }
  } catch {
    checks.push({
      name: 'daemon_health',
      status: 'fail',
      detail: `daemon unreachable on 127.0.0.1:${paths.daemonPort} (run: aegis daemon start or aegis service install)`,
    });
  }

  // 2. Work session in OS Keychain
  let session = null;
  try {
    session = keychain.getWorkSession();
    if (session?.refreshToken && session?.gatewayUrl) {
      const tokenExpired =
        typeof session.accessExpiresAt === 'number' && session.accessExpiresAt <= Date.now();
      checks.push({
        name: 'work_session',
        status: tokenExpired ? 'warn' : 'pass',
        detail: tokenExpired
          ? `logged in as ${session.email} via ${session.gatewayUrl} (access token expired; will auto-refresh)`
          : `logged in as ${session.email} via ${session.gatewayUrl}`,
      });
    } else {
      checks.push({
        name: 'work_session',
        status: 'fail',
        detail: 'not logged in (run: aegis login --gateway <url>)',
      });
    }
  } catch {
    checks.push({
      name: 'work_session',
      status: 'fail',
      detail: `failed to read keychain backend (${keychain.backendName})`,
    });
  }

  // 3. Cloud gateway reachability
  if (session?.gatewayUrl) {
    const gw = String(session.gatewayUrl).replace(/\/+$/, '');
    try {
      const res = await fetch(`${gw}/health`, { signal: AbortSignal.timeout(3000) });
      const data = await res.json();
      if (res.ok && data?.ok) {
        checks.push({
          name: 'cloud_gateway',
          status: 'pass',
          detail: `${gw} reachable (stage: ${data.stage || 'unknown'})`,
        });
      } else {
        checks.push({
          name: 'cloud_gateway',
          status: 'fail',
          detail: `${gw}/health returned HTTP ${res.status}`,
        });
      }
    } catch {
      checks.push({
        name: 'cloud_gateway',
        status: 'fail',
        detail: `${gw} unreachable`,
      });
    }
  } else {
    checks.push({
      name: 'cloud_gateway',
      status: 'warn',
      detail: 'skipped (no work gateway configured yet)',
    });
  }

  // 4. Work / Personal profile isolation
  checks.push(checkProfileIsolation(paths.aegisHome));

  // 5. Env & shell profile hygiene (names & line numbers only, never values)
  const flaggedEnvVars = LEGACY_SECRET_VARS.filter((name) => {
    const val = env[name];
    return typeof val === 'string' && val.trim().length > 0 && !PLACEHOLDERS.has(val.trim());
  });
  const rcFindings = scanShellRcFiles(paths.homeDir);
  if (flaggedEnvVars.length > 0 || rcFindings.length > 0) {
    const parts = [];
    if (flaggedEnvVars.length > 0) {
      parts.push(`process env vars set: ${flaggedEnvVars.join(', ')}`);
    }
    if (rcFindings.length > 0) {
      parts.push(`shell rc assignments: ${rcFindings.join(', ')}`);
    }
    checks.push({
      name: 'env_hygiene',
      status: 'warn',
      detail: parts.join('; '),
    });
  } else {
    checks.push({
      name: 'env_hygiene',
      status: 'pass',
      detail: 'no legacy plaintext API key vars detected in env or shell profiles',
    });
  }

  // 6. launchd auto-start service status (informational / non-blocking)
  const svc = getServiceStatus({ env });
  checks.push({
    name: 'launchd_service',
    status: svc.installed ? 'pass' : 'warn',
    detail: svc.installed
      ? `installed (${svc.label})`
      : 'not installed (run: aegis service install)',
  });

  return {
    ok: checks.every((c) => c.status !== 'fail'),
    checks,
  };
}
