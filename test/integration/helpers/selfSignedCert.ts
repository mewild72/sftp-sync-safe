/**
 * A throwaway self-signed TLS certificate for the FTPS test server, made at test time with node:crypto only.
 * Node can make keys and sign, but not build certificates, so this writes the few DER structures by hand
 * (X.509 v3, ECDSA P-256 with SHA-256, CN = 127.0.0.1, valid for one day). For tests only.
 */
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';

/** Minimal DER writer: just the types an X.509 certificate needs. */
class Der {
  static tlv(tag: number, body: Buffer): Buffer {
    const n = body.length;
    let len: Buffer;
    if (n < 0x80) len = Buffer.from([n]);
    else {
      const bytes: number[] = [];
      for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
      len = Buffer.from([0x80 | bytes.length, ...bytes]);
    }
    return Buffer.concat([Buffer.from([tag]), len, body]);
  }

  static seq(...items: Buffer[]): Buffer { return Der.tlv(0x30, Buffer.concat(items)); }
  static set(...items: Buffer[]): Buffer { return Der.tlv(0x31, Buffer.concat(items)); }
  static utf8(s: string): Buffer { return Der.tlv(0x0c, Buffer.from(s, 'utf8')); }
  static explicit(n: number, body: Buffer): Buffer { return Der.tlv(0xa0 + n, body); }
  static bitString(b: Buffer): Buffer { return Der.tlv(0x03, Buffer.concat([Buffer.from([0]), b])); }
  static octets(b: Buffer): Buffer { return Der.tlv(0x04, b); }

  static int(b: Buffer): Buffer {
    let v = b;
    while (v.length > 1 && v[0] === 0 && v[1] < 0x80) v = v.subarray(1);
    if (v[0] >= 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return Der.tlv(0x02, v);
  }

  static oid(dotted: string): Buffer {
    const parts = dotted.split('.').map(Number);
    const out = [parts[0] * 40 + parts[1]];
    for (const p of parts.slice(2)) {
      const chunk: number[] = [p & 0x7f];
      for (let v = p >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
      out.push(...chunk);
    }
    return Der.tlv(0x06, Buffer.from(out));
  }

  /** UTCTime, YYMMDDHHMMSSZ (fine until 2049). */
  static time(d: Date): Buffer {
    const p = (n: number) => String(n).padStart(2, '0');
    const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
    return Der.tlv(0x17, Buffer.from(s, 'ascii'));
  }
}

export interface TestCert {
  /** PEM certificate. */
  cert: string;
  /** PEM private key (PKCS#8). */
  key: string;
}

/** A new self-signed certificate for 127.0.0.1. */
export function makeSelfSignedCert(commonName = '127.0.0.1'): TestCert {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsaSha256 = Der.seq(Der.oid('1.2.840.10045.4.3.2'));
  const name = Der.seq(Der.set(Der.seq(Der.oid('2.5.4.3'), Der.utf8(commonName))));
  const now = Date.now();
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  // subjectAltName = IP 127.0.0.1 (tag [7] implicit, 4 bytes).
  const san = Der.seq(Der.oid('2.5.29.17'), Der.octets(Der.seq(Der.tlv(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = Der.seq(
    Der.explicit(0, Der.int(Buffer.from([2]))),
    Der.int(randomBytes(8)),
    ecdsaSha256,
    name,
    Der.seq(Der.time(new Date(now - 60_000)), Der.time(new Date(now + 86_400_000))),
    name,
    spki,
    Der.explicit(3, Der.seq(san)),
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = Der.seq(tbs, ecdsaSha256, Der.bitString(signature));
  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n?$/, '\n')}-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  // Fail here, not deep inside a TLS handshake, if the encoding is ever wrong.
  const x = new X509Certificate(cert);
  if (!x.verify(publicKey)) throw new Error('self-signed test certificate does not verify');
  return { cert, key };
}
