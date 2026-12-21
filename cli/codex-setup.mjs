// Automated Codex Desktop (ChatGPT.app) <-> Aegis work-instance setup.
// Creates an isolated work instance under ~/.aegis/codex-work/ and a double-clickable
// macOS launcher app (~/Applications/Codex Work (Aegis).app) so personal ChatGPT.app
// and ~/.codex are NEVER modified. Zero real API keys or tokens are written to disk.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCliLogin } from './auth.mjs';
import { createKeychain } from './keychain.mjs';
import { resolvePaths } from './profile.mjs';
import { getLaunchAgentsDir, installService } from './service.mjs';
import { escapeXml, getGuiDomain, isHttpOk, shellQuote } from './utils.mjs';

export const BRIDGE_SERVICE_LABEL = 'com.aegis.codex-bridge';
export const BRIDGE_PLIST_NAME = `${BRIDGE_SERVICE_LABEL}.plist`;
export const DEFAULT_BRIDGE_PORT = 4399;
export const CODEX_APP_PATH = '/Applications/ChatGPT.app';
export const CODEX_CLI_REL = 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
export const LAUNCHER_APP_NAME = 'Codex Work (Aegis).app';
export const LAUNCHER_BUNDLE_ID = 'com.aegis.codex-work-launcher';

const CANDIDATE_GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-3.1-pro-preview',
];

export function resolveCodexWorkPaths(env = process.env) {
  const base = resolvePaths(env);
  const workRoot = path.join(base.aegisHome, 'codex-work');
  const codexHome = path.join(workRoot, 'codex-home');
  const userDataDir = path.join(workRoot, 'user-data');
  const catalogPath = path.join(codexHome, 'aegis-models.json');
  const configPath = path.join(codexHome, 'config.toml');
  const bridgeLogPath = path.join(base.aegisHome, 'codex-bridge.log');
  const launcherAppPath = path.join(base.homeDir, 'Applications', LAUNCHER_APP_NAME);
  return {
    ...base,
    workRoot,
    codexHome,
    userDataDir,
    catalogPath,
    configPath,
    bridgeLogPath,
    launcherAppPath,
  };
}

export function getBridgePlistPath(env = process.env) {
  return path.join(getLaunchAgentsDir(env), BRIDGE_PLIST_NAME);
}

export function generateBridgeLaunchdPlist({
  nodePath,
  cliPath,
  homeDir,
  aegisHome,
  daemonPort,
  bridgePort,
  modelsFile,
  defaultModel,
  logPath,
  pathEnv = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
}) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(BRIDGE_SERVICE_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(cliPath)}</string>`,
    '    <string>bridge</string>',
    '    <string>start</string>',
    '    <string>--port</string>',
    `    <string>${escapeXml(String(bridgePort))}</string>`,
    '    <string>--daemon-port</string>',
    `    <string>${escapeXml(String(daemonPort))}</string>`,
    '    <string>--models-file</string>',
    `    <string>${escapeXml(modelsFile)}</string>`,
    '    <string>--default-model</string>',
    `    <string>${escapeXml(defaultModel)}</string>`,
    '    <string>--foreground</string>',
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${escapeXml(homeDir)}</string>`,
    '    <key>AEGIS_HOME</key>',
    `    <string>${escapeXml(aegisHome)}</string>`,
    '    <key>AEGIS_DAEMON_PORT</key>',
    `    <string>${escapeXml(String(daemonPort))}</string>`,
    '    <key>AEGIS_CODEX_BRIDGE_PORT</key>',
    `    <string>${escapeXml(String(bridgePort))}</string>`,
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

