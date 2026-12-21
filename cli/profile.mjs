// Dual-zone profile manager (~/.aegis/profiles/{work,personal}/{claude,codex,gemini}).
// Supports zero-invasive `aegis run` and single-config-file symlink `aegis use work|personal|restore`
// so sibling runtime directories (~/.claude/projects, ~/.codex/sessions, ~/.gemini/antigravity) are never touched.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir } from './daemon.mjs';
import { SCRUBBED_SECRET_ENV_KEYS } from './utils.mjs';

export const TOOL_SPECS = [
  { name: 'claude', dotDir: '.claude', configFile: 'settings.json' },
  { name: 'codex', dotDir: '.codex', configFile: 'config.toml' },
  { name: 'gemini', dotDir: '.gemini', configFile: 'settings.json' },
];

const SCRUBBED_ENV_KEYS = [
  ...SCRUBBED_SECRET_ENV_KEYS,
  'OPENAI_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
];

export function resolvePaths(env = process.env) {
  const homeDir = env.HOME || os.homedir();
  const aegisHome = env.AEGIS_HOME || path.join(homeDir, '.aegis');
  const personalDir = env.AEGIS_PERSONAL_DIR || path.join(homeDir, 'Personal');
  const daemonPort = Number.parseInt(String(env.AEGIS_DAEMON_PORT || '4318'), 10) || 4318;
  return { homeDir, aegisHome, personalDir, daemonPort };
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function ensureCodexFileStore(configPath) {
  const line = 'cli_auth_credentials_store = "file"';
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, `${line}\n`, { mode: 0o600 });
    return;
  }
  const existing = fs.readFileSync(configPath, 'utf8');
  if (/^\s*cli_auth_credentials_store\s*=/m.test(existing)) {
    const updated = existing.replace(
      /^\s*cli_auth_credentials_store\s*=.*$/m,
      line,
    );
    if (updated !== existing) {
      fs.writeFileSync(configPath, updated, { mode: 0o600 });
    }
    return;
  }
  fs.writeFileSync(configPath, `${line}\n${existing}`, { mode: 0o600 });
}

function isManagedSymlink(targetPath, aegisHome) {
  const st = lstatOrNull(targetPath);
  if (!st || !st.isSymbolicLink()) return false;
  const target = fs.readlinkSync(targetPath);
  const absTarget = path.resolve(path.dirname(targetPath), target);
  const profilesRoot = path.join(aegisHome, 'profiles');
  return isPathInsideDir(absTarget, profilesRoot);
}

