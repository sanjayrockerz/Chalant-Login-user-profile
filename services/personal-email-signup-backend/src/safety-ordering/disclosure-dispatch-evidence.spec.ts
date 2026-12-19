import { generateKeyPairSync } from "node:crypto";
import * as jwt from "jsonwebtoken";

import { AuthSafetyPrismaService } from "../../prisma/prisma.module";
import { SafetyOrderingService } from "./safety-ordering.service";

describe("versioned DISCLOSURE completion evidence", () => {
  it("certifies a timely initiation after expiry and rejects an initiation at expiry", () => {
    const original = process.env.AUTH_DISCLOSURE_PERMIT_PRIVATE_KEY;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.AUTH_DISCLOSURE_PERMIT_PRIVATE_KEY = privateKey
      .export({
        type: "pkcs8",
        format: "pem",
      })
      .toString();
    try {
      const service = new SafetyOrderingService(
        {} as AuthSafetyPrismaService,
      ) as unknown as {
        validDisclosureDispatchEvidence(
          receipt: Record<string, unknown>,
        ): boolean;
      };
      const validate = (receipt: Record<string, unknown>) =>
        service.validDisclosureDispatchEvidence(receipt);
      const iat = 1_700_000_000;
      const operationId = "00000000-0000-4000-8000-000000000001";
      const permitId = "b".repeat(64);
      const requestHash = "a".repeat(64);
      const dispatchProof = jwt.sign(
        { operationId, requestHash, permitId, iat },
        privateKey,
        {
          algorithm: "RS256",
          issuer: "chalant-auth-safety-ordering",
          audience: "chat-disclosure-receipt",
          expiresIn: 30,
        },
      );
      const receipt = {
        receiptVersion: 2,
        operationId,
        requestHash,
        permitId,
        dispatchProof,
        dispatchStartedAt: new Date((iat + 30) * 1000 - 1).toISOString(),
        occurredAt: new Date((iat + 31) * 1000).toISOString(),
      };
      expect(validate(receipt)).toBe(true);
      expect(
        validate({
          ...receipt,
          dispatchStartedAt: new Date((iat + 30) * 1000).toISOString(),
        }),
      ).toBe(false);
      expect(validate({ ...receipt, operationId: "wrong" })).toBe(false);
      expect(validate({ ...receipt, receiptVersion: undefined })).toBe(false);
      expect(
        validate({
          ...receipt,
          occurredAt: new Date(iat * 1000).toISOString(),
        }),
      ).toBe(true);
      expect(validate({ occurredAt: receipt.occurredAt })).toBe(true);
    } finally {
      if (original === undefined)
        delete process.env.AUTH_DISCLOSURE_PERMIT_PRIVATE_KEY;
      else process.env.AUTH_DISCLOSURE_PERMIT_PRIVATE_KEY = original;
    }
  });
});
