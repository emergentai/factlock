# LLM backends

An LLM check asks a worker one question about one subject and gets back JSON. How the worker runs is the backend. Every backend works with the same checks, the same cache, the same budget and the same evidence rules: every file the model saw becomes a dependency of its answer, and a citation of anything else makes the answer unconfirmed.

| Backend | Runs | Credentials | Cost |
|---|---|---|---|
| `claude-code` (default) | The Claude Code CLI, headless and read-only (`claude -p` with Read, Grep and Glob) | Whatever `claude` uses: a Claude login, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, or a gateway | Reported by Claude Code |
| `anthropic` | The Claude API through `@anthropic-ai/sdk`, with factlock's own read-only tools | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile; `ANTHROPIC_BASE_URL` for a gateway | Computed from token usage and Claude's list prices |
| `openai` | Any OpenAI-compatible chat completions API, with the same tools | `OPENAI_API_KEY`, `OPENAI_BASE_URL` | Computed from token usage and `FACTLOCK_PRICE` |

Pick one with `--backend`, the config's `backend`, or `FACTLOCK_BACKEND`. Pick the model with `--model`, the config's `model`, or `FACTLOCK_MODEL`.

The backend and the model are part of every LLM answer's cache key. Switching either asks everything once again; switching back reuses the old answers.

## claude-code

Each call starts `claude -p` with a JSON schema, `--tools Read,Grep,Glob` (or no tools), no project or user settings, no MCP servers, no slash commands and no session persistence, so the fixed cost per call stays small and the worker can't write anything. factlock reads the worker's event stream to record every file it opened. `--max-budget-usd` is set to the call's reserved share of the run budget.

Install Claude Code with `npm install -g @anthropic-ai/claude-code`. `FACTLOCK_CLAUDE_BIN` points at another binary.

## anthropic

```sh
npm install @anthropic-ai/sdk
FACTLOCK_BACKEND=anthropic npx factlock run
```

factlock runs the agent loop itself with three tools: `read_file`, `grep` and `list_files`. They are confined to the project root, can't see `.git` or `.factlock`, and only list files git doesn't ignore. Because factlock runs every tool call, it knows exactly what the model read. The final answer is constrained with structured outputs.

`FACTLOCK_EFFORT` (`low`, `medium`, `high`) sets the effort level.

## openai

```sh
# FACTLOCK_PRICE is your model's current price: USD per million input and output tokens.

# OpenAI
OPENAI_API_KEY=... FACTLOCK_BACKEND=openai FACTLOCK_MODEL=<model> FACTLOCK_PRICE=<in>,<out> npx factlock run

# Gemini, through its OpenAI-compatible endpoint
OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai \
OPENAI_API_KEY=$GEMINI_API_KEY FACTLOCK_BACKEND=openai FACTLOCK_MODEL=<model> FACTLOCK_PRICE=<in>,<out> npx factlock run

# A local model through Ollama
OPENAI_BASE_URL=http://localhost:11434/v1 FACTLOCK_BACKEND=openai FACTLOCK_MODEL=qwen3-coder FACTLOCK_PRICE=0,0 npx factlock run
```

The same tool loop over function calling, with `response_format: json_schema` for the answer. Set `FACTLOCK_PRICE=<input>,<output>` in USD per million tokens. Without it, a Claude model name gets Claude's list price and any other model is assumed to cost $5 and $25 per million tokens, so the budget still bounds the run.

## The budget

`--budget-usd` caps a run's total LLM spend across all parallel workers. Before a call starts, it reserves its `max-usd` (or what is left of the budget, if less); when it ends, it is charged what it actually cost and the rest is released. A call that would exceed its reservation is stopped: Claude Code enforces it itself, and the API backends stop the loop once usage passes it. A provider limit (rate limit, quota, usage limit) stops all further LLM work in the run, and the remaining subjects keep their last answers, marked stale.
