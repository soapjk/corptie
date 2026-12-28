import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { SignJWT } from "jose";

export const digest = (s: string) => createHash("sha256").update(s).digest("base64url");

export function sender() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  return (url: string, method = "POST", access?: string, iat = Math.floor(Date.now() / 1000)) =>
    new SignJWT({ htu: url, htm: method, ...(access ? { ath: digest(access) } : {}) })
      .setProtectedHeader({ alg: "ES256", typ: "dpop+jwt", jwk: { kty: "EC", crv: "P-256", x: x!, y: y! } })
      .setIssuedAt(iat).setJti(randomUUID()).sign(privateKey);
}
