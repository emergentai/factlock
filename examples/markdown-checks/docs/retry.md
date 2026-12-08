# retry

`retry(fn, options)` calls `fn` until it succeeds.

| Option | Default | Meaning |
|---|---|---|
| `attempts` | 3 | How many times to try |
| `delayMs` | 100 | Milliseconds before the first retry; doubles each time |
| `jitter` | `true` | Adds up to 20% random jitter to each delay |
