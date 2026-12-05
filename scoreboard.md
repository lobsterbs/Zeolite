# Zeolite compat scoreboard

Generated: 2026-12-05T22:25:41.753Z
Engine: http://localhost:6002 - wisp v2.1 transport, raw HTTP/1.1 on port 80

| site | status | ttfb direct | ttfb proxy | ratio | status d/p | cat | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| youtube | PASS | 83ms | 103ms | 1.24x | 301/301 | - |  |
| reddit | PASS | 103ms | 65ms | 0.63x | 301/301 | - |  |
| wikipedia | PASS | 110ms | 73ms | 0.66x | 301/301 | - |  |
| github | PASS | 72ms | 80ms | 1.11x | 301/301 | - |  |
| discord | PASS | 43ms | 61ms | 1.42x | 301/301 | - |  |
| google-home | PASS | 91ms | 82ms | 0.9x | 200/200 | - |  |
| google-search | PASS | 3871ms | 727ms | 0.19x | 200/200 | - |  |
| google-consent | PASS | 103ms | 133ms | 1.29x | 404/404 | - |  |

## consent.google.com redirect chain (issue #79, report-only)

- consent.google.com/: status 404, set-cookie x1

Report-only since 2.5 Iodide: failures open issues, they never gate
(flaky external targets must not break CI).
