import { describe, expect, it } from "vitest";

import { trimTrailingSlashes } from "../src/index.ts";

describe("trimTrailingSlashes", () => {
  interface Case {
    name: string;
    url: string;
    expected: string;
  }
  const CASES: Case[] = [
    {
      name: "keeps a URL with no trailing slash",
      url: "http://127.0.0.1:8090",
      expected: "http://127.0.0.1:8090",
    },
    {
      name: "drops one trailing slash",
      url: "http://127.0.0.1:8090/",
      expected: "http://127.0.0.1:8090",
    },
    {
      name: "drops several trailing slashes",
      url: "https://nile.trongrid.io/api///",
      expected: "https://nile.trongrid.io/api",
    },
    { name: "keeps slashes inside the URL", url: "http://host//a/b", expected: "http://host//a/b" },
    { name: "empties a string of slashes alone", url: "////", expected: "" },
    { name: "keeps the empty string", url: "", expected: "" },
  ];

  it.each(CASES)("$name", ({ url, expected }) => {
    expect(trimTrailingSlashes(url)).toBe(expected);
  });

  it("trims a long run of slashes", () => {
    expect(trimTrailingSlashes(`x${"/".repeat(100_000)}`)).toBe("x");
  });
});
