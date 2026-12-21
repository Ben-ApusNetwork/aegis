#!/usr/bin/env node
// Aegis M2 local CLI entrypoint (zero native dependencies; Node built-ins only).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { runCliLogin, runCliLogout } from './auth.mjs';
import { DEFAULT_BRIDGE_PORT, runSetupCodex } from './codex-setup.mjs';
import { startDaemon } from './daemon.mjs';
import { runDoctor } from './doctor.mjs';
import { createKeychain, PROVIDERS } from './keychain.mjs';
import { runSetupOrca } from './orca-setup.mjs';
import { runSetupPi } from './pi-setup.mjs';
import { buildRunEnv, inspectToolRouting, readState, resolvePaths, switchProfileMode } from './profile.mjs';
import { startResponsesBridge } from './responses-bridge.mjs';
import { getServiceStatus, installService, uninstallService } from './service.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_GATEWAY = 'http://127.0.0.1:8787';

function printHelp() {
  process.stdout.write(
    [
      'Aegis CLI (M3) — Zero-key-exposure local daemon & dual-zone switcher',
      '',
      'Usage:',
      '  aegis login [--gateway <url>] [--no-open]',
      '  aegis logout',
      '  aegis status [--json]',
      '  aegis whoami',
      '  aegis doctor [--json]',
      '  aegis daemon start [--port 4318] [--foreground]',
      '  aegis daemon stop',
      '  aegis daemon status',
      '  aegis service <install|uninstall|status> [--port 4318]',
      '  aegis byok set <gemini|openai|anthropic>   (reads secret via stdin/no-echo prompt)',
      '  aegis byok list',
      '  aegis byok delete <gemini|openai|anthropic>',
      '  aegis use <work|personal|restore>          (single config file switch only)',
      '  aegis setup pi [--gateway <url>] [--port 4318] [--skip-install]',
      '  aegis setup codex [--gateway <url>] [--port 4318] [--bridge-port 4399] [--model <id>] [--no-launch] [--skip-smoke] [--uninstall]',
      '  aegis setup orca [--gateway <url>] [--port 4318] [--bridge-port 4399] [--no-codex-bridge] [--no-launch] [--uninstall] [--purge]',
      '  aegis bridge start [--port 4399] [--daemon-port 4318] [--models-file <path>] [--default-model <id>]',
      '  aegis bridge status [--port 4399]',
      '  aegis run --zone <work|personal> [--byok] -- <command...>',
      '',
    ].join('\n'),
  );
}

function getFlag(args, name, fallback = undefined) {
  const idx = args.indexOf(name);
  if (idx === -1) return fallback;
  const val = args[idx + 1];
  return val && !val.startsWith('--') ? val : fallback;
}

function readSecretFromInput(provider) {
  if (!process.stdin.isTTY) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      process.stdin.on('data', (c) => chunks.push(c));
      process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
      process.stdin.on('error', reject);
    });
  }

  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    process.stdout.write(`Enter personal ${provider} API key (hidden): `);
    const origWrite = rl._writeToOutput;
    rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl._writeToOutput = origWrite;
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
    rl.on('SIGINT', () => {
      rl._writeToOutput = origWrite;
      rl.close();
      process.stdout.write('\n');
      reject(new Error('Aborted'));
    });
  });
}

async function checkDaemonHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function pidFilePath(aegisHome) {
  return path.join(aegisHome, 'daemon.pid');
}

