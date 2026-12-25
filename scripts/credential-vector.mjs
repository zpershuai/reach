// Synthetic test material only. Recreate the interoperability vector with Node Web Crypto.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { sealCredential } from "../packages/gateway-console/src/credential-envelope.ts";
import { binding, signCommand } from "../packages/reach-rpc/src/credential-signing.ts";

const key = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.alloc(32, 7)]),
  format: "der",
  type: "pkcs8",
});
const recipient = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const scope = {
  engineId: "engine-a",
  sessionId: "session-a",
  principalId: "controller",
  policyRevision: 0,
  approverId: 1,
  authorizationId: "ab".repeat(32),
  consumerId: "synthetic",
  revision: "01".repeat(32),
  keyId: createHash("sha256").update(recipient).digest("hex"),
  operation: "login",
  target: "https://login.example.test/",
  expiresAt: 1900000300000,
  challenge: "ef".repeat(32),
  mode: "once",
  useUntil: 1900000060000,
  retainUntil: 0,
};
const payload = await sealCredential(recipient.toString("hex"), binding(scope), "synthetic");
console.log(
  JSON.stringify(
    {
      gatewaySigner: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
      recipient: recipient.toString("hex"),
      command: signCommand(privateKey, "credential.deposit", scope, payload),
    },
    null,
    2,
  ),
);
