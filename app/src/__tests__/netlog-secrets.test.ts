import { expect, it } from "vitest";
import { netLogCursor, netLogPush, netLogSince } from "../netlog";
import { DIAG } from "../diag";
import {
  setTracing,
  traceDecision,
  tracingResetForTests,
  tracingSnapshot,
} from "../tracing";

it("redacts OAuth, CAPTCHA and header secrets at the netlog pull path (#443)", () => {
  const start=netLogCursor();
  const original={method:"GET",path:"/cb?code=path-secret",dest:"https://u:password-secret@a.test/?code=code-secret&cf-turnstile-response=captcha-secret&view=mail",status:200,ms:1,bytes:2,rtype:"FETCH",detail:{internalUrl:"/?state=state-secret",ttfb:1,reqHeaders:{Authorization:"header-secret"}}};
  netLogPush(original);
  const json=JSON.stringify(netLogSince(start));
  for(const value of ["path-secret","password-secret","code-secret","captcha-secret","state-secret","header-secret"])expect(json).not.toContain(value);
  expect(json).toContain("view=mail");
  expect(original.detail.reqHeaders.Authorization).toBe("header-secret");
});

it("no diag pull path returns an unredacted secret (#822)", () => {
  DIAG.emit({
    category: "TRANSPORT",
    severity: "error",
    stage: "UPSTREAM_REQUEST",
    message: "fetch failed token=diag-secret",
    technicalReason: "password=diag-pass",
    url: "https://a.test/cb?code=diag-code-secret",
    stack: "Error: x at f (https://b.test/?state=diag-state-secret)",
  });
  const secrets = ["diag-secret", "diag-pass", "diag-code-secret", "diag-state-secret"];
  for (const ev of DIAG.eventsSince(0)) {
    const json = JSON.stringify(ev);
    for (const v of secrets) expect(json).not.toContain(v);
  }
  const snap = DIAG.snapshot(0);
  expect(snap.events.length).toBeGreaterThan(0);
  const json = JSON.stringify(snap.events);
  for (const v of secrets) expect(json).not.toContain(v);
});

it("no tracing pull path returns an unredacted secret (#822)", () => {
  tracingResetForTests();
  setTracing(true);
  traceDecision({
    subsystem: "rules",
    rule: "token=trace-rule-secret",
    original: "https://a.test/cb?code=trace-secret",
    result: "blocked",
  });
  setTracing(false);
  const snap = tracingSnapshot(0);
  expect(snap.entries.length).toBe(1);
  const json = JSON.stringify(snap.entries);
  expect(json).not.toContain("trace-rule-secret");
  expect(json).not.toContain("trace-secret");
  expect(json).toContain("blocked");
});

it("demotes hot-path info rows to a counter under load, never drops errors (#822)", () => {
  const before = DIAG.snapshot(0).demotedInfo;
  for (let i = 0; i < 300; i++) {
    DIAG.emit({
      category: "TRANSPORT",
      severity: "info",
      stage: "REQUEST_CREATED",
      message: "tick " + i,
    });
  }
  expect(DIAG.snapshot(0).demotedInfo).toBeGreaterThan(before);
  DIAG.failure({
    category: "UPSTREAM",
    cause: "upstream",
    message: "boom token=diag-fail-secret",
    technicalReason: "authorization: Bearer diag-fail-bearer",
  });
  const err = DIAG.snapshot(0).events.find((e) => e.message.indexOf("boom") !== -1);
  expect(err).toBeDefined();
  const json = JSON.stringify(err);
  expect(json).not.toContain("diag-fail-secret");
  expect(json).not.toContain("diag-fail-bearer");
});
