// Outbound DLP scanner for /zone/work/* requests.
// Blocks accidental leakage of private keys and cloud/LLM credentials before leaving localhost.
// Never returns or logs the matched secret substring.

const PLACEHOLDERS = ['aegis-work-local', 'aegis-personal-local'];

const DLP_RULES = [
  { rule: 'pem_private_key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { rule: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { rule: 'anthropic_api_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { rule: 'openai_api_key', pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/ },
  { rule: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { rule: 'google_sa_key', pattern: /\bAQ\.[A-Za-z0-9._-]{20,}\b/ },
  { rule: 'aegis_refresh_token', pattern: /\baegis_rt_[A-Za-z0-9_-]{20,}\b/ },
];

export function scanOutboundPayload(buf) {
  if (!buf || buf.length === 0) return { blocked: false };
  let text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  for (const placeholder of PLACEHOLDERS) {
    if (text.includes(placeholder)) {
      text = text.split(placeholder).join('');
    }
  }
  for (const { rule, pattern } of DLP_RULES) {
    if (pattern.test(text)) {
      return { blocked: true, rule };
    }
  }
  return { blocked: false };
}
