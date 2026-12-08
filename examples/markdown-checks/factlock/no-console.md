---
description: No console.log in library code
files: ["src/**/*.ts"]
severity: low
pattern: "console\\.log\\("
message: console.log in library code
---
Use the logger passed in through options instead.
