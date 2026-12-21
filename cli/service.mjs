// macOS launchd user-agent manager for keeping `aegis daemon` running on 127.0.0.1:4318.
// Stores ONLY non-secret path environment variables in the plist.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePaths } from './profile.mjs';
import { escapeXml, getGuiDomain } from './utils.mjs';

export const SERVICE_LABEL = 'com.aegis.daemon';
export const SERVICE_PLIST_NAME = `${SERVICE_LABEL}.plist`;

export function getLaunchAgentsDir(env = process.env) {
  const { homeDir } = resolvePaths(env);
  return env.AEGIS_LAUNCH_AGENTS_DIR || path.join(homeDir, 'Library', 'LaunchAgents');
}

export function getPlistPath(env = process.env) {
  return path.join(getLaunchAgentsDir(env), SERVICE_PLIST_NAME);
}

export function generateLaunchdPlist({
  nodePath,
  cliPath,
  homeDir,
  aegisHome,
  personalDir,
  daemonPort,
  pathEnv = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
}) {
  const logPath = path.join(aegisHome, 'daemon.log');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(SERVICE_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(cliPath)}</string>`,
    '    <string>daemon</string>',
    '    <string>start</string>',
    '    <string>--port</string>',
    `    <string>${escapeXml(String(daemonPort))}</string>`,
    '    <string>--foreground</string>',
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${escapeXml(homeDir)}</string>`,
    '    <key>AEGIS_HOME</key>',
    `    <string>${escapeXml(aegisHome)}</string>`,
    '    <key>AEGIS_PERSONAL_DIR</key>',
    `    <string>${escapeXml(personalDir)}</string>`,
    '    <key>AEGIS_DAEMON_PORT</key>',
    `    <string>${escapeXml(String(daemonPort))}</string>`,
    '    <key>PATH</key>',
    `    <string>${escapeXml(pathEnv)}</string>`,
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(aegisHome)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export async function installService({ cliPath, portOverride, env = process.env }) {
  const paths = resolvePaths(env);
  const daemonPort = portOverride || paths.daemonPort;
  const launchAgentsDir = getLaunchAgentsDir(env);
  const plistPath = path.join(launchAgentsDir, SERVICE_PLIST_NAME);
  const dryRun = env.AEGIS_LAUNCHCTL_DRY_RUN === '1';

  fs.mkdirSync(paths.aegisHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(launchAgentsDir, { recursive: true, mode: 0o700 });

  const plistContent = generateLaunchdPlist({
    nodePath: process.execPath,
    cliPath,
    homeDir: paths.homeDir,
    aegisHome: paths.aegisHome,
    personalDir: paths.personalDir,
    daemonPort,
    pathEnv: env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  });
  const tmpPath = `${plistPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, plistContent, { mode: 0o600 });
  fs.renameSync(tmpPath, plistPath);

  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/plutil', ['-lint', plistPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  if (!dryRun) {
    if (process.platform !== 'darwin') {
      throw new Error('launchd service installation is only supported on macOS');
    }
    const domain = getGuiDomain();
    try {
      execFileSync('/bin/launchctl', ['bootout', domain, plistPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Best-effort unload when not previously loaded.
    }
    execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${daemonPort}/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) break;
      } catch {
        // Keep waiting briefly.
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  return { installed: true, label: SERVICE_LABEL, plistPath, daemonPort, dryRun };
}

export function uninstallService({ env = process.env } = {}) {
  const plistPath = getPlistPath(env);
  const dryRun = env.AEGIS_LAUNCHCTL_DRY_RUN === '1';

  if (!dryRun && process.platform === 'darwin' && fs.existsSync(plistPath)) {
    try {
      execFileSync('/bin/launchctl', ['bootout', getGuiDomain(), plistPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Best-effort unload.
    }
  }

  if (fs.existsSync(plistPath)) {
    fs.unlinkSync(plistPath);
  }
  return { installed: false, label: SERVICE_LABEL, plistPath, dryRun };
}

export function getServiceStatus({ env = process.env } = {}) {
  const plistPath = getPlistPath(env);
  const installed = fs.existsSync(plistPath);
  return { installed, label: SERVICE_LABEL, plistPath };
}
