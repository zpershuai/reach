import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";

const utf8 = new TextEncoder();
export async function sealCredential(recipient: string, context: string, secret: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(recipient) || context.length > 4096 || secret.length > 4096)
    throw new Error("INVALID_INPUT");
  const bytes = utf8.encode(secret);
  try {
    if (!bytes.length || bytes.length > 4096) throw new Error("INVALID_INPUT");
    const suite = new CipherSuite({
      kem: new DhkemX25519HkdfSha256(),
      kdf: new HkdfSha256(),
      aead: new Aes256Gcm(),
    });
    const publicKey = await suite.kem.deserializePublicKey(
      Uint8Array.from(recipient.match(/../g)!, (pair) => parseInt(pair, 16)).buffer,
    );
    const { enc, ct } = await suite.seal(
      { recipientPublicKey: publicKey, info: utf8.encode("reach-vault-v1") },
      bytes,
      utf8.encode(context),
    );
    return [...new Uint8Array(enc), ...new Uint8Array(ct)].map((n) => n.toString(16).padStart(2, "0")).join("");
  } finally {
    bytes.fill(0);
  }
}
