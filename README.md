<p align="center">
  <img src="assets/logo-wordmark.svg" alt="Pulse" width="260" />
</p>

<p align="center">
  <b>The local-to-cloud AI smart router.</b><br />
  One OpenAI- and Anthropic-compatible endpoint on <code>localhost</code>. Easy prompts run on your own models for $0. Hard ones escalate to frontier APIs. Sensitive ones never leave your machine.
</p>

<p align="center">
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT-a7d707?style=flat-square" />
  <img alt="Node 18+" src="https://img.shields.io/badge/node-%3E%3D18.17-a7d707?style=flat-square" />
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-a7d707?style=flat-square" />
  <img alt="APIs" src="https://img.shields.io/badge/API-OpenAI%20%7C%20Anthropic-1f2328?style=flat-square" />
</p>

<p align="center">
  <img src="docs/dashboard.png" alt="Pulse dashboard: live traffic between local and cloud models, money saved, latency and routing rules" width="100%" />
</p>

---

## Quick start

```bash
npx github:kumarjayaranga/pulse
```

That is the whole setup. Pulse:

1. finds the local model servers already running on your machine (Ollama, LM Studio, llama.cpp),
2. reads any cloud keys from your environment or a `.env` file,
3. starts the proxy on **`http://localhost:8080/v1`** and opens the live dashboard.

No YAML, no database, no dependencies. Node.js 18.17 or newer is the only requirement.

```bash
# Optional: enable cloud escalation with any one of these keys
export ANTHROPIC_API_KEY=sk-ant-...   # or OPENAI_API_KEY / GEMINI_API_KEY
npx github:kumarjayaranga/pulse

# Just want to see it move? Simulated traffic, no models needed:
npx github:kumarjayaranga/pulse --demo
```

<details>
<summary>Install it permanently</summary>

```bash
npm install -g github:kumarjayaranga/pulse
pulse              # same as above
pulse --help       # --port, --host, --no-open, --demo
```
</details>

## What it does

| | |
|---|---|
| **Drop-in endpoint** | `POST /v1/chat/completions` (OpenAI) and `POST /v1/messages` (Anthropic), both with full SSE streaming and tool calling. `GET /v1/models` lists everything Pulse can reach. |
| **Micro-classifier** | Scores each prompt for complexity, privacy sensitivity and size in well under a millisecond, with plain heuristics. No model call, no network. |
| **Smart routing** | Easy work (translate, summarise, rewrite, quick Q&A) goes local. Coding, multi-step reasoning, vision, agentic tool use and very large contexts escalate to cloud. |
| **Auto-failover** | If the local model is offline, errors, or gives no first token in time (default 25 s), Pulse retries in the cloud, and the other way round. Failover only happens before the first byte reaches your app, so a stream is never stitched from two models. |
| **Privacy guard** | Emails, phone numbers, payment cards (Luhn-checked), national IDs, IBANs, API keys, private keys, passwords and health terms pin the request to a local model. A pinned request is **never** failed over to cloud: you get an error instead. |
| **Translation layer** | Any client can reach any backend. Claude Code can be answered by Llama on Ollama; a Python OpenAI script can be answered by Claude. Messages, system prompts, images, tool calls, tool results, stop reasons and token usage are all mapped. |
| **Live dashboard** | Animated local-vs-cloud traffic flow, estimated money saved, tokens kept on-device, latency and time-to-first-token, a route preview box, and rule toggles that apply instantly. |

## How a request is routed

Rules are checked top to bottom; the first match wins.

| # | Rule | Result |
|---|---|---|
| 1 | Prompt contains sensitive data and **Privacy guard** is on | Local only, no failover |
| 2 | Mode is **Local** or **Cloud** (dashboard switch) | That side only |
| 3 | Request names a concrete model (`llama3.2`, `openai/gpt-5`, `pulse-local`, …) | That model |
| 4 | Only one side is available | That side |
| 5 | Has images and **Vision → cloud** is on | Cloud |
| 6 | Has tools and **Tool calls → cloud** is on | Cloud |
| 7 | Prompt is larger than `maxLocalTokens` (8k by default) | Cloud |
| 8 | Complexity ≥ threshold (0.50 by default) | Cloud, otherwise local |

