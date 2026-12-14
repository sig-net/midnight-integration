import { describe, expect, it } from "vitest";

import { redactUrlToOrigin } from "../src/index.ts";

describe("redactUrlToOrigin", () => {
  interface Case {
    name: string;
    url: string;
    expected: string;
  }
  const CASES: Case[] = [
    {
      name: "drops a Blockfrost project token in the query",
      url: "https://midnight-preprod.blockfrost.io/api/v0?project_id=nightpreprodSecret",
      expected: "https://midnight-preprod.blockfrost.io",
    },
    {
      name: "drops a token in the path",
      url: "https://sepolia.infura.io/v3/pathSecret",
      expected: "https://sepolia.infura.io",
    },
    {
      name: "drops credentials in the userinfo",
      url: "wss://user:passwordSecret@host.example:8443/ws",
      expected: "wss://host.example:8443",
    },
    {
      name: "keeps the port of a local endpoint",
      url: "http://127.0.0.1:8088/api/v4/graphql",
      expected: "http://127.0.0.1:8088",
    },
    {
      name: "hides text that is not a URL",
      url: "not a url nonUrlSecret",
      expected: "<redacted URL>",
    },
    {
      name: "hides a URL whose origin is opaque",
      url: "foo:opaqueSecret",
      expected: "<redacted URL>",
    },
  ];

  it.each(CASES)("$name", ({ url, expected }) => {
    expect(redactUrlToOrigin(url)).toBe(expected);
  });
});
