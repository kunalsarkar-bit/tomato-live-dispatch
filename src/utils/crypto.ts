import crypto from 'node:crypto';

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function canonicalJsonHash(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export interface ParsedWebhookSignature {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(headerValue: string): ParsedWebhookSignature | null {
  if (!headerValue || typeof headerValue !== 'string') return null;

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key === 't') {
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (key === 'v1' && /^[a-fA-F0-9]{64}$/.test(val)) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export function signWebhookPayload(secret: string, timestampSec: number, rawBody: string | Buffer): string {
  const payload = Buffer.isBuffer(rawBody)
    ? Buffer.concat([Buffer.from(`${timestampSec}.`, 'utf8'), rawBody])
    : Buffer.from(`${timestampSec}.${rawBody}`, 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

export function verifyWebhookSignature(params: {
  secret: string;
  headerValue: string | undefined;
  rawBody: Buffer | string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): { valid: true; timestamp: number } | { valid: false; reason: string } {
  const { secret, headerValue, rawBody, toleranceSeconds, nowSeconds = Math.floor(Date.now() / 1000) } =
    params;

  if (!headerValue) {
    return { valid: false, reason: 'Missing X-Signature header' };
  }

  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) {
    return { valid: false, reason: 'Malformed X-Signature header' };
  }

  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'Webhook signature timestamp outside tolerance window' };
  }

  const signedPayload = Buffer.isBuffer(rawBody)
    ? Buffer.concat([Buffer.from(`${parsed.timestamp}.`, 'utf8'), rawBody])
    : Buffer.from(`${parsed.timestamp}.${rawBody}`, 'utf8');

  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sig of parsed.signatures) {
    const candidateBuf = Buffer.from(sig, 'hex');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true, timestamp: parsed.timestamp };
    }
  }

  return { valid: false, reason: 'HMAC signature verification failed' };
}
