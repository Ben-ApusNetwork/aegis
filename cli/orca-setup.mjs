// Automated isolated Orca Work (Aegis) desktop setup.
// Creates ~/Applications/Orca Work (Aegis).app with an isolated ORCA_USER_DATA_PATH,
// isolated CLI config directories under ~/.aegis/orca-work/, placeholder-only Aegis
// work-zone env vars, and live-probed model catalogs. Personal Orca and ~/.claude,
// ~/.codex, ~/.gemini are NEVER modified.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCliLogin } from './auth.mjs';
import {
  BRIDGE_SERVICE_LABEL,
  buildCodexModelCatalog,
  DEFAULT_BRIDGE_PORT,
  getBridgePlistPath,
  installBridgeService,
  mergeCodexConfigToml,
  probeVerifiedGeminiModels,
  uninstallBridgeService,
} from './codex-setup.mjs';
import { createKeychain } from './keychain.mjs';
import { writePiAegisConfig } from './pi-setup.mjs';
import { resolvePaths } from './profile.mjs';
import { getLaunchAgentsDir, installService } from './service.mjs';
import {
  escapeXml,
  isHttpOk,
  SCRUBBED_SECRET_ENV_KEYS,
  shellQuote,
  writeJsonAtomic,
} from './utils.mjs';

export const ORCA_APP_PATH = '/Applications/Orca.app';
export const ORCA_LAUNCHER_APP_NAME = 'Orca Work (Aegis).app';
export const ORCA_LAUNCHER_BUNDLE_ID = 'com.aegis.orca-work-launcher';

export function resolveOrcaWorkPaths(env = process.env) {
  const base = resolvePaths(env);
  const workRoot = path.join(base.aegisHome, 'orca-work');
  const userDataDir = path.join(workRoot, 'user-data');
  const piDir = path.join(workRoot, 'pi');
  const codexDir = path.join(workRoot, 'codex');
  const geminiDir = path.join(workRoot, 'gemini');
  const claudeDir = path.join(workRoot, 'claude');
  const codexCatalogPath = path.join(codexDir, 'aegis-models.json');
  const codexConfigPath = path.join(codexDir, 'config.toml');
  const launcherAppPath = path.join(base.homeDir, 'Applications', ORCA_LAUNCHER_APP_NAME);
  return {
    ...base,
    workRoot,
    userDataDir,
    piDir,
    codexDir,
    geminiDir,
    claudeDir,
    codexCatalogPath,
    codexConfigPath,
    launcherAppPath,
  };
}

export function buildOrcaLauncherScript({
  orcaAppPath = ORCA_APP_PATH,
  userDataDir,
  piDir,
  codexDir,
  geminiDir,
  claudeDir,
  daemonPort,
  bridgePort = null,
  nodePath = process.execPath,
  cliPath,
  daemonPlistPath,
  bridgePlistPath = null,
}) {
  const origin = `http://127.0.0.1:${daemonPort}`;
  const lines = [
    '#!/bin/bash',
    'set -euo pipefail',
    'UID_NUM="$(id -u)"',
    '',
    '# Scrub legacy plaintext API key env vars before launching Orca Work.',
    ...SCRUBBED_SECRET_ENV_KEYS.map((k) => `unset ${k} || true`),
    '',
    '# Ensure local Aegis daemon is running.',
    `if ! /usr/bin/curl -sf --max-time 1 ${shellQuote(`${origin}/health`)} >/dev/null 2>&1; then`,
    `  if [ -f ${shellQuote(daemonPlistPath)} ]; then`,
    `    /bin/launchctl bootstrap "gui/\${UID_NUM}" ${shellQuote(daemonPlistPath)} >/dev/null 2>&1 || true`,
    `    /bin/launchctl kickstart "gui/\${UID_NUM}/com.aegis.daemon" >/dev/null 2>&1 || true`,
    '  fi',
    `  ${shellQuote(nodePath)} ${shellQuote(cliPath)} daemon start --port ${shellQuote(String(daemonPort))} >/dev/null 2>&1 || true`,
    'fi',
  ];

  if (bridgePort && bridgePlistPath) {
    lines.push(
      '',
      '# Ensure local Codex Responses-to-Gemini bridge is running.',
      `if ! /usr/bin/curl -sf --max-time 1 ${shellQuote(`http://127.0.0.1:${bridgePort}/health`)} >/dev/null 2>&1; then`,
      `  if [ -f ${shellQuote(bridgePlistPath)} ]; then`,
      `    /bin/launchctl bootstrap "gui/\${UID_NUM}" ${shellQuote(bridgePlistPath)} >/dev/null 2>&1 || true`,
      `    /bin/launchctl kickstart "gui/\${UID_NUM}/${BRIDGE_SERVICE_LABEL}" >/dev/null 2>&1 || true`,
      '  fi',
      '  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do',
      `    /usr/bin/curl -sf --max-time 1 ${shellQuote(`http://127.0.0.1:${bridgePort}/health`)} >/dev/null 2>&1 && break`,
      '    sleep 0.15',
      '  done',
      'fi',
    );
  }

  lines.push(
    '',
    '# Launch an isolated Orca desktop instance with Aegis work-zone defaults.',
    '/usr/bin/open -n ' +
      `${shellQuote(orcaAppPath)} ` +
      `--env ${shellQuote(`ORCA_USER_DATA_PATH=${userDataDir}`)} ` +
      `--env ${shellQuote('AEGIS_ZONE=work')} ` +
      `--env ${shellQuote(`AEGIS_DAEMON_PORT=${daemonPort}`)} ` +
      `--env ${shellQuote(`GOOGLE_GEMINI_BASE_URL=${origin}/zone/work/gemini`)} ` +
      `--env ${shellQuote('GEMINI_API_KEY=aegis-work-local')} ` +
      `--env ${shellQuote(`ANTHROPIC_BASE_URL=${origin}/zone/work/anthropic`)} ` +
      `--env ${shellQuote('ANTHROPIC_AUTH_TOKEN=aegis-work-local')} ` +
      `--env ${shellQuote(`OPENAI_BASE_URL=${origin}/zone/work/openai/v1`)} ` +
      `--env ${shellQuote('OPENAI_API_KEY=aegis-work-local')} ` +
      `--env ${shellQuote(`PI_CODING_AGENT_DIR=${piDir}`)} ` +
      `--env ${shellQuote(`CODEX_HOME=${codexDir}`)} ` +
      `--env ${shellQuote(`GEMINI_CLI_HOME=${geminiDir}`)} ` +
      `--env ${shellQuote(`CLAUDE_CONFIG_DIR=${claudeDir}`)} ` +
      `--args ${shellQuote(`--user-data-dir=${userDataDir}`)}`,
    '',
  );

  return lines.join('\n');
}