Every response carries headers that say what happened:

```
x-pulse-route:    local
x-pulse-provider: ollama
x-pulse-model:    llama3.2:3b
x-pulse-reason:   complexity 0.21 < 0.5
```

Use the **Route preview** card in the dashboard to see where any prompt would go without calling a model.

## Architecture

<p align="center"><img src="docs/architecture.svg" alt="Pulse architecture: tools send requests to Pulse, which classifies, routes and translates them to local models or cloud APIs, with failover" width="100%" /></p>

<details>
<summary>Same diagram as Mermaid</summary>

```mermaid
flowchart LR
    subgraph apps["Your tools"]
        A1["Cursor · Continue · Cline"]
        A2["Claude Code"]
        A3["Scripts & agents<br/>(OpenAI / Anthropic SDKs)"]
    end

    subgraph pulse["Pulse · localhost:8080"]
        IN["/v1/chat/completions<br/>/v1/messages"]
        CL["Micro-classifier<br/>complexity · privacy · size<br/>under 1 ms"]
        RT["Router<br/>rules + failover chain"]
        TR["Translators<br/>OpenAI ⇄ Anthropic"]
        ST["Stats bus"]
        UI["Liquid Glass dashboard<br/>(SSE live feed)"]
    end

    subgraph local["Local · $0"]
        L1["Ollama"]
        L2["LM Studio"]
        L3["llama.cpp / any OpenAI-compatible server"]
    end

    subgraph cloud["Cloud · frontier"]
        C1["Anthropic"]
        C2["OpenAI"]
        C3["Google Gemini"]
    end

    A1 & A2 & A3 --> IN --> CL --> RT --> TR
    TR -- "easy / private" --> local
    TR -- "complex / tools / vision" --> cloud
    local -. "offline or too slow → failover" .-> cloud
    RT --> ST --> UI
```

</details>

The proxy is about 1,800 lines of dependency-free JavaScript, plus a no-build dashboard:

```
bin/pulse.js         CLI: discovery, port selection, startup banner
src/classifier.js    heuristic complexity / privacy / size scoring
src/router.js        routing policy → ordered failover chain
src/pipeline.js      first-token race, failover, streaming, metering
src/anthropic.js     OpenAI ⇄ Anthropic request, response and stream translation
src/providers.js     upstream calls (OpenAI-compatible and Anthropic)
src/discovery.js     local model server probes
src/server.js        HTTP server, dashboard API, security checks
public/              dashboard (vanilla JS + CSS, no build step)
```

## Connect your tools

Pulse accepts any API key from clients (unless you set `PULSE_API_KEY`), so put any placeholder string where a tool asks for one.

### curl

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"pulse-auto","stream":true,"messages":[{"role":"user","content":"Summarise: Pulse routes prompts."}]}'
```

### Python / JavaScript (OpenAI SDK)

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8080/v1", api_key="pulse")
reply = client.chat.completions.create(
    model="pulse-auto",
    messages=[{"role": "user", "content": "Explain recursion in one line"}],
)
print(reply.choices[0].message.content)
```

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://localhost:8080/v1', apiKey: 'pulse' });
```

### Anthropic SDK

```python
from anthropic import Anthropic

client = Anthropic(base_url="http://localhost:8080", api_key="sk-ant-...")
client.messages.create(model="claude-opus-5-5", max_tokens=1024,
                       messages=[{"role": "user", "content": "Translate 'hello' to German"}])
