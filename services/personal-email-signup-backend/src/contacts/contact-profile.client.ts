import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { ContactSuggestionDto } from "./dto/contacts.dto";

type Display = { displayName: string; avatarUrl: string | null };

@Injectable()
export class ContactProfileClient {
  // Call only after committing the discovery transaction. Never send hashes,
  // phone numbers, or a caller-provided actor to Profile.
  async visible(
    viewer: string,
    authorization: string,
    candidates: ContactSuggestionDto[],
  ): Promise<ContactSuggestionDto[]> {
    if (!candidates.length) return [];
    try {
      const token = /^Bearer (\S+)$/.exec(authorization)?.[1];
      const key = process.env.CONTACT_PROFILE_PRIVATE_KEY?.replace(
        /\\n/g,
        "\n",
      );
      const origin = process.env.CONTACT_PROFILE_ORIGIN;
      if (!token || !key || !origin) throw new Error();
      const url = new URL(origin);
      const local =
        process.env.NODE_ENV === "test" &&
        /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
      if (origin !== url.origin || (url.protocol !== "https:" && !local))
        throw new Error();
      const subjects = [...new Set(candidates.map((c) => c.user_id))];
      const visible = new Map<string, Display>();
      const signal = AbortSignal.timeout(3000);
      for (let i = 0; i < subjects.length; i += 100) {
        const batch = subjects.slice(i, i + 100);
        const signed = jwt.sign(
          { act: viewer, act_sub: viewer, scope: ["profiles:display:read"] },
          key,
          {
            algorithm: "RS256",
            issuer: "chalant-service-auth",
            subject: "auth-contacts",
            audience: "user-profile-social",
            expiresIn: 30,
            jwtid: randomUUID(),
          },
        );
        const response = await fetch(
          origin + "/api/v1/internal/profiles/batch",
          {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              Authorization: "Bearer " + signed,
              "x-chalant-user-token": token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ subjects: batch }),
          },
        );
        if (response.status !== 200) throw new Error();
        const { profiles } = (await response.json()) as { profiles?: unknown };
        const pending = new Set(batch);
        if (!Array.isArray(profiles) || profiles.length !== batch.length)
          throw new Error();
        for (const { subject, profile } of profiles) {
          if (!pending.delete(subject)) throw new Error();
          if (profile === null) continue;
          if (
            typeof profile.displayName !== "string" ||
            !profile.displayName.trim() ||
            (profile.avatarUrl !== null &&
              typeof profile.avatarUrl !== "string")
          )
            throw new Error();
          visible.set(subject, profile);
        }
      }
      return candidates.flatMap((candidate) => {
        const profile = visible.get(candidate.user_id);
        return profile
          ? [
              {
                ...candidate,
                display_name: profile.displayName,
                profile_picture_url: profile.avatarUrl || undefined,
              },
            ]
          : [];
      });
    } catch {
      throw new ServiceUnavailableException("Profile display unavailable");
    }
  }
}