export function createOrcaLauncherApp({
  launcherAppPath,
  orcaAppPath = ORCA_APP_PATH,
  userDataDir,
  piDir,
  codexDir,
  geminiDir,
  claudeDir,
  daemonPort,
  bridgePort = null,
  nodePath = process.execPath,
  cliPath,
  daemonPlistPath,
  bridgePlistPath = null,
}) {
  const contentsDir = path.join(launcherAppPath, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  fs.mkdirSync(macOsDir, { recursive: true, mode: 0o755 });

  const infoPlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleName</key>',
    '  <string>Orca Work (Aegis)</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>Orca Work (Aegis)</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXml(ORCA_LAUNCHER_BUNDLE_ID)}</string>`,
    '  <key>CFBundleVersion</key>',
    '  <string>1.0.0</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>1.0.0</string>',
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleExecutable</key>',
    '  <string>launch</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, { mode: 0o644 });

  const script = buildOrcaLauncherScript({
    orcaAppPath,
    userDataDir,
    piDir,
    codexDir,
    geminiDir,
    claudeDir,
    daemonPort,
    bridgePort,
    nodePath,
    cliPath,
    daemonPlistPath,
    bridgePlistPath,
  });
  fs.writeFileSync(path.join(macOsDir, 'launch'), script, { mode: 0o755 });
  return launcherAppPath;
}

function stopIsolatedOrcaProcesses(userDataDir) {
  if (process.platform === 'win32') return [];
  const stopped = [];
  try {
    const out = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      if (!line.includes(userDataDir)) continue;
      const m = line.trim().match(/^(\d+)\s+/);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      if (pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 'SIGTERM');
          stopped.push(pid);
        } catch {
          // Ignore already-exited PIDs.
        }
      }
    }
  } catch {
    // Best-effort process stop.
  }
  return stopped;
}