function readPid(aegisHome) {
  const f = pidFilePath(aegisHome);
  if (!fs.existsSync(f)) return null;
  const pid = Number.parseInt(fs.readFileSync(f, 'utf8').trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'help';
  const rest = argv.slice(1);
  const paths = resolvePaths(process.env);
  const keychain = createKeychain(process.env);

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'login') {
    const gatewayUrl = getFlag(rest, '--gateway', process.env.AEGIS_GATEWAY_URL || DEFAULT_GATEWAY);
    const noOpen = rest.includes('--no-open');
    await runCliLogin({ gatewayUrl, noOpen, keychain });
    return;
  }

  if (cmd === 'logout') {
    await runCliLogout({ keychain });
    return;
  }

  if (cmd === 'status' || cmd === 'whoami') {
    const session = keychain.getWorkSession();
    const byokProviders = keychain.listByokProviders();
    const state = readState(paths.aegisHome);
    const daemon = await checkDaemonHealth(paths.daemonPort);
    const toolRouting = inspectToolRouting({ homeDir: paths.homeDir });
    let cloudProtocols = null;
    if (session?.gatewayUrl) {
      try {
        const gwRes = await fetch(`${String(session.gatewayUrl).replace(/\/+$/, '')}/health`, {
          signal: AbortSignal.timeout(1500),
        });
        if (gwRes.ok) {
          const gwData = await gwRes.json();
          if (gwData?.protocols && typeof gwData.protocols === 'object') {
            cloudProtocols = gwData.protocols;
          }
        }
      } catch {
        cloudProtocols = null;
      }
    }
    const info = {
      keychainBackend: keychain.backendName,
      workLoggedIn: Boolean(session?.refreshToken && session?.gatewayUrl),
      workEmail: session?.email ?? null,
      workRole: session?.role ?? null,
      gatewayUrl: session?.gatewayUrl ?? null,
      accessExpiresAt: session?.accessExpiresAt ?? null,
      personalByokProviders: byokProviders,
      profileMode: state.mode ?? 'unmanaged',
      toolRouting,
      cloudProtocols,
      daemonRunning: Boolean(daemon?.ok),
      daemonPort: paths.daemonPort,
    };
    if (rest.includes('--json')) {
      process.stdout.write(`${JSON.stringify(info)}\n`);
    } else if (cmd === 'whoami') {
      process.stdout.write(
        info.workLoggedIn
          ? `${info.workEmail} (${info.workRole}) via ${info.gatewayUrl}\n`
          : 'Not logged in to Aegis work session.\n',
      );
    } else {
      const protoLine = cloudProtocols
        ? `Cloud protos: gemini=${cloudProtocols.gemini ? 'on' : 'locked'}, openai=${cloudProtocols.openai ? 'on' : 'locked'}, anthropic=${cloudProtocols.anthropic ? 'on' : 'locked'}`
        : 'Cloud protos: (unreachable)';
      process.stdout.write(
        [
          `Work session: ${info.workLoggedIn ? `${info.workEmail} (${info.workRole}) via ${info.gatewayUrl}` : 'logged out'}`,
          `Daemon:       ${info.daemonRunning ? `running on 127.0.0.1:${info.daemonPort}` : `stopped (port ${info.daemonPort})`}`,
          `Profile mode: ${info.profileMode}`,
          `Tool routing: claude=${toolRouting.claude}, codex=${toolRouting.codex}, gemini=${toolRouting.gemini}, pi=${toolRouting.pi}`,
          protoLine,
          `Personal BYOK providers: ${info.personalByokProviders.length ? info.personalByokProviders.join(', ') : '(none)'}`,
          `Keychain:     ${info.keychainBackend}`,
          '',
        ].join('\n'),
      );
    }
    return;
  }

  if (cmd === 'doctor') {
    const report = await runDoctor({ env: process.env });
    if (rest.includes('--json')) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      for (const c of report.checks) {
        const tag = c.status === 'pass' ? '[PASS]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
        process.stdout.write(`${tag} ${c.name}: ${c.detail}\n`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'service') {
    const sub = rest[0] || 'status';
    if (sub === 'status') {
      const svc = getServiceStatus({ env: process.env });
      process.stdout.write(
        svc.installed
          ? `Service installed: ${svc.label} (${svc.plistPath})\n`
          : `Service not installed (${svc.plistPath})\n`,
      );
      if (!svc.installed) process.exitCode = 1;
      return;
    }
    if (sub === 'install') {
      const portRaw = getFlag(rest.slice(1), '--port', undefined);
      const portOverride = portRaw ? Number.parseInt(portRaw, 10) : undefined;
      const res = await installService({
        cliPath: THIS_FILE,
        portOverride,
        env: process.env,
      });
      process.stdout.write(
        `Installed launchd service ${res.label} -> ${res.plistPath} (port ${res.daemonPort}${res.dryRun ? ', dry-run' : ''})\n`,
      );
      return;
    }
    if (sub === 'uninstall') {
      const res = uninstallService({ env: process.env });
      process.stdout.write(
        `Uninstalled launchd service ${res.label} (${res.plistPath}${res.dryRun ? ', dry-run' : ''})\n`,
      );
      return;
    }
    throw new Error(`Unknown service subcommand: ${sub}`);
  }

  if (cmd === 'daemon') {
    const sub = rest[0] || 'status';
    const port =
      Number.parseInt(getFlag(rest.slice(1), '--port', String(paths.daemonPort)), 10) ||
      paths.daemonPort;

    if (sub === 'status') {
      const health = await checkDaemonHealth(port);
      if (health?.ok) {
        process.stdout.write(`Daemon running on 127.0.0.1:${port} (stage: ${health.stage})\n`);
      } else {
        process.stdout.write(`Daemon is not running on 127.0.0.1:${port}\n`);
        process.exitCode = 1;
      }
      return;
    }

    if (sub === 'stop') {
      const pid = readPid(paths.aegisHome);
      if (!pid) {
        process.stdout.write('No daemon PID recorded.\n');
        return;
      }
      try {
        process.kill(pid, 'SIGTERM');
        process.stdout.write(`Sent SIGTERM to daemon PID ${pid}.\n`);
      } catch {
        process.stdout.write(`Daemon PID ${pid} is not running.\n`);
      }
      try {
        fs.unlinkSync(pidFilePath(paths.aegisHome));
      } catch {
        // Ignore.
      }
      return;
    }

    if (sub === 'start') {
      if (rest.includes('--foreground')) {
        const handle = await startDaemon({ port, env: process.env });
        const shutdown = async () => {
          await handle.close();
          process.exit(0);
        };
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);
        await new Promise(() => {});
        return;
      }

      const existing = await checkDaemonHealth(port);
      if (existing?.ok) {
        process.stdout.write(`Daemon already running on 127.0.0.1:${port}.\n`);
        return;
      }
      fs.mkdirSync(paths.aegisHome, { recursive: true, mode: 0o700 });
      const logPath = path.join(paths.aegisHome, 'daemon.log');
      const outFd = fs.openSync(logPath, 'a', 0o600);
      const child = spawn(
        process.execPath,
        [THIS_FILE, 'daemon', 'start', '--port', String(port), '--foreground'],
        {
          detached: true,
          stdio: ['ignore', outFd, outFd],
          env: { ...process.env, AEGIS_DAEMON_PORT: String(port) },
        },
      );
      fs.writeFileSync(pidFilePath(paths.aegisHome), `${child.pid}\n`, { mode: 0o600 });
      child.unref();
      fs.closeSync(outFd);

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const health = await checkDaemonHealth(port);
        if (health?.ok) {
          process.stdout.write(`Daemon started on 127.0.0.1:${port} (PID ${child.pid}).\n`);
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Daemon failed to start on 127.0.0.1:${port}; check ${logPath}`);
    }

    throw new Error(`Unknown daemon subcommand: ${sub}`);
  }

  if (cmd === 'byok') {
    const sub = rest[0] || 'list';
    if (sub === 'list') {
      const configured = keychain.listByokProviders();
      process.stdout.write(
        configured.length ? `${configured.join('\n')}\n` : '(no personal BYOK keys configured)\n',
      );
      return;
    }
    const provider = rest[1];
    if (!provider || !PROVIDERS.includes(provider)) {
      throw new Error(`Usage: aegis byok ${sub} <${PROVIDERS.join('|')}>`);
    }
    if (sub === 'set') {
      if (rest.length > 2) {
        throw new Error(
          'Refusing API key as command-line argument (shell history risk). Pipe via stdin or use interactive hidden prompt.',
        );
      }
      const key = await readSecretFromInput(provider);
      keychain.setByokKey(provider, key);
      process.stdout.write(`Saved personal BYOK key for "${provider}" in ${keychain.backendName}.\n`);
      return;
    }
    if (sub === 'delete') {
      keychain.deleteByokKey(provider);
      process.stdout.write(`Deleted personal BYOK key for "${provider}".\n`);
      return;
    }
    throw new Error(`Unknown byok subcommand: ${sub}`);
  }

  if (cmd === 'bridge') {
    const sub = rest[0] || 'status';
    const opts = rest.slice(1);
    const bridgePort =
      Number.parseInt(
        getFlag(opts, '--port', String(process.env.AEGIS_CODEX_BRIDGE_PORT || DEFAULT_BRIDGE_PORT)),
        10,
      ) || DEFAULT_BRIDGE_PORT;
    const daemonPort =
      Number.parseInt(getFlag(opts, '--daemon-port', String(paths.daemonPort)), 10) ||
      paths.daemonPort;
    const modelsFile = getFlag(opts, '--models-file', null);
    const defaultModel = getFlag(opts, '--default-model', 'gemini-3.5-flash-lite');

    if (sub === 'status') {
      try {
        const res = await fetch(`http://127.0.0.1:${bridgePort}/health`, {
          signal: AbortSignal.timeout(1000),
        });
        const data = await res.json();
        if (res.ok && data?.ok) {
          process.stdout.write(
            `Bridge running on 127.0.0.1:${bridgePort} (models: ${(data.models || []).join(', ')})\n`,
          );
          return;
        }
      } catch {
        // Fall through.
      }
      process.stdout.write(`Bridge is not running on 127.0.0.1:${bridgePort}\n`);
      process.exitCode = 1;
      return;
    }

    if (sub === 'start') {
      const handle = await startResponsesBridge({
        port: bridgePort,
        daemonPort,
        defaultModel,
        modelsFile,
      });
      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
      await new Promise(() => {});
      return;
    }

    throw new Error(`Unknown bridge subcommand: ${sub}`);
  }

  if (cmd === 'setup') {
    const target = rest[0];
    const opts = rest.slice(1);
    const gatewayUrl = getFlag(opts, '--gateway', process.env.AEGIS_GATEWAY_URL || DEFAULT_GATEWAY);
    const portRaw = getFlag(opts, '--port', undefined);
    const portOverride = portRaw ? Number.parseInt(portRaw, 10) : undefined;
    const skipInstall = opts.includes('--skip-install');

    if (target === 'pi') {
      await runSetupPi({
        gatewayUrl,
        portOverride,
        skipInstall,
        cliPath: THIS_FILE,
        env: process.env,
      });
      return;
    }

    if (target === 'codex') {
      const bridgePortRaw = getFlag(opts, '--bridge-port', undefined);
      const bridgePortOverride = bridgePortRaw ? Number.parseInt(bridgePortRaw, 10) : undefined;
      const preferredModel = getFlag(opts, '--model', undefined);
      const noLaunch = opts.includes('--no-launch');
      const skipSmoke = opts.includes('--skip-smoke');
      const uninstall = opts.includes('--uninstall');
      await runSetupCodex({
        gatewayUrl,
        portOverride,
        bridgePortOverride,
        preferredModel,
        noLaunch,
        skipSmoke,
        skipInstall,
        uninstall,
        cliPath: THIS_FILE,
        env: process.env,
      });
      return;
    }

    if (target === 'orca') {
      const bridgePortRaw = getFlag(opts, '--bridge-port', undefined);
      const bridgePortOverride = bridgePortRaw ? Number.parseInt(bridgePortRaw, 10) : undefined;
      const preferredModel = getFlag(opts, '--model', undefined);
      const withCodexBridge = !opts.includes('--no-codex-bridge');
      const noLaunch = opts.includes('--no-launch');
      const uninstall = opts.includes('--uninstall');
      const purge = opts.includes('--purge');
      await runSetupOrca({
        gatewayUrl,
        portOverride,
        bridgePortOverride,
        preferredModel,
        withCodexBridge,
        noLaunch,
        skipInstall,
        uninstall,
        purge,
        cliPath: THIS_FILE,
        env: process.env,
      });
      return;
    }

    throw new Error('Usage: aegis setup <pi|codex|orca> [--gateway <url>] [--port 4318] [--skip-install]');
  }

  if (cmd === 'use') {
    const mode = rest[0];
    if (!mode || !['work', 'personal', 'restore'].includes(mode)) {
      throw new Error('Usage: aegis use <work|personal|restore>');
    }
    const next = switchProfileMode(mode, paths);
    process.stdout.write(`Switched AI tool profiles to mode: ${next.mode}\n`);
    return;
  }

  if (cmd === 'run') {
    const sep = rest.indexOf('--');
    if (sep === -1 || sep === rest.length - 1) {
      throw new Error('Usage: aegis run --zone <work|personal> [--byok] -- <command...>');
    }
    const opts = rest.slice(0, sep);
    const cmdParts = rest.slice(sep + 1);
    const zone = getFlag(opts, '--zone', '');
    const byok = opts.includes('--byok');
    const childEnv = buildRunEnv({
      zone,
      byok,
      cwd: process.cwd(),
      aegisHome: paths.aegisHome,
      personalDir: paths.personalDir,
      daemonPort: paths.daemonPort,
      baseEnv: process.env,
    });
    const child = spawn(cmdParts[0], cmdParts.slice(1), {
      stdio: 'inherit',
      env: childEnv,
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (signal) process.exitCode = 1;
        else process.exitCode = code ?? 0;
        resolve();
      });
    });
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run "aegis help" for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err?.message || String(err)}\n`);
  process.exit(1);
});