export async function installBridgeService({
  cliPath,
  daemonPort,
  bridgePort,
  modelsFile,
  defaultModel,
  env = process.env,
}) {
  const paths = resolveCodexWorkPaths(env);
  const launchAgentsDir = getLaunchAgentsDir(env);
  const plistPath = path.join(launchAgentsDir, BRIDGE_PLIST_NAME);
  const dryRun = env.AEGIS_LAUNCHCTL_DRY_RUN === '1';

  fs.mkdirSync(paths.aegisHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(launchAgentsDir, { recursive: true, mode: 0o700 });

  const plistContent = generateBridgeLaunchdPlist({
    nodePath: process.execPath,
    cliPath,
    homeDir: paths.homeDir,
    aegisHome: paths.aegisHome,
    daemonPort,
    bridgePort,
    modelsFile,
    defaultModel,
    logPath: paths.bridgeLogPath,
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
      throw new Error('launchd bridge service installation is only supported on macOS');
    }
    const domain = getGuiDomain();
    try {
      execFileSync('/bin/launchctl', ['bootout', domain, plistPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Best-effort unload if absent.
    }
    execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const h = await isHttpOk(`http://127.0.0.1:${bridgePort}/health`, 1000);
      if (h?.ok && h?.bridge === 'aegis-responses-bridge') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const finalHealth = await isHttpOk(`http://127.0.0.1:${bridgePort}/health`, 1000);
    if (!finalHealth?.ok) {
      throw new Error(
        `Bridge did not become healthy on 127.0.0.1:${bridgePort}. Check ${paths.bridgeLogPath}`,
      );
    }
  }

  return { installed: true, label: BRIDGE_SERVICE_LABEL, plistPath, bridgePort, dryRun };
}

export function uninstallBridgeService({ env = process.env } = {}) {
  const plistPath = getBridgePlistPath(env);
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
  return { installed: false, label: BRIDGE_SERVICE_LABEL, plistPath, dryRun };
}

function prettifyModelName(slug, upstreamMeta) {
  if (upstreamMeta?.displayName) return upstreamMeta.displayName;
  return slug
    .split('-')
    .map((p) => {
      if (p === 'lite') return 'Lite';
      if (/^\d/.test(p)) return p;
      return p.charAt(0).toUpperCase() + p.slice(1);
    })
    .join(' ')
    .replace('Flash Lite', 'Flash-Lite');
}

export async function probeVerifiedGeminiModels({ daemonPort, preferredModel }) {
  const base = `http://127.0.0.1:${daemonPort}/zone/work/gemini/v1beta`;
  const upstreamMetaById = new Map();

  try {
    const listRes = await fetch(`${base}/models`, {
      headers: { 'x-goog-api-key': 'aegis-work-local' },
      signal: AbortSignal.timeout(5000),
    });
    if (listRes.ok) {
      const data = await listRes.json();
      for (const m of data?.models || []) {
        const id = String(m?.name || '').replace(/^models\//, '');
        if (!id) continue;
        upstreamMetaById.set(id, {
          displayName: m.displayName || null,
          inputTokenLimit: Number.isFinite(m.inputTokenLimit) ? m.inputTokenLimit : 1048576,
        });
      }
    }
  } catch {
    // Metadata fetch is best-effort; direct probe below is authoritative.
  }

  const candidates = [...CANDIDATE_GEMINI_MODELS];
  if (preferredModel && !candidates.includes(preferredModel)) {
    candidates.unshift(preferredModel);
  }

  const results = await Promise.all(
    candidates.map(async (id) => {
      try {
        const res = await fetch(`${base}/models/${encodeURIComponent(id)}:generateContent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': 'aegis-work-local',
            'x-aegis-client': 'aegis-model-probe',
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'OK' }] }],
            generationConfig: { maxOutputTokens: 2 },
          }),
          signal: AbortSignal.timeout(8000),
        });
        // Discard body immediately.
        try {
          await res.text();
        } catch {
          // Ignore.
        }
        return { id, status: res.status };
      } catch {
        return { id, status: 0 };
      }
    }),
  );

  const verified = [];
  for (const r of results) {
    if (r.status === 200) {
      const meta = upstreamMetaById.get(r.id);
      verified.push({
        slug: r.id,
        displayName: prettifyModelName(r.id, meta),
        contextWindow: meta?.inputTokenLimit || 1048576,
      });
    }
  }

  return { verified, probed: results };
}

export function buildCodexModelCatalog(verifiedModels, defaultSlug) {
  const ordered = [...verifiedModels].sort((a, b) => {
    if (a.slug === defaultSlug) return -1;
    if (b.slug === defaultSlug) return 1;
    return 0;
  });

  return {
    models: ordered.map((m, idx) => ({
      slug: m.slug,
      display_name: m.displayName,
      description:
        idx === 0
          ? 'Aegis verified · default gateway model'
          : 'Aegis verified · live-probed gateway model',
      default_reasoning_level: 'low',
      supported_reasoning_levels: [
        { effort: 'low', description: 'Fast responses with lighter reasoning' },
        { effort: 'medium', description: 'Balances speed and reasoning depth' },
        { effort: 'high', description: 'Greater reasoning depth for complex problems' },
      ],
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: idx + 1,
      additional_speed_tiers: [],
      service_tiers: [],
      available_access_programs: null,
      availability_nux: null,
      upgrade: null,
      model_messages: {
        instructions_template:
          "You are a helpful AI assistant accessed via the Aegis enterprise gateway. Respond concisely and directly in the user's language. Do not wrap replies in <commentary> tags.",
      },
      include_skills_usage_instructions: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: false,
      default_reasoning_summary: 'none',
      support_verbosity: true,
      default_verbosity: 'low',
      apply_patch_tool_type: 'freeform',
      web_search_tool_type: 'text_and_image',
      truncation_policy: { mode: 'tokens', limit: 10000 },
      supports_image_detail_original: true,
      context_window: m.contextWindow || 1048576,
      max_context_window: m.contextWindow || 1048576,
      comp_hash: '3000',
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: ['text', 'image'],
      supports_search_tool: false,
      supports_experimental_context: false,
      use_responses_lite: false,
      supports_reasoning_effort_updates: false,
      node_repl_auto_review_required: true,
      node_repl_disabled: false,
      tool_mode: 'default',
      multi_agent_version: null,
      multi_agent_reasoning_effort: null,
    })),
  };
}

export function mergeCodexConfigToml({
  existingToml = '',
  model,
  catalogPath = null,
  providerBaseUrl,
  providerName = 'Aegis Work',
}) {
  const managedTopKeys = new Set([
    'model',
    'model_catalog_json',
    'model_provider',
    'cli_auth_credentials_store',
    'openai_base_url',
  ]);
  const lines = existingToml ? existingToml.split('\n') : [];

  // Split preamble vs sections, removing only our managed top-level keys and [model_providers.aegis_work].
  const preamble = [];
  const otherSections = [];
  let inSection = false;
  let skippingAegisSection = false;

  for (const line of lines) {
    const secMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (secMatch) {
      inSection = true;
      const secName = secMatch[1].trim();
      skippingAegisSection =
        secName === 'model_providers.aegis_work' || secName.startsWith('model_providers.aegis_work.');
      if (!skippingAegisSection) otherSections.push(line);
      continue;
    }
    if (!inSection) {
      const kv = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=/);
      if (kv && managedTopKeys.has(kv[1])) continue;
      preamble.push(line);
    } else if (!skippingAegisSection) {
      otherSections.push(line);
    }
  }

  while (preamble.length > 0 && preamble[0].trim() === '') preamble.shift();
  while (preamble.length > 0 && preamble[preamble.length - 1].trim() === '') preamble.pop();
  while (otherSections.length > 0 && otherSections[0].trim() === '') otherSections.shift();
  while (otherSections.length > 0 && otherSections[otherSections.length - 1].trim() === '') {
    otherSections.pop();
  }

  const top = [
    ...(model ? [`model = ${JSON.stringify(model)}`] : []),
    ...(catalogPath ? [`model_catalog_json = ${JSON.stringify(catalogPath)}`] : []),
    'model_provider = "aegis_work"',
    'cli_auth_credentials_store = "file"',
  ];

  const providerBlock = [
    '[model_providers.aegis_work]',
    `name = ${JSON.stringify(providerName)}`,
    `base_url = ${JSON.stringify(providerBaseUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'experimental_bearer_token = "aegis-work-local"',
  ];

  const parts = [top.join('\n')];
  if (preamble.length > 0) parts.push(preamble.join('\n'));
  parts.push(providerBlock.join('\n'));
  if (otherSections.length > 0) parts.push(otherSections.join('\n'));
  return `${parts.join('\n\n')}\n`;
}

export function createMacLauncherApp({
  launcherAppPath,
  codexAppPath = CODEX_APP_PATH,
  codexHome,
  userDataDir,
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
    '  <string>Codex Work (Aegis)</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>Codex Work (Aegis)</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXml(LAUNCHER_BUNDLE_ID)}</string>`,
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

  const lines = [
    '#!/bin/bash',
    'set -euo pipefail',
    `UID_NUM="$(id -u)"`,
    `if ! /usr/bin/curl -sf --max-time 1 ${shellQuote(`http://127.0.0.1:${daemonPort}/health`)} >/dev/null 2>&1; then`,
    `  if [ -f ${shellQuote(daemonPlistPath)} ]; then`,
    `    /bin/launchctl bootstrap "gui/\${UID_NUM}" ${shellQuote(daemonPlistPath)} >/dev/null 2>&1 || true`,
    `    /bin/launchctl kickstart "gui/\${UID_NUM}/com.aegis.daemon" >/dev/null 2>&1 || true`,
    '  fi',
    `  ${shellQuote(nodePath)} ${shellQuote(cliPath)} daemon start --port ${shellQuote(String(daemonPort))} >/dev/null 2>&1 || true`,
    'fi',
  ];

  if (bridgePort && bridgePlistPath) {
    lines.push(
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
    `/usr/bin/open -n ${shellQuote(codexAppPath)} --env ${shellQuote(`CODEX_HOME=${codexHome}`)} --args ${shellQuote(`--user-data-dir=${userDataDir}`)}`,
    '',
  );

  const launchPath = path.join(macOsDir, 'launch');
  fs.writeFileSync(launchPath, lines.join('\n'), { mode: 0o755 });
  return launcherAppPath;
}

export function runCodexSmokeCheck({ codexHome, codexAppPath = CODEX_APP_PATH }) {
  const codexBin = path.join(codexAppPath, CODEX_CLI_REL);
  if (!fs.existsSync(codexBin)) {
    return { ran: false, ok: false, detail: `Bundled codex binary not found at ${codexBin}` };
  }
  const res = spawnSync(
    codexBin,
    ['exec', '--skip-git-repo-check', 'Reply with exactly: AEGIS_CODEX_READY'],
    {
      env: { ...process.env, CODEX_HOME: codexHome },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const ok = res.status === 0 && combined.includes('AEGIS_CODEX_READY');
  return {
    ran: true,
    ok,
    status: res.status,
    detail: ok ? 'codex exec returned AEGIS_CODEX_READY' : `codex exec failed (exit ${res.status})`,
  };
}

export async function runSetupCodex({
  gatewayUrl,
  portOverride,
  bridgePortOverride,
  preferredModel,
  noLaunch = false,
  skipSmoke = false,
  skipInstall = false,
  uninstall = false,
  cliPath,
  env = process.env,
}) {
  const paths = resolveCodexWorkPaths(env);
  const daemonPort = portOverride || paths.daemonPort;
  const bridgePort =
    bridgePortOverride ||
    Number.parseInt(String(env.AEGIS_CODEX_BRIDGE_PORT || DEFAULT_BRIDGE_PORT), 10) ||
    DEFAULT_BRIDGE_PORT;

  if (uninstall) {
    uninstallBridgeService({ env });
    if (fs.existsSync(paths.launcherAppPath)) {
      fs.rmSync(paths.launcherAppPath, { recursive: true, force: true });
    }
    process.stdout.write(
      [
        `Uninstalled ${BRIDGE_SERVICE_LABEL} and removed ${paths.launcherAppPath}`,
        `Note: preserved isolated history under ${paths.workRoot} (remove manually if desired).`,
        'Personal ~/.codex and /Applications/ChatGPT.app were not touched.',
        '',
      ].join('\n'),
    );
    return { uninstalled: true };
  }

  if (!fs.existsSync(CODEX_APP_PATH) && !skipInstall) {
    throw new Error(
      `Codex Desktop (${CODEX_APP_PATH}) not found. Install ChatGPT/Codex desktop app first.`,
    );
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

  // 3. Detect cloud protocol availability (prefer native /openai/* once unlocked).
  let cloudProtocols = { gemini: true, openai: false, anthropic: false };
  if (effectiveGateway) {
    const gwHealth = await isHttpOk(`${effectiveGateway}/health`, 3000);
    if (gwHealth?.protocols && typeof gwHealth.protocols === 'object') {
      cloudProtocols = gwHealth.protocols;
    }
  }

  fs.mkdirSync(paths.codexHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.userDataDir, { recursive: true, mode: 0o700 });

  const useDirectOpenAi = Boolean(cloudProtocols.openai);
  let selectedModel = preferredModel || null;
  let verifiedModels = [];
  let providerBaseUrl;
  let providerName;
  let catalogPath = null;
  let bridgeInstalled = false;

  if (useDirectOpenAi) {
    providerBaseUrl = `http://127.0.0.1:${daemonPort}/zone/work/openai/v1`;
    providerName = 'Aegis Work (OpenAI Native)';
    // Clean up Gemini bridge if no longer needed.
    uninstallBridgeService({ env });
  } else {
    if (!cloudProtocols.gemini) {
      throw new Error('Cloud Aegis gateway has neither openai nor gemini protocol enabled.');
    }
    const probe = skipInstall
      ? {
          verified: [
            { slug: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', contextWindow: 1048576 },
          ],
          probed: [],
        }
      : await probeVerifiedGeminiModels({ daemonPort, preferredModel });

    verifiedModels = probe.verified;
    if (verifiedModels.length === 0) {
      const summary = probe.probed.map((p) => `${p.id}=${p.status}`).join(', ');
      throw new Error(`No Gemini models returned HTTP 200 via Aegis (${summary})`);
    }
    selectedModel =
      preferredModel && verifiedModels.some((m) => m.slug === preferredModel)
        ? preferredModel
        : verifiedModels[0].slug;

    const catalogDoc = buildCodexModelCatalog(verifiedModels, selectedModel);
    catalogPath = paths.catalogPath;
    const tmpCatalog = `${catalogPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpCatalog, `${JSON.stringify(catalogDoc, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpCatalog, catalogPath);

    providerBaseUrl = `http://127.0.0.1:${bridgePort}/v1`;
    providerName = 'Aegis Work (Gemini)';

    if (!skipInstall && process.platform === 'darwin' && cliPath) {
      await installBridgeService({
        cliPath,
        daemonPort,
        bridgePort,
        modelsFile: catalogPath,
        defaultModel: selectedModel,
        env,
      });
      bridgeInstalled = true;
    }
  }

  // 4. Write isolated work config.toml (preserve existing sections/plugins/mcp_servers).
  const existingToml = fs.existsSync(paths.configPath)
    ? fs.readFileSync(paths.configPath, 'utf8')
    : '';
  const mergedToml = mergeCodexConfigToml({
    existingToml,
    model: selectedModel,
    catalogPath,
    providerBaseUrl,
    providerName,
  });
  const tmpCfg = `${paths.configPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpCfg, mergedToml, { mode: 0o600 });
  fs.renameSync(tmpCfg, paths.configPath);

  // 5. Create double-clickable macOS launcher app (leaves personal ChatGPT.app untouched).
  const daemonPlistPath = path.join(getLaunchAgentsDir(env), 'com.aegis.daemon.plist');
  const bridgePlistPath = useDirectOpenAi ? null : getBridgePlistPath(env);
  if (process.platform === 'darwin' && cliPath) {
    createMacLauncherApp({
      launcherAppPath: paths.launcherAppPath,
      codexHome: paths.codexHome,
      userDataDir: paths.userDataDir,
      daemonPort,
      bridgePort: useDirectOpenAi ? null : bridgePort,
      cliPath,
      daemonPlistPath,
      bridgePlistPath,
    });
  }

  // 6. Optional end-to-end smoke check via ChatGPT.app bundled codex CLI.
  let smoke = { ran: false, ok: true, detail: 'skipped' };
  if (!skipInstall && !skipSmoke && process.platform === 'darwin') {
    smoke = runCodexSmokeCheck({ codexHome: paths.codexHome });
  }

  // 7. Launch isolated Codex Work (Aegis).app automatically unless --no-launch.
  let launched = false;
  if (!skipInstall && !noLaunch && process.platform === 'darwin' && fs.existsSync(paths.launcherAppPath)) {
    const openRes = spawnSync('/usr/bin/open', [paths.launcherAppPath], { stdio: 'ignore' });
    launched = openRes.status === 0;
  }

  const lines = [
    `Configured isolated Codex Desktop for Aegis (${useDirectOpenAi ? 'direct OpenAI /v1/responses' : 'Gemini bridge'})`,
    `  launcher:   ${paths.launcherAppPath}`,
    `  codexHome:  ${paths.codexHome}`,
    `  config:     ${paths.configPath}`,
    `  baseUrl:    ${providerBaseUrl}`,
    `  auth:       aegis-work-local (placeholder only; 0 real API keys on disk)`,
  ];
  if (verifiedModels.length > 0) {
    lines.push(
      `  models:     ${verifiedModels.map((m) => m.slug).join(', ')} (default: ${selectedModel})`,
    );
  }
  if (bridgeInstalled) {
    lines.push(`  bridgeSvc:  ${BRIDGE_SERVICE_LABEL} (127.0.0.1:${bridgePort})`);
  }
  if (smoke.ran) {
    lines.push(`  smoke:      ${smoke.ok ? '[PASS]' : '[FAIL]'} ${smoke.detail}`);
  }
  lines.push(`  launched:   ${launched ? 'yes' : 'no'}`);
  lines.push('  isolation:  personal ~/.codex and /Applications/ChatGPT.app untouched');
  lines.push('');
  process.stdout.write(lines.join('\n'));

  if (smoke.ran && !smoke.ok) {
    process.exitCode = 1;
  }

  return {
    mode: useDirectOpenAi ? 'openai-direct' : 'gemini-bridge',
    launcherAppPath: paths.launcherAppPath,
    codexHome: paths.codexHome,
    configPath: paths.configPath,
    catalogPath,
    providerBaseUrl,
    defaultModel: selectedModel,
    models: verifiedModels.map((m) => m.slug),
    bridgeInstalled,
    smoke,
    launched,
  };
}