export async function runSetupOrca({
  gatewayUrl,
  portOverride,
  bridgePortOverride,
  preferredModel,
  withCodexBridge = true,
  noLaunch = false,
  skipInstall = false,
  uninstall = false,
  purge = false,
  cliPath,
  env = process.env,
}) {
  const paths = resolveOrcaWorkPaths(env);
  const daemonPort = portOverride || paths.daemonPort;
  const bridgePort =
    bridgePortOverride ||
    Number.parseInt(String(env.AEGIS_CODEX_BRIDGE_PORT || DEFAULT_BRIDGE_PORT), 10) ||
    DEFAULT_BRIDGE_PORT;

  if (uninstall) {
    const stoppedPids = stopIsolatedOrcaProcesses(paths.userDataDir);
    if (fs.existsSync(paths.launcherAppPath)) {
      fs.rmSync(paths.launcherAppPath, { recursive: true, force: true });
    }
    if (withCodexBridge) {
      uninstallBridgeService({ env });
    }
    if (purge && fs.existsSync(paths.workRoot)) {
      try {
        execFileSync('/bin/chmod', ['-R', 'u+w', paths.workRoot], { stdio: 'ignore' });
      } catch {
        // Best-effort.
      }
      fs.rmSync(paths.workRoot, { recursive: true, force: true });
    }
    process.stdout.write(
      [
        `Uninstalled ${paths.launcherAppPath}` +
          (stoppedPids.length ? ` (stopped ${stoppedPids.length} isolated process(es))` : ''),
        withCodexBridge ? `Uninstalled ${BRIDGE_SERVICE_LABEL}` : 'Left bridge service untouched.',
        purge
          ? `Removed ${paths.workRoot}`
          : `Note: preserved isolated data under ${paths.workRoot} (pass --purge to wipe).`,
        'Personal Orca, ~/.claude, ~/.codex, and ~/.gemini were not touched.',
        '',
      ].join('\n'),
    );
    return { uninstalled: true, stoppedPids };
  }

  if (!fs.existsSync(ORCA_APP_PATH) && !skipInstall) {
    throw new Error(`Orca (${ORCA_APP_PATH}) not found. Install Orca desktop app first.`);
  }

  // 1. Ensure Aegis work session exists in OS Keychain.
  const keychain = createKeychain(env);
  let session = keychain.getWorkSession();
  if (!skipInstall && (!session?.refreshToken || !session?.gatewayUrl)) {
    if (!gatewayUrl) {
      throw new Error('Not logged in to Aegis yet. Pass --gateway https://<your-aegis-host>');
    }
    await runCliLogin({ gatewayUrl, keychain });
    session = keychain.getWorkSession();
  }

  const effectiveGateway = String(session?.gatewayUrl || gatewayUrl || '').replace(/\/+$/, '');

  // 2. Ensure local Aegis daemon is installed and healthy.
  if (!skipInstall) {
    const daemonHealth = await isHttpOk(`http://127.0.0.1:${daemonPort}/health`, 1200);
    if (!daemonHealth?.ok) {
      if (process.platform === 'darwin' && cliPath) {
        await installService({ cliPath, portOverride: daemonPort, env });
      } else {
        throw new Error(
          `Daemon not running on 127.0.0.1:${daemonPort}; run: aegis daemon start --port ${daemonPort}`,
        );
      }
    }
  }

  // 3. Check cloud protocols and live-probe Gemini models.
  let cloudProtocols = { gemini: true, openai: false, anthropic: false };
  if (effectiveGateway) {
    const gwHealth = await isHttpOk(`${effectiveGateway}/health`, 3000);
    if (gwHealth?.protocols && typeof gwHealth.protocols === 'object') {
      cloudProtocols = gwHealth.protocols;
    }
  }

  for (const dir of [
    paths.userDataDir,
    paths.piDir,
    paths.codexDir,
    paths.geminiDir,
    paths.claudeDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const probe = skipInstall
    ? {
        verified: [
          { slug: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', contextWindow: 1048576 },
        ],
        probed: [],
      }
    : cloudProtocols.gemini
      ? await probeVerifiedGeminiModels({ daemonPort, preferredModel })
      : { verified: [], probed: [] };

  const verifiedModels = probe.verified;
  if (cloudProtocols.gemini && verifiedModels.length === 0) {
    const summary = probe.probed.map((p) => `${p.id}=${p.status}`).join(', ');
    throw new Error(`No Gemini models returned HTTP 200 via Aegis (${summary})`);
  }

  const selectedModel =
    verifiedModels.length > 0
      ? preferredModel && verifiedModels.some((m) => m.slug === preferredModel)
        ? preferredModel
        : verifiedModels[0].slug
      : preferredModel || null;

  const origin = `http://127.0.0.1:${daemonPort}`;

  // 4. Write isolated work CLI configs (placeholder-only; zero real API keys).
  writePiAegisConfig({
    agentDir: paths.piDir,
    daemonPort,
    verifiedModels,
    defaultModel: selectedModel || 'gemini-3.5-flash-lite',
  });

  writeJsonAtomic(path.join(paths.geminiDir, 'settings.json'), {
    aegis: {
      zone: 'work',
      baseUrl: `${origin}/zone/work/gemini`,
      apiKeyPlaceholder: 'aegis-work-local',
    },
  });

  writeJsonAtomic(path.join(paths.claudeDir, 'settings.json'), {
    env: {
      ANTHROPIC_BASE_URL: `${origin}/zone/work/anthropic`,
      ANTHROPIC_AUTH_TOKEN: 'aegis-work-local',
      AEGIS_ZONE: 'work',
    },
  });

  // Codex inside Orca Work: direct /zone/work/openai/v1 when unlocked, else optional Gemini bridge.
  let codexMode = 'disabled';
  let useBridge = false;
  let bridgeInstalled = false;

  if (cloudProtocols.openai) {
    codexMode = 'openai-direct';
    uninstallBridgeService({ env });
    const existingToml = fs.existsSync(paths.codexConfigPath)
      ? fs.readFileSync(paths.codexConfigPath, 'utf8')
      : '';
    fs.writeFileSync(
      paths.codexConfigPath,
      mergeCodexConfigToml({
        existingToml,
        model: selectedModel,
        catalogPath: null,
        providerBaseUrl: `${origin}/zone/work/openai/v1`,
        providerName: 'Aegis Work (OpenAI Native)',
      }),
      { mode: 0o600 },
    );
  } else if (withCodexBridge && cloudProtocols.gemini && verifiedModels.length > 0) {
    codexMode = 'gemini-bridge';
    useBridge = true;
    const catalogDoc = buildCodexModelCatalog(verifiedModels, selectedModel);
    writeJsonAtomic(paths.codexCatalogPath, catalogDoc);
    const existingToml = fs.existsSync(paths.codexConfigPath)
      ? fs.readFileSync(paths.codexConfigPath, 'utf8')
      : '';
    fs.writeFileSync(
      paths.codexConfigPath,
      mergeCodexConfigToml({
        existingToml,
        model: selectedModel,
        catalogPath: paths.codexCatalogPath,
        providerBaseUrl: `http://127.0.0.1:${bridgePort}/v1`,
        providerName: 'Aegis Work (Gemini)',
      }),
      { mode: 0o600 },
    );
    if (!skipInstall && process.platform === 'darwin' && cliPath) {
      await installBridgeService({
        cliPath,
        daemonPort,
        bridgePort,
        modelsFile: paths.codexCatalogPath,
        defaultModel: selectedModel,
        env,
      });
      bridgeInstalled = true;
    }
  }

  // 5. Create double-clickable ~/Applications/Orca Work (Aegis).app launcher.
  const daemonPlistPath = path.join(getLaunchAgentsDir(env), 'com.aegis.daemon.plist');
  const bridgePlistPath = useBridge ? getBridgePlistPath(env) : null;
  if (process.platform === 'darwin' && cliPath) {
    createOrcaLauncherApp({
      launcherAppPath: paths.launcherAppPath,
      userDataDir: paths.userDataDir,
      piDir: paths.piDir,
      codexDir: paths.codexDir,
      geminiDir: paths.geminiDir,
      claudeDir: paths.claudeDir,
      daemonPort,
      bridgePort: useBridge ? bridgePort : null,
      cliPath,
      daemonPlistPath,
      bridgePlistPath,
    });
  }

  // 6. Launch isolated Orca Work (Aegis) unless --no-launch.
  let launched = false;
  if (!skipInstall && !noLaunch && process.platform === 'darwin' && fs.existsSync(paths.launcherAppPath)) {
    const res = spawnSync('/usr/bin/open', [paths.launcherAppPath], { stdio: 'ignore' });
    launched = res.status === 0;
  }

  process.stdout.write(
    [
      `Configured isolated Orca Work (Aegis) desktop instance`,
      `  launcher:   ${paths.launcherAppPath}`,
      `  userData:   ${paths.userDataDir} (pure local, no personal Orca login)`,
      `  cliHomes:   ${paths.workRoot}/{pi,codex,gemini,claude}`,
      `  cloudProto: gemini=${cloudProtocols.gemini ? 'on' : 'locked'}, openai=${cloudProtocols.openai ? 'on' : 'locked'}, anthropic=${cloudProtocols.anthropic ? 'on' : 'locked'}`,
      `  models:     ${verifiedModels.length ? verifiedModels.map((m) => m.slug).join(', ') : '(none)'}${selectedModel ? ` (default: ${selectedModel})` : ''}`,
      `  codexMode:  ${codexMode}${bridgeInstalled ? ` (${BRIDGE_SERVICE_LABEL} on 127.0.0.1:${bridgePort})` : ''}`,
      `  auth:       aegis-work-local (placeholder only; 0 real API keys on disk)`,
      `  launched:   ${launched ? 'yes' : 'no'}`,
      `  isolation:  personal Orca, ~/.claude, ~/.codex, ~/.gemini untouched`,
      '',
    ].join('\n'),
  );

  return {
    launcherAppPath: paths.launcherAppPath,
    userDataDir: paths.userDataDir,
    workRoot: paths.workRoot,
    models: verifiedModels.map((m) => m.slug),
    defaultModel: selectedModel,
    codexMode,
    bridgeInstalled,
    launched,
  };
}