```

### Claude Code

Claude Code speaks the Anthropic Messages API, which Pulse serves at `/v1/messages`.

```bash
# macOS / Linux
export ANTHROPIC_BASE_URL=http://localhost:8080
claude
```

```powershell
# Windows PowerShell
$env:ANTHROPIC_BASE_URL = "http://localhost:8080"; claude
```

* Requests Pulse sends to Anthropic are passed through natively (thinking, prompt caching and beta headers intact), using the Claude model Claude Code asked for.
* Requests Pulse keeps local are translated to your local model and back, tool calls included.
* Pulse uses its own `ANTHROPIC_API_KEY` for cloud turns, or the `sk-ant-…` API key Claude Code sends if Pulse has none.
* Claude Code always sends tools, so with the default **Tool calls → cloud** rule its turns go to Claude. Turn that rule off to let simple agent turns run locally. Small local models are much weaker at agentic tool use, so try it before you rely on it.

### Cursor

Cursor sends custom-endpoint requests from its own servers, so it cannot reach `localhost` directly. Expose Pulse through a tunnel and protect it with a key:

```bash
PULSE_API_KEY=choose-a-long-secret npx github:kumarjayaranga/pulse
cloudflared tunnel --url http://localhost:8080      # or: ngrok http 8080
```

Then in **Cursor → Settings → Models**: set the OpenAI API key to your `PULSE_API_KEY`, turn on **Override OpenAI Base URL** with `https://<your-tunnel>/v1`, and add the model name `pulse-auto`.

### Continue, Cline, Zed, Open WebUI, Aider and other local tools

Use the OpenAI-compatible provider option with base URL `http://localhost:8080/v1`, any API key, and model `pulse-auto`.

```yaml
# Continue: ~/.continue/config.yaml
models:
  - name: Pulse
    provider: openai
    model: pulse-auto
    apiBase: http://localhost:8080/v1
    apiKey: pulse
```

```bash
# Aider
aider --openai-api-base http://localhost:8080/v1 --openai-api-key pulse --model openai/pulse-auto
```

### OpenClaw

Add Pulse as an OpenAI-compatible model provider in `~/.openclaw/openclaw.json` and select `pulse/pulse-auto` as the model. Field names can differ between OpenClaw versions, so check `openclaw models --help` for yours:

```json
{
  "models": {
    "providers": {
      "pulse": {
        "baseUrl": "http://localhost:8080/v1",
        "apiKey": "pulse",
        "api": "openai-completions",
        "models": [{ "id": "pulse-auto", "name": "Pulse (smart route)" }]
      }
    }
  }
}
```

## Model names

| `model` value | Behaviour |
|---|---|
| `pulse-auto` (or empty) | Smart routing |
| `pulse-local` / `pulse-cloud` | Force one side, still with failover |
| `llama3.2:3b` (any local model id) | That local model |
| `claude-…`, `gpt-…`, `gemini-…` | That cloud model, via the matching provider key |
| `ollama/…`, `lmstudio/…`, `anthropic/…`, `openai/…`, `gemini/…` | Explicit provider prefix |

`claude-…` names sent to `/v1/messages` are treated as `pulse-auto`, because Claude Code always sends one. If the request ends up at Anthropic, that exact model is used.

## Configuration

