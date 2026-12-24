import 'reflect-metadata';
import { PemConverter, SubjectAlternativeNameExtension, X509Certificate, X509CertificateGenerator } from '@peculiar/x509';
import { readFileSync, writeFileSync } from 'node:fs';

const DAY_MS = 24 * 3600_000;
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };

export interface Certificate {
  name: string;
  key: string;
  cert: string;
  /** SHA-256 of the whole certificate. A phone that was let in accepts this one and no other. */
  fingerprint: string;
}

/** The same certificate every time, because a new one would shut out every phone that knows the old one. */
export async function certificateFor(name: string, file: string): Promise<Certificate> {
  const kept = read(file);
  if (kept?.name === name) return kept;
  const made = await make(name);
  writeFileSync(file, JSON.stringify(made), { mode: 0o600 });
  return made;
}

function read(file: string): Certificate | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Certificate;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function make(name: string): Promise<Certificate> {
  const keys = await crypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify']);
  const isAddress = /^[\d.]+$|:/.test(name);
  const cert: X509Certificate = await X509CertificateGenerator.createSelfSigned({
    name: [{ CN: ['Paper Aero'] }],
    keys,
    signingAlgorithm: ALGORITHM,
    notBefore: new Date(Date.now() - DAY_MS),
    notAfter: new Date(Date.now() + 20 * 365 * DAY_MS),
    extensions: [new SubjectAlternativeNameExtension([{ type: isAddress ? 'ip' : 'dns', value: name }])],
  });
  return {
    name,
    key: PemConverter.encode(await crypto.subtle.exportKey('pkcs8', keys.privateKey), 'PRIVATE KEY'),
    cert: cert.toString('pem'),
    fingerprint: Buffer.from(await cert.getThumbprint('SHA-256')).toString('hex'),
  };
}
