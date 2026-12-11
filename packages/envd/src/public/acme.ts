/**
 * The connector's certificate for its pixie.ai names (design §9.5): ACME DNS-01 with Let's Encrypt, through
 * acme-client. The control plane writes the `_acme-challenge` record in Pixie's zone for the connector's own name only;
 * the key and certificate stay with the connector. A certificate is renewed when 30 days or fewer remain.
 */
import * as acme from "acme-client";

const DAY = 86_400_000;

/** Whether the certificate needs getting or renewing now. */
export function renewDue(cert: { notAfter: number } | null, now: number): boolean {
  return !cert || cert.notAfter - now <= 30 * DAY;
}

export interface CertificateStore {
  load(): Promise<{ key: string; cert: string } | null>;
  save(pair: { key: string; cert: string }): Promise<void>;
}

export interface AcmeOptions {
  /** `*.<connector id>.<pixie domain>`. */
  name: string;
  store: CertificateStore;
  /** Sets the `_acme-challenge` TXT value for the name, or clears it with null, through the control plane. */
  challenge(value: string | null): Promise<void>;
  /** Let's Encrypt's production directory unless a test names its staging one. */
  directoryUrl?: string;
  email?: string;
  now?: () => number;
}

/** The current certificate's expiry, read from its PEM. */
export function notAfter(certPem: string): number {
  return acme.crypto.readCertificateInfo(certPem).notAfter.getTime();
}

/** Gets a certificate when none is stored or the stored one is due, and saves it; returns whether it changed. */
export async function ensureCertificate(o: AcmeOptions): Promise<boolean> {
  const now = (o.now ?? Date.now)();
  const have = await o.store.load();
  if (!renewDue(have ? { notAfter: notAfter(have.cert) } : null, now)) return false;
  const client = new acme.Client({ directoryUrl: o.directoryUrl ?? acme.directory.letsencrypt.production, accountKey: await acme.crypto.createPrivateKey() });
  const [key, csr] = await acme.crypto.createCsr({ altNames: [o.name] });
  const cert = await client.auto({
    csr, ...(o.email ? { email: o.email } : {}), termsOfServiceAgreed: true, challengePriority: ["dns-01"],
    challengeCreateFn: async (_authz, _challenge, keyAuthorization) => o.challenge(keyAuthorization),
    challengeRemoveFn: async () => o.challenge(null),
  });
  await o.store.save({ key: key.toString(), cert });
  return true;
}