Everything is optional. Pulse reads environment variables and, if present, `.env` in the current folder and `~/.pulse/.env` (see [`.env.example`](.env.example)). Keys are only ever read from the environment; they are never written to disk or shown in the dashboard.

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | | Enables Anthropic escalation |
| `OPENAI_API_KEY` | | Enables OpenAI escalation |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | | Enables Gemini escalation (through Google's OpenAI-compatible endpoint) |
| `PULSE_ANTHROPIC_MODEL` | `claude-opus-5-5` | Model used when escalating to Anthropic |
| `PULSE_OPENAI_MODEL` | `gpt-5` | Model used when escalating to OpenAI |
| `PULSE_GEMINI_MODEL` | `gemini-pro-latest` | Model used when escalating to Gemini |
| `PULSE_PORT` | `8080` | Port (the next free one is used if it is taken; llama.cpp also defaults to 8080) |
| `PULSE_LOCAL_URLS` | | Extra OpenAI-compatible local servers, comma-separated (vLLM, Jan, LocalAI…) |
| `OLLAMA_HOST` | `127.0.0.1:11434` | Where to find Ollama |
| `PULSE_API_KEY` | | Require this key from clients. Mandatory with `--host` other than localhost |
| `PULSE_PRIVACY_TERMS` | | Extra words that mark a prompt private, comma-separated |
| `PULSE_PRICES` | | JSON price overrides, e.g. `{"my-model":[1,2]}` (USD per 1M input/output tokens) |
| `PULSE_HOME` | `~/.pulse` | Where dashboard rule changes are saved (`config.json`) |

At startup Pulse asks each configured cloud provider for its model list and warns if the configured model is not on it. Model names change often, so if you see that warning, set the matching `PULSE_*_MODEL` variable.

Pulse deliberately ignores `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL`: you will often point those at Pulse itself. Use `PULSE_ANTHROPIC_BASE_URL`, `PULSE_OPENAI_BASE_URL` or `PULSE_GEMINI_BASE_URL` to send Pulse's own upstream traffic through a gateway.

## Security

* Binds to `127.0.0.1` only. Binding to another interface is refused unless `PULSE_API_KEY` is set.
* Requests that arrive with a non-localhost `Host` (through a tunnel or `--host`) can only use `/v1/*`, and only with `PULSE_API_KEY`. The dashboard and its rules API answer to localhost only, key or not.
* Rejects requests whose `Host` is not localhost (DNS-rebinding protection) and requests from web pages on other origins, so a website you visit cannot spend your API credits through Pulse.
* Dashboard changes require `application/json`, which browsers cannot send cross-site without a preflight.
* Detects and refuses requests that loop back into Pulse.

## Honest notes

* **Savings are estimates.** "Saved" is what local requests would have cost on your primary cloud model at list price (`src/pricing.js`). Prices change; override them with `PULSE_PRICES`.
* **The classifier is heuristic.** It is fast and predictable, not clever. Tune the threshold in the dashboard and use the route preview to check your own prompts.
* **Token counts** come from the backend's usage report when it sends one and from a 4-characters-per-token estimate otherwise.
* **Translated requests drop a few fields.** When an OpenAI-format request goes to Claude, `temperature`/`top_p` are dropped (current Claude models reject them) and forced `tool_choice` becomes `auto`. When a Claude Code request goes to a local model, thinking blocks are not forwarded.
* Not proxied yet: the OpenAI Responses API, embeddings, images and audio endpoints.
* Tested with mock OpenAI-compatible and Anthropic servers (`npm test`). Behaviour against each real provider can differ in edge cases; please open an issue if you hit one.

## Development

```bash
git clone https://github.com/kumarjayaranga/pulse && cd pulse
npm test          # 37 tests: classifier, router, streaming, tools, failover, privacy, both API shapes
npm run demo      # dashboard with simulated traffic
npm start
```

---

## Work with Kumar Jayaranga

<p>
  <img src="assets/logo.svg" alt="" width="36" align="left" style="margin-right:12px" />
  Pulse is built and maintained by <b><a href="https://kumarjayaranga.com">Kumar Jayaranga</a></b>.
  I design and ship AI infrastructure for teams that want frontier capability without frontier bills:
  private model hosting, cost-aware routing, agent platforms and end-to-end business automation.
</p>

**Want Pulse tailored to your stack, or a custom AI system for your company?**
📩 **[info@kumarjayaranga.com](mailto:info@kumarjayaranga.com?subject=Custom%20AI%20infrastructure)** · 🌐 **[kumarjayaranga.com](https://kumarjayaranga.com)**

If Pulse saves you money, a ⭐ on GitHub helps other people find it.

## License

[MIT](LICENSE) © 2026 Kumar Jayaranga
