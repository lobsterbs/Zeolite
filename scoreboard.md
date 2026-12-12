# Zeolite compat scoreboard

Generated: 2026-12-12T11:56:45.218Z
Engine: http://localhost:6002 - wisp v2.1 transport, raw HTTP/1.1 on port 80

| site | status | ttfb direct | ttfb proxy | ratio | status d/p | cat | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| youtube | PASS | 124ms | 2157ms | 17.4x | 301/301 | - |  |
| reddit | PASS | 53ms | 62ms | 1.17x | 301/301 | - |  |
| wikipedia | PASS | 38ms | 321ms | 8.45x | 301/301 | - |  |
| github | PASS | 121ms | 60ms | 0.5x | 301/301 | - |  |
| discord | PASS | 74ms | 66ms | 0.89x | 301/301 | - |  |
| google-home | PASS | 66ms | 2066ms | 31.3x | 200/200 | - |  |
| google-search | PASS | 3284ms | 5586ms | 1.7x | 200/200 | - |  |
| google-consent | PASS | 199ms | 450ms | 2.26x | 404/404 | - |  |

## consent.google.com redirect chain (issue #79, report-only)

- consent.google.com/: status 404, set-cookie x1

Report-only since 2.5 Iodide: failures open issues, they never gate
(flaky external targets must not break CI).
