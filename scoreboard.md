# Zeolite compat scoreboard

Generated: 2026-12-18T20:17:56.130Z
Engine: http://localhost:6002 - wisp v2.1 transport, raw HTTP/1.1 on port 80

| site | status | ttfb direct | ttfb proxy | ratio | status d/p | cat | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| youtube | PASS | 30ms | 110ms | 3.67x | 301/301 | - |  |
| reddit | PASS | 11ms | 46ms | 4.18x | 301/301 | - |  |
| wikipedia | PASS | 6ms | 45ms | 7.5x | 301/301 | - |  |
| github | PASS | 6ms | 44ms | 7.33x | 301/301 | - |  |
| discord | PASS | 18ms | 45ms | 2.5x | 301/301 | - |  |
| google-home | PASS | 48ms | 45ms | 0.94x | 200/200 | - |  |
| google-search | PASS | 764ms | 1884ms | 2.47x | 200/200 | - |  |
| google-consent | PASS | 52ms | 35ms | 0.67x | 404/404 | - |  |

## consent.google.com redirect chain (issue #79, report-only)

- consent.google.com/: status 404, set-cookie x1

Report-only since 2.5 Iodide: failures open issues, they never gate
(flaky external targets must not break CI).