function copyFileSecure(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const data = fs.readFileSync(src);
  const tmp = `${dest}.aegis-tmp.${process.pid}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, dest);
}

function atomicSymlink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const tmpLink = `${linkPath}.aegis-tmp.${process.pid}`;
  try {
    fs.unlinkSync(tmpLink);
  } catch {
    // Ignore if absent.
  }
  fs.symlinkSync(target, tmpLink);
  fs.renameSync(tmpLink, linkPath);
}

function stateFilePath(aegisHome) {
  return path.join(aegisHome, 'state.json');
}

export function readState(aegisHome) {
  const file = stateFilePath(aegisHome);
  if (!fs.existsSync(file)) return { mode: 'unmanaged' };
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { mode: 'unmanaged' };
  }
}

function writeState(aegisHome, next) {
  fs.mkdirSync(aegisHome, { recursive: true, mode: 0o700 });
  const file = stateFilePath(aegisHome);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJsonObjectOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const RAW_SECRET_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'AEGIS_JWT_SIGNING_KEY',
  'GOOGLE_CLIENT_SECRET',
  'AEGIS_REFRESH_TOKEN',
  'AEGIS_KEYCHAIN_SANDBOX_KEY',
]);

function stripSecretEnvMap(rawEnv) {
  const out = {};
  if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)) {
    for (const [k, v] of Object.entries(rawEnv)) {
      if (!RAW_SECRET_ENV_KEYS.has(k)) out[k] = v;
    }
  }
  return out;
}

function buildMergedCodexWorkToml(personalPath, origin) {
  const headerLines = [
    'cli_auth_credentials_store = "file"',
    `openai_base_url = "${origin}/zone/work/openai/v1"`,
  ];
  if (!fs.existsSync(personalPath)) {
    return `${headerLines.join('\n')}\n`;
  }
  const lines = fs.readFileSync(personalPath, 'utf8').split('\n');
  const firstSectionIdx = lines.findIndex((l) => /^\s*\[/.test(l));
  const preamble = firstSectionIdx === -1 ? lines : lines.slice(0, firstSectionIdx);
  const rest = firstSectionIdx === -1 ? [] : lines.slice(firstSectionIdx);
  const filteredPreamble = preamble.filter(
    (l) => !/^\s*(cli_auth_credentials_store|openai_base_url)\s*=/.test(l),
  );
  // Trim trailing blank lines in preamble before rejoining cleanly.
  while (filteredPreamble.length > 0 && filteredPreamble[filteredPreamble.length - 1] === '') {
    filteredPreamble.pop();
  }
  const out = [...headerLines, ...filteredPreamble];
  if (rest.length > 0) out.push('', ...rest);
  let text = out.join('\n');
  if (!text.endsWith('\n')) text += '\n';
  return text;
}

export function mergeWorkConfigs({ aegisHome, daemonPort }) {
  const workBase = path.join(aegisHome, 'profiles', 'work');
  const personalBase = path.join(aegisHome, 'profiles', 'personal');
  const origin = `http://127.0.0.1:${daemonPort}`;

  // Work Claude settings.json preserves theme/hooks/statusLine while injecting placeholder env.
  const persClaude = readJsonObjectOrEmpty(path.join(personalBase, 'claude', 'settings.json'));
  const workClaude = {
    ...persClaude,
    env: {
      ...stripSecretEnvMap(persClaude.env),
      ANTHROPIC_BASE_URL: `${origin}/zone/work/anthropic`,
      ANTHROPIC_AUTH_TOKEN: 'aegis-work-local',
      AEGIS_ZONE: 'work',
    },
  };
  fs.writeFileSync(
    path.join(workBase, 'claude', 'settings.json'),
    JSON.stringify(workClaude, null, 2) + '\n',
    { mode: 0o600 },
  );

  // Work Codex config.toml preserves plugins/mcp_servers/projects/hooks while overriding top-level base URL.
  const workCodex = buildMergedCodexWorkToml(
    path.join(personalBase, 'codex', 'config.toml'),
    origin,
  );
  fs.writeFileSync(path.join(workBase, 'codex', 'config.toml'), workCodex, { mode: 0o600 });

  // Work Gemini settings.json preserves user keys while injecting Aegis work block.
  const persGemini = readJsonObjectOrEmpty(path.join(personalBase, 'gemini', 'settings.json'));
  const workGemini = {
    ...persGemini,
    ...(persGemini.env && typeof persGemini.env === 'object'
      ? { env: stripSecretEnvMap(persGemini.env) }
      : {}),
    aegis: {
      zone: 'work',
      baseUrl: `${origin}/zone/work/gemini`,
      apiKeyPlaceholder: 'aegis-work-local',
    },
  };
  fs.writeFileSync(
    path.join(workBase, 'gemini', 'settings.json'),
    JSON.stringify(workGemini, null, 2) + '\n',
    { mode: 0o600 },
  );
}

function classifyBaseUrl(url) {
  if (typeof url !== 'string' || !url) return 'direct-subscription';
  if (url.includes('/zone/work/')) return 'aegis-work';
  if (url.includes('/zone/personal/')) return 'aegis-personal-byok';
  return 'direct-subscription';
}

