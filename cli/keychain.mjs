// Isolated credential store for Aegis CLI & daemon.
// Production (macOS): uses /usr/bin/security -i over stdin so secrets never appear in argv/ps.
// Test sandbox: AES-256-GCM encrypted file when AEGIS_KEYCHAIN_BACKEND=sandbox.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WORK_SERVICE = 'com.aegis.work';
export const WORK_ACCOUNT = 'session';
export const BYOK_SERVICE = 'com.aegis.personal.byok';
export const PROVIDERS = ['gemini', 'openai', 'anthropic'];

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeIdentifier(value, label) {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid keychain ${label}`);
  }
}

function assertProvider(provider) {
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`Unsupported provider "${provider}". Expected one of: ${PROVIDERS.join(', ')}`);
  }
}

function decodeStoredJson(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'));
  } catch {
    if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
      const ascii = Buffer.from(trimmed, 'hex').toString('ascii');
      return JSON.parse(Buffer.from(ascii, 'base64url').toString('utf8'));
    }
    throw new Error('Failed to decode keychain payload');
  }
}

function createSandboxBackend(env) {
  const filePath = (env.AEGIS_KEYCHAIN_FILE ?? '').trim();
  const rawKey = (env.AEGIS_KEYCHAIN_SANDBOX_KEY ?? '').trim();
  if (!filePath || rawKey.length < 16) {
    throw new Error('Sandbox keychain requires AEGIS_KEYCHAIN_FILE and AEGIS_KEYCHAIN_SANDBOX_KEY (>=16 chars)');
  }
  const key = crypto.createHash('sha256').update(rawKey).digest();

  function loadMap() {
    if (!fs.existsSync(filePath)) return {};
    const envelope = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const iv = Buffer.from(envelope.iv, 'base64url');
    const tag = Buffer.from(envelope.tag, 'base64url');
    const data = Buffer.from(envelope.data, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
  }

  function saveMap(map) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(map), 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const payload = JSON.stringify({
      v: 1,
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      data: encrypted.toString('base64url'),
    });
    const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  const slotKey = (service, account) => `${service}\0${account}`;

  return {
    backendName: 'sandbox-aes256gcm',
    get(service, account) {
      assertSafeIdentifier(service, 'service');
      assertSafeIdentifier(account, 'account');
      const map = loadMap();
      const entry = map[slotKey(service, account)];
      return entry === undefined ? null : entry;
    },
    set(service, account, value) {
      assertSafeIdentifier(service, 'service');
      assertSafeIdentifier(account, 'account');
      const map = loadMap();
      map[slotKey(service, account)] = value;
      saveMap(map);
    },
    delete(service, account) {
      assertSafeIdentifier(service, 'service');
      assertSafeIdentifier(account, 'account');
      const map = loadMap();
      const k = slotKey(service, account);
      if (Object.prototype.hasOwnProperty.call(map, k)) {
        delete map[k];
        saveMap(map);
      }
    },
  };
}

function createMacOsBackend() {
  if (process.platform !== 'darwin') {
    throw new Error('macOS Keychain backend is only available on darwin');
  }

  return {
    backendName: 'macos-keychain',
    get(service, account) {
      assertSafeIdentifier(service, 'service');
      assertSafeIdentifier(account, 'account');
      try {
        const out = execFileSync(
          '/usr/bin/security',
          ['find-generic-password', '-s', service, '-a', account, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        return decodeStoredJson(out);
      } catch (err) {
        if (err && typeof err === 'object' && err.status === 44) return null;
        throw new Error('Failed to read item from macOS Keychain');
      }
    },
    set(service, account, value) {
      assertSafeIdentifier(service, 'service');
      assertSafeIdentifier(account, 'account');
      const b64 = Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
      const hex = Buffer.from(b64, 'ascii').toString('hex');
      const cmd = `add-generic-password -U -s "${service}" -a "${account}" -X ${hex}\n`;
      try {
        execFileSync('/usr/bin/security', ['-i'], {
          input: cmd,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        throw new Error('Failed to write item to macOS Keychain');
      }
    },
    delete(service, account) {
      assertSafeIdentifier(service, 'service');
      assertSafeIdentifier(account, 'account');
      try {
        execFileSync(
          '/usr/bin/security',
          ['delete-generic-password', '-s', service, '-a', account],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (err) {
        if (err && typeof err === 'object' && err.status === 44) return;
        throw new Error('Failed to delete item from macOS Keychain');
      }
    },
  };
}

export function createKeychain(env = process.env) {
  const backend =
    env.AEGIS_KEYCHAIN_BACKEND === 'sandbox'
      ? createSandboxBackend(env)
      : createMacOsBackend();

  return {
    backendName: backend.backendName,
    getWorkSession() {
      return backend.get(WORK_SERVICE, WORK_ACCOUNT);
    },
    setWorkSession(session) {
      backend.set(WORK_SERVICE, WORK_ACCOUNT, session);
    },
    deleteWorkSession() {
      backend.delete(WORK_SERVICE, WORK_ACCOUNT);
    },
    getByokKey(provider) {
      assertProvider(provider);
      const record = backend.get(BYOK_SERVICE, provider);
      return record && typeof record.apiKey === 'string' && record.apiKey ? record.apiKey : null;
    },
    setByokKey(provider, apiKey) {
      assertProvider(provider);
      const trimmed = String(apiKey ?? '').trim();
      if (!trimmed) throw new Error('API key cannot be empty');
      backend.set(BYOK_SERVICE, provider, { apiKey: trimmed, updatedAt: Date.now() });
    },
    deleteByokKey(provider) {
      assertProvider(provider);
      backend.delete(BYOK_SERVICE, provider);
    },
    listByokProviders() {
      return PROVIDERS.filter((p) => {
        try {
          const rec = backend.get(BYOK_SERVICE, p);
          return Boolean(rec && typeof rec.apiKey === 'string' && rec.apiKey);
        } catch {
          return false;
        }
      });
    },
  };
}
