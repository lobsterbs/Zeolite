# Zeolite compat scoreboard

Generated: 2026-12-26T11:27:27.413Z
Engine: http://localhost:6002 - wisp v2.1 transport, raw HTTP/1.1 on port 80

| site | status | ttfb direct | ttfb proxy | ratio | status d/p | cat | notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| youtube | PASS | 76ms | 93ms | 1.22x | 301/301 | - |  |
| reddit | PASS | 55ms | 58ms | 1.05x | 301/301 | - |  |
| wikipedia | PASS | 59ms | 53ms | 0.9x | 301/301 | - |  |
| github | PASS | 15ms | 56ms | 3.73x | 301/301 | - |  |
| discord | PASS | 24ms | 53ms | 2.21x | 301/301 | - |  |
| google-home | PASS | 58ms | 54ms | 0.93x | 200/200 | - |  |
| google-search | PASS | 1226ms | 1215ms | 0.99x | 200/200 | - |  |
| google-consent | PASS | 44ms | 81ms | 1.84x | 404/404 | - |  |

## consent.google.com redirect chain (, report-only)

- consent.google.com/: status 404, set-cookie x1

Report-only since 2.5 Iodide: failures open issues, they never gate
(flaky external targets must not break CI).
