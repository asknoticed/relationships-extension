import { describe, it, expect } from "vitest";
import { extractXUser, mergeXProfiles, type XUserFieldMap } from "../x-profile";

const map: XUserFieldMap = {
  accountId: "id_str",
  handle: "screen_name",
  name: "name",
  description: "description",
  location: "location",
  profileImageUrl: "profile_image_url_https",
  followersCount: "followers_count",
  followingCount: "friends_count",
  statusesCount: "statuses_count",
  isVerified: "verified",
  createdAt: "created_at",
};

const user = {
  id_str: "42",
  screen_name: "ada",
  name: "Ada Lovelace",
  description: "Analyst",
  location: "London",
  profile_image_url_https: "https://pbs.twimg.com/profile_images/1/a_normal.jpg",
  followers_count: 1200,
  friends_count: 300,
  statuses_count: 4500,
  verified: false,
  created_at: "Wed Oct 10 20:19:24 +0000 2018",
};

describe("extractXUser", () => {
  it("reads every public profile field the map names", () => {
    expect(extractXUser(user, map)).toEqual({
      accountId: "42",
      handle: "ada",
      name: "Ada Lovelace",
      description: "Analyst",
      location: "London",
      profileImageUrl: "https://pbs.twimg.com/profile_images/1/a_normal.jpg",
      followersCount: 1200,
      followingCount: 300,
      statusesCount: 4500,
      isVerified: false,
      createdAt: "2018-10-10T20:19:24.000Z",
    });
  });

  it("drops a user without a numeric account id", () => {
    expect(extractXUser({ ...user, id_str: "ada" }, map)).toBeNull();
    expect(extractXUser(null, map)).toBeNull();
  });

  it("leaves out empty, malformed and unsafe values instead of sending them", () => {
    const out = extractXUser(
      {
        id_str: "42",
        name: "  ",
        followers_count: -1,
        friends_count: "lots",
        verified: "yes",
        created_at: "not a date",
        profile_image_url_https: "javascript:alert(1)",
      },
      map,
    );
    expect(out).toEqual({ accountId: "42" });
  });

  it("sends a bio or location the person cleared as empty, so noticed clears it too", () => {
    expect(extractXUser({ id_str: "42", description: "", location: "  " }, map)).toEqual({ accountId: "42", description: "", location: "" });
    expect(extractXUser({ id_str: "42" }, map)).toEqual({ accountId: "42" });
  });

  it("caps long text so one profile cannot bloat the scan", () => {
    const out = extractXUser({ id_str: "42", description: "x".repeat(5_000) }, map);
    expect(out?.description?.length).toBe(1_000);
  });
});

describe("mergeXProfiles", () => {
  it("keeps one profile per account, filling gaps from later observations", () => {
    expect(
      mergeXProfiles([
        [{ accountId: "1", name: "Ann" }],
        [{ accountId: "1", location: "Lisbon" }, { accountId: "2", handle: "bo" }],
      ]),
    ).toEqual([
      { accountId: "1", name: "Ann", location: "Lisbon" },
      { accountId: "2", handle: "bo" },
    ]);
  });
});
