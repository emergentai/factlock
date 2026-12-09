---
description: Database migrations can run on a live database
files: ["**/{migrations,migrate,db/migrate,alembic/versions}/**/*.{sql,ts,js,py,rb,go}"]
severity: high
tools: none
max-usd: 0.2
---
This file is a database migration. Report a step that would break the running application or
lock a large table during a deploy:

- dropping or renaming a column or table that the current code may still read;
- adding a NOT NULL column without a default, or changing a column's type, on an existing table;
- creating an index without the database's non-blocking option (for example CONCURRENTLY in
  PostgreSQL) on a table that likely holds many rows;
- a data backfill in the same transaction as the schema change.

Say which deploy-safe sequence would replace it. Do not report changes to tables this migration
creates itself.
