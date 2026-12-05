import { beforeEach, describe, expect, it } from "vitest";

import {
  b64uEncode,
  buildQueryHandleUrl,
  encodeDest,
  encodeNavHandle,
  setRouteKey,
  setScheme,
} from "../codec";

import { virtualNeverminedParentOrigin } from "../request";

/* The Nevermined parentOrigin= seam (#735, the #112 co= class): the
   embed app (embed.nevermined.app) validates parentOrigin= against a
   per-organization origin allowlist, and page JS builds it from
   window.location.origin (LegacyUnforgeable), so a virtualized page
   names the engine origin and the widget handshake fails. Pass-through
   cases first; the referrer cases pin the route families. */

const ENGINE = "https://lobsterbrowse-beta.onrender.com";

const checkout = (parent: string) =>
  "https://embed.nevermined.app/checkout/order/abc123?parentOrigin=" +
  encodeURIComponent(parent);

const plan = (parent: string) =>
  "https://embed.nevermined.app/checkout/plan/plan-1?parentOrigin=" +
  encodeURIComponent(parent) +
  "&other=1";

const cards = (parent: string) =>
  "https://embed.nevermined.app/cards/setup?parentOrigin=" +
  encodeURIComponent(parent);

const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

const ENC = new TextEncoder();

const PAGE = "https://www.example.com/shop";

describe("virtualNeverminedParentOrigin (#735 nevermined class)", () => {
  beforeEach(() => {
    setScheme("/j/");
    setRouteKey(null);
  });

  it("rewrites a parentOrigin= naming the engine origin to the page origin", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    expect(virtualNeverminedParentOrigin(checkout(ENGINE), ref, ENGINE))
      .toBe(checkout("https://www.example.com"));
  });

  it("rewrites the plan and cards paths, keeping other params", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    expect(virtualNeverminedParentOrigin(plan(ENGINE), ref, ENGINE))
      .toBe(plan("https://www.example.com"));
    expect(virtualNeverminedParentOrigin(cards(ENGINE), ref, ENGINE))
      .toBe(cards("https://www.example.com"));
  });

  it("matches the explicit :443 port form of the engine origin", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    expect(
      virtualNeverminedParentOrigin(checkout("lobsterbrowse-beta.onrender.com:443"), ref, ENGINE),
    ).toBe(checkout("https://www.example.com"));
  });

  it("leaves a parentOrigin= naming a real allowlisted origin alone", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const inUrl = checkout("https://shop.example.com");
    expect(virtualNeverminedParentOrigin(inUrl, ref, ENGINE)).toBe(inUrl);
  });

  it("leaves other hosts, other paths and other params alone", () => {
    setRouteKey(KEY);
    const ref = ENGINE + encodeDest(PAGE);
    const otherHost =
      "https://embed.example.app/checkout/order/x?parentOrigin=" + encodeURIComponent(ENGINE);
    expect(virtualNeverminedParentOrigin(otherHost, ref, ENGINE)).toBe(otherHost);
    const otherPath =
      "https://embed.nevermined.app/checkout?parentOrigin=" + encodeURIComponent(ENGINE);
    expect(virtualNeverminedParentOrigin(otherPath, ref, ENGINE)).toBe(otherPath);
    const otherParam =
      "https://embed.nevermined.app/cards/enroll?origin=" + encodeURIComponent(ENGINE);
    expect(virtualNeverminedParentOrigin(otherParam, ref, ENGINE)).toBe(otherParam);
    const noParam = "https://embed.nevermined.app/cards/delegate";
    expect(virtualNeverminedParentOrigin(noParam, ref, ENGINE)).toBe(noParam);
  });

  it("rewrites through a nav-handle referrer", () => {
    setRouteKey(KEY);
    const token = encodeNavHandle(PAGE)!;
    const ref = ENGINE + "/__zl_navh__/" + token + "/shop";
    expect(virtualNeverminedParentOrigin(checkout(ENGINE), ref, ENGINE))
      .toBe(checkout("https://www.example.com"));
  });

  it("rewrites through a query-shape referrer (Injector default)", () => {
    setRouteKey(KEY);
    const h = buildQueryHandleUrl(PAGE);
    expect(h).not.toBeNull();
    const ref = ENGINE + h;
    expect(virtualNeverminedParentOrigin(checkout(ENGINE), ref, ENGINE))
      .toBe(checkout("https://www.example.com"));
  });

  it("rewrites through a legacy /zl/ referrer (cold-start seam)", () => {
    const ref = ENGINE + "/zl/" + b64uEncode(ENC.encode(PAGE));
    expect(virtualNeverminedParentOrigin(checkout(ENGINE), ref, ENGINE))
      .toBe(checkout("https://www.example.com"));
  });

  it("fails closed when no referrer decodes (never invents an origin)", () => {
    const inUrl = checkout(ENGINE);
    expect(virtualNeverminedParentOrigin(inUrl, ENGINE + "/zl/garbage!!", ENGINE)).toBe(inUrl);
    expect(virtualNeverminedParentOrigin(inUrl, "", ENGINE)).toBe(inUrl);
  });
});