export function inspectToolRouting({ homeDir }) {
  const claudeCfg = readJsonObjectOrEmpty(path.join(homeDir, '.claude', 'settings.json'));
  const claudeBase =
    claudeCfg.env && typeof claudeCfg.env === 'object' ? claudeCfg.env.ANTHROPIC_BASE_URL : '';

  let codexBase = '';
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  if (fs.existsSync(codexPath)) {
    try {
      const lines = fs.readFileSync(codexPath, 'utf8').split('\n');
      for (const line of lines) {
        if (/^\s*\[/.test(line)) break;
        const m = line.match(/^\s*openai_base_url\s*=\s*["']([^"']+)["']/);
        if (m) {
          codexBase = m[1];
          break;
        }
      }
    } catch {
      codexBase = '';
    }
  }

  const geminiCfg = readJsonObjectOrEmpty(path.join(homeDir, '.gemini', 'settings.json'));
  const geminiBase =
    (geminiCfg.aegis && typeof geminiCfg.aegis === 'object' ? geminiCfg.aegis.baseUrl : '') ||
    (geminiCfg.env && typeof geminiCfg.env === 'object' ? geminiCfg.env.GOOGLE_GEMINI_BASE_URL : '');

  const piModelsCfg = readJsonObjectOrEmpty(path.join(homeDir, '.pi', 'agent', 'models.json'));
  const piSettingsCfg = readJsonObjectOrEmpty(path.join(homeDir, '.pi', 'agent', 'settings.json'));
  const piProviders =
    piModelsCfg.providers && typeof piModelsCfg.providers === 'object' ? piModelsCfg.providers : {};
  const piDefaultProvider =
    typeof piSettingsCfg.defaultProvider === 'string' ? piSettingsCfg.defaultProvider : '';
  const piBase =
    (piDefaultProvider && piProviders[piDefaultProvider]?.baseUrl) ||
    piProviders['aegis-gemini']?.baseUrl ||
    piProviders.google?.baseUrl ||
    '';

  return {
    claude: classifyBaseUrl(claudeBase),
    codex: classifyBaseUrl(codexBase),
    gemini: classifyBaseUrl(geminiBase),
    pi: classifyBaseUrl(piBase),
  };
}

export function ensureProfilesInitialized({ aegisHome, daemonPort }) {
  const workBase = path.join(aegisHome, 'profiles', 'work');
  const personalBase = path.join(aegisHome, 'profiles', 'personal');

  for (const tool of TOOL_SPECS) {
    fs.mkdirSync(path.join(workBase, tool.name), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(personalBase, tool.name), { recursive: true, mode: 0o700 });
  }

  // Personal Codex uses file credential store to avoid macOS Keychain collision.
  ensureCodexFileStore(path.join(personalBase, 'codex', 'config.toml'));
  const persClaudeCfg = path.join(personalBase, 'claude', 'settings.json');
  if (!fs.existsSync(persClaudeCfg)) {
    fs.writeFileSync(persClaudeCfg, '{}\n', { mode: 0o600 });
  }
  const persGeminiCfg = path.join(personalBase, 'gemini', 'settings.json');
  if (!fs.existsSync(persGeminiCfg)) {
    fs.writeFileSync(persGeminiCfg, '{}\n', { mode: 0o600 });
  }

  mergeWorkConfigs({ aegisHome, daemonPort });
}

export function switchProfileMode(mode, { homeDir, aegisHome, daemonPort }) {
  if (!['work', 'personal', 'restore'].includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected: work | personal | restore`);
  }

  const state = readState(aegisHome);
  const hadOriginal = { ...(state.hadOriginal || {}) };

  if (mode === 'restore') {
    const backupDir = typeof state.backupDir === 'string' ? state.backupDir : null;
    for (const tool of TOOL_SPECS) {
      const homeConfigPath = path.join(homeDir, tool.dotDir, tool.configFile);
      if (!isManagedSymlink(homeConfigPath, aegisHome)) continue;
      fs.unlinkSync(homeConfigPath);

      const backupSrc = backupDir ? path.join(backupDir, tool.dotDir, tool.configFile) : null;
      if (backupSrc && fs.existsSync(backupSrc)) {
        copyFileSecure(backupSrc, homeConfigPath);
      } else if (hadOriginal[tool.name] === false) {
        // Leave absent to restore exact pre-switch state.
      }
    }
    const nextState = {
      ...state,
      mode: 'unmanaged',
      hadOriginal,
      daemonPort,
      updatedAt: new Date().toISOString(),
    };
    writeState(aegisHome, nextState);
    return nextState;
  }

  ensureProfilesInitialized({ aegisHome, daemonPort });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  let backupDir = typeof state.backupDir === 'string' ? state.backupDir : null;

  for (const tool of TOOL_SPECS) {
    const parentDir = path.join(homeDir, tool.dotDir);
    const homeConfigPath = path.join(parentDir, tool.configFile);
    const st = lstatOrNull(homeConfigPath);

    if (!isManagedSymlink(homeConfigPath, aegisHome)) {
      if (st) {
        if (!st.isFile()) {
          throw new Error(`Refusing to replace non-regular file: ${homeConfigPath}`);
        }
        hadOriginal[tool.name] = true;
        if (!backupDir) {
          backupDir = path.join(aegisHome, 'backups', ts);
        }
        const backupTarget = path.join(backupDir, tool.dotDir, tool.configFile);
        const personalTarget = path.join(aegisHome, 'profiles', 'personal', tool.name, tool.configFile);
        // Copy single config file to backup and personal profile before replacing with symlink.
        copyFileSecure(homeConfigPath, backupTarget);
        copyFileSecure(homeConfigPath, personalTarget);
        if (tool.name === 'codex') {
          ensureCodexFileStore(personalTarget);
        }
      } else if (!Object.prototype.hasOwnProperty.call(hadOriginal, tool.name)) {
        hadOriginal[tool.name] = false;
      }
    }

    fs.mkdirSync(parentDir, { recursive: true });
    if (mode === 'work') {
      // Rebuild merged work configs after personal copy is up to date (preserves theme/hooks/plugins).
      mergeWorkConfigs({ aegisHome, daemonPort });
    }
    const desiredTarget = path.join(aegisHome, 'profiles', mode, tool.name, tool.configFile);
    atomicSymlink(desiredTarget, homeConfigPath);
  }

  const nextState = {
    mode,
    backupDir,
    hadOriginal,
    daemonPort,
    updatedAt: new Date().toISOString(),
  };
  writeState(aegisHome, nextState);
  return nextState;
}

export function buildRunEnv({
  zone,
  byok = false,
  cwd,
  aegisHome,
  personalDir,
  daemonPort,
  baseEnv = process.env,
}) {
  if (zone !== 'work' && zone !== 'personal') {
    throw new Error(`Invalid zone "${zone}". Expected: work | personal`);
  }
  if (zone === 'work' && isPathInsideDir(cwd, personalDir)) {
    const err = new Error(
      `Refusing to run in --zone work inside personal directory (${personalDir})`,
    );
    err.code = 'zone_boundary_violation';
    throw err;
  }

  ensureProfilesInitialized({ aegisHome, daemonPort });

  const childEnv = { ...baseEnv };
  for (const key of SCRUBBED_ENV_KEYS) {
    delete childEnv[key];
  }

  const profileRoot = path.join(aegisHome, 'profiles', zone);
  childEnv.AEGIS_ZONE = zone;
  childEnv.AEGIS_CWD = cwd;
  childEnv.CLAUDE_CONFIG_DIR = path.join(profileRoot, 'claude');
  childEnv.CODEX_HOME = path.join(profileRoot, 'codex');
  childEnv.GEMINI_CLI_HOME = path.join(profileRoot, 'gemini');

  const origin = `http://127.0.0.1:${daemonPort}`;
  if (zone === 'work') {
    childEnv.GOOGLE_GEMINI_BASE_URL = `${origin}/zone/work/gemini`;
    childEnv.ANTHROPIC_BASE_URL = `${origin}/zone/work/anthropic`;
    childEnv.OPENAI_BASE_URL = `${origin}/zone/work/openai/v1`;
    childEnv.GEMINI_API_KEY = 'aegis-work-local';
    childEnv.ANTHROPIC_AUTH_TOKEN = 'aegis-work-local';
    childEnv.OPENAI_API_KEY = 'aegis-work-local';
    childEnv.AEGIS_WORK_PLACEHOLDER = 'aegis-work-local';
  } else if (byok) {
    childEnv.GOOGLE_GEMINI_BASE_URL = `${origin}/zone/personal/gemini`;
    childEnv.ANTHROPIC_BASE_URL = `${origin}/zone/personal/anthropic`;
    childEnv.OPENAI_BASE_URL = `${origin}/zone/personal/openai/v1`;
    childEnv.GEMINI_API_KEY = 'aegis-personal-local';
    childEnv.ANTHROPIC_AUTH_TOKEN = 'aegis-personal-local';
    childEnv.OPENAI_API_KEY = 'aegis-personal-local';
  }

  return childEnv;
}
