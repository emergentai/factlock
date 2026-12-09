---
description: Logs never record personal data or credentials
files: ["**/*.{ts,js,mjs,py,go,rb,java,kt,php,cs}"]
exclude: ["**/{test,tests,__tests__,spec,fixtures,vendor,dist,build}/**", "**/*.{test,spec}.*", "**/*.d.ts"]
severity: medium
tools: read
max-usd: 0.3
---
Find every logging call in this file (console, logger, print, log.*, telemetry events) and check
what it records. Report a call that writes any of these, directly or inside an object it logs:

- passwords, tokens, API keys, session ids, authorization headers or cookies;
- email addresses, phone numbers, postal addresses, government ids, payment card data;
- a whole request or response body, or a whole user record, that can contain the above.

Open the type or model of a logged object when you need to know what it holds. Do not report
logging of ids, counts, durations or status codes. Cite the logging line.
