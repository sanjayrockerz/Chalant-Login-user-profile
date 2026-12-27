import { generateKeyPairSync } from "node:crypto";
import { ContactProfileClient } from "./contact-profile.client";
import { ContactSuggestionDto } from "./dto/contacts.dto";

describe("ContactProfileClient", () => {
  const original = process.env;
  const client = new ContactProfileClient();
  const rows = [
    { user_id: "target", display_name: "stale", profile_picture_url: "stale" },
  ] as ContactSuggestionDto[];
  const read = () => client.visible("viewer", "Bearer fixture", rows);
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  beforeEach(() => {
    process.env = {
      ...original,
      CONTACT_PROFILE_ORIGIN: "https://profile.invalid",
      CONTACT_PROFILE_PRIVATE_KEY: key,
    };
    jest.spyOn(global, "fetch").mockRejectedValue(new Error("offline"));
  });
  afterEach(() => {
    process.env = original;
    jest.restoreAllMocks();
  });

  it("requires configuration only for nonempty pages", async () => {
    delete process.env.CONTACT_PROFILE_PRIVATE_KEY;
    expect(await client.visible("viewer", "", [])).toEqual([]);
    await expect(read()).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("withholds data when Profile is offline", async () => {
    await expect(read()).rejects.toMatchObject({ status: 503 });
  });
  it.each([
    { profiles: [] },
    { profiles: [{ subject: "other", profile: null }] },
    {
      profiles: [
        { subject: "target", profile: { displayName: "", avatarUrl: null } },
      ],
    },
    {
      profiles: [
        { subject: "target", profile: null },
        { subject: "target", profile: null },
      ],
    },
  ])("rejects incomplete or malformed results %#", async (body) => {
    jest.mocked(fetch).mockResolvedValueOnce(Response.json(body));
    await expect(read()).rejects.toMatchObject({ status: 503 });
  });
  it("sends only subject IDs and clears an obsolete photo", async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({
          profiles: [
            {
              subject: "target",
              profile: { displayName: "Current", avatarUrl: null },
            },
          ],
        }),
      );
    expect(await read()).toEqual([
      {
        user_id: "target",
        display_name: "Current",
        profile_picture_url: undefined,
      },
    ]);
    expect(fetch).toHaveBeenCalledWith(
      "https://profile.invalid/api/v1/internal/profiles/batch",
      expect.objectContaining({
        body: JSON.stringify({ subjects: ["target"] }),
        redirect: "error",
      }),
    );
  });
});
