import { Prisma } from "@prisma/client";

describe("Auth profile storage boundary", () => {
  it("keeps public profile fields out of the generated User model, including mapped columns", () => {
    const user = Prisma.dmmf.datamodel.models.find(
      ({ name }) => name === "User",
    );
    if (!user) throw new Error("Missing Auth User model");

    const retired = new Set([
      "username",
      "normalizedUsername",
      "displayUsername",
      "usernameUpdatedAt",
      "displayName",
      "profileImageUrl",
      "pronouns",
      "onboardingStatus",
      "onboardingCompletedAt",
      "onboarding_status",
      "onboarding_completed_at",
    ]);
    const conflicts = user.fields.filter(
      ({ name, dbName }) =>
        retired.has(name) || (dbName && retired.has(dbName)),
    );
    expect(conflicts.map(({ name }) => name)).toEqual([]);
  });

  it("keeps the retired profile onboarding enum out of Auth", () => {
    const enums = Prisma.dmmf.datamodel.enums;
    expect(enums.map(({ name }) => name)).not.toContain("OnboardingStatus");
  });
});
