// One-command Pi CLI (@earendil-works/pi-coding-agent) setup for Aegis.
// Writes ONLY the localhost placeholder `aegis-work-local` to ~/.pi/agent/models.json.
// Never stores or prints any real API key or token.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCliLogin } from './auth.mjs';
import { runDoctor } from './doctor.mjs';
import { createKeychain } from './keychain.mjs';
import { resolvePaths } from './profile.mjs';
import { installService } from './service.mjs';
import { writeJsonAtomic } from './utils.mjs';

const PI_PACKAGE = '@earendil-works/pi-coding-agent';
export const PI_PROVIDER_ID = 'aegis-gemini';
export const PI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function piExists() {
  try {
    execFileSync('/usr/bin/which', ['pi'], { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

async function isDaemonHealthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}

export function writePiAegisConfig({
  agentDir,
  daemonPort = 4318,
  verifiedModels = null,
  defaultModel = PI_DEFAULT_MODEL,
}) {
  const modelsPath = path.join(agentDir, 'models.json');
  const settingsPath = path.join(agentDir, 'settings.json');

  const modelsDoc = readJsonOrEmpty(modelsPath);
  const existingProviders =
    modelsDoc.providers && typeof modelsDoc.providers === 'object' && !Array.isArray(modelsDoc.providers)
      ? modelsDoc.providers
      : {};

  const fallbackModels = [
    {
      id: 'gemini-3.5-flash-lite',
      name: 'Gemini 3.5 Flash Lite (Aegis)',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 1048576,
      maxTokens: 65536,
      cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
    },
    {
      id: 'gemini-3.1-flash-lite',
      name: 'Gemini 3.1 Flash Lite (Aegis)',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 1048576,
      maxTokens: 65536,
      cost: { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0 },
    },
  ];

  const modelsList =
    Array.isArray(verifiedModels) && verifiedModels.length > 0
      ? verifiedModels.map((m) => ({
          id: m.slug,
          name: `${m.displayName || m.slug} (Aegis)`,
          reasoning: true,
          input: ['text', 'image'],
          contextWindow: m.contextWindow || 1048576,
          maxTokens: 65536,
        }))
      : fallbackModels;

  const resolvedDefault = modelsList.some((m) => m.id === defaultModel)
    ? defaultModel
    : modelsList[0].id;

  const nextModelsDoc = {
    $schema: modelsDoc.$schema || 'https://pi.dev/schemas/models.schema.json',
    ...modelsDoc,
    providers: {
      ...existingProviders,
      [PI_PROVIDER_ID]: {
        name: 'Aegis Gemini Gateway',
        baseUrl: `http://127.0.0.1:${daemonPort}/zone/work/gemini/v1beta`,
        api: 'google-generative-ai',
        apiKey: 'aegis-work-local',
        models: modelsList,
      },
    },
  };
  writeJsonAtomic(modelsPath, nextModelsDoc);

  const settingsDoc = readJsonOrEmpty(settingsPath);
  const nextSettingsDoc = {
    ...settingsDoc,
    defaultProvider: PI_PROVIDER_ID,
    defaultModel: resolvedDefault,
  };
  writeJsonAtomic(settingsPath, nextSettingsDoc);

  return { modelsPath, settingsPath, provider: PI_PROVIDER_ID, defaultModel: resolvedDefault };
}

export function configurePiForAegis({
  homeDir,
  daemonPort = 4318,
  defaultModel = PI_DEFAULT_MODEL,
}) {
  return writePiAegisConfig({
    agentDir: path.join(homeDir, '.pi', 'agent'),
    daemonPort,
    defaultModel,
  });
}

export async function runSetupPi({
  gatewayUrl,
  portOverride,
  skipInstall = false,
  cliPath,
  env = process.env,
}) {
  const paths = resolvePaths(env);
  const daemonPort = portOverride || paths.daemonPort;

  if (!skipInstall) {
    // 1. Ensure Pi CLI is installed
    if (!piExists()) {
      process.stdout.write(`Installing ${PI_PACKAGE}...\n`);
      const res = spawnSync('npm', ['install', '-g', PI_PACKAGE], {
        stdio: 'inherit',
        env,
      });
      if (res.status !== 0) {
        throw new Error(`Failed to install ${PI_PACKAGE}`);
      }
    }

    // 2. Ensure Aegis work session exists in Keychain
    const keychain = createKeychain(env);
    const session = keychain.getWorkSession();
    if (!session?.refreshToken || !session?.gatewayUrl) {
      if (!gatewayUrl) {
        throw new Error('Not logged in to Aegis yet. Pass --gateway https://<your-aegis-host>');
      }
      await runCliLogin({ gatewayUrl, keychain });
    }

    // 3. Ensure local daemon is running on 127.0.0.1:<port>
    if (!(await isDaemonHealthy(daemonPort))) {
      if (process.platform === 'darwin' && cliPath) {
        await installService({ cliPath, portOverride: daemonPort, env });
      } else {
        throw new Error(`Daemon not running on 127.0.0.1:${daemonPort}; run: aegis daemon start --port ${daemonPort}`);
      }
    }
  }

  // 4. Write non-destructive Pi config pointing to Aegis placeholder + localhost daemon
  const cfg = configurePiForAegis({ homeDir: paths.homeDir, daemonPort });
  process.stdout.write(
    [
      `Configured Pi CLI for Aegis (${cfg.provider} / ${cfg.defaultModel})`,
      `  models:   ${cfg.modelsPath}`,
      `  settings: ${cfg.settingsPath}`,
      '  auth:     aegis-work-local (placeholder only; 0 real API keys on disk)',
      '',
    ].join('\n'),
  );

  // 5. Run doctor check when performing full setup
  if (!skipInstall) {
    const report = await runDoctor({ env: { ...env, AEGIS_DAEMON_PORT: String(daemonPort) } });
    for (const c of report.checks) {
      const tag = c.status === 'pass' ? '[PASS]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
      process.stdout.write(`${tag} ${c.name}: ${c.detail}\n`);
    }
    if (!report.ok) {
      process.exitCode = 1;
      return { ...cfg, doctorOk: false };
    }
  }

  process.stdout.write(
    '\nReady! Try:\n  pi -p "用一句话回复：Pi CLI 通过 Aegis 连通成功"\n  pi\n',
  );
  return { ...cfg, doctorOk: true };
}
