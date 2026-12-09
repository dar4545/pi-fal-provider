# pi-fal-provider

A [Pi](https://pi.dev) extension that lets you use OpenRouter models in Pi through your FAL account and credits. Choose models under **FAL** in Pi without switching to a separate OpenRouter API key.

## Install

```bash
pi install git:github.com/dar4545/pi-fal-provider
```

You can also install from a local folder or try it once without changing settings:

```bash
pi install ./pi-fal-provider
pi -e ./pi-fal-provider
```

## What's Implemented

- **Text and image prompts:** Works with text and image inputs whenever the selected model supports them. Pi's chat input currently supports text and images only, so audio prompts are not supported.
- **API key management:** Configure your FAL key either by naming an environment variable (so no secret is written to disk) or by entering your full key manually into Pi's `auth.json`.
  - Run `/login` and pick **FAL** to choose **Environment variable** or **Enter full API key manually**. The manual field also accepts an explicit `$VAR_NAME` reference.
  - In Pi Web, open **Model → + Provider → FAL** and enter the full key or `$VAR_NAME`. Pi Web saves the credential in `~/.pi/agent/auth.json`. A reference needs the variable in the Pi Web server's environment. Pi Web 0.18.0 can report a saved reference as configured even when its variable is unset.
  - Or run `/fal api-key env <VAR_NAME>` to save an environment variable name in `fal-provider.json`. An `auth.json` credential takes precedence. With neither configured, Pi checks `FAL_API_KEY`, then `FAL_KEY`, in its own process environment.

## Configurable Options

Use `/fal` inside Pi (or pass CLI flags / edit `fal-provider.json` in your Pi agent directory or trusted `.pi/fal-provider.json`):

| Option | `/fal` command | CLI flag | Config key (`fal-provider.json`) | Notes |
|---|---|---|---|---|
| **Model** | `/fal model [id]` | `--fal-model` | `defaultModel` | Pick any supported model ID |
| **Service provider** | `/fal provider ...` | `--fal-provider` | `defaults.serviceProvider`, `defaults.providerRouting` | `auto`, `only`, `order`, `ignore`, or `sort` (`price`, `throughput`, `latency`) |
| **Reasoning effort** | `/fal reasoning <level>` | `--fal-reasoning` | `defaults.reasoningEffort` | `auto`, `off`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| **Verbosity** | `/fal verbosity <level>` | `--fal-verbosity` | `defaults.verbosity` | `default`, `low`, `medium`, `high`, `xhigh`, `max` |
| **Max tokens** | `/fal max-tokens <n\|default>` | `--fal-max-tokens` | `defaults.maxTokens` | Number or `default` (model context length) |
| **Profiles** | `/fal profile ...` | `--fal-profile` | `profiles.<id>` | Reusable model + option presets (e.g., `fal/default`) |
| **Sampling & routing params** | `/fal param <key> <value>` | — | `defaults.*` / `modelOverrides.<id>` | `temperature`, `top_p`, `top_k`, `frequency_penalty`, `presence_penalty`, `seed`, `service_tier`, `reasoning_summary`, `reasoning_max_tokens`, `reasoning_mode`, `reasoning_context`, `allow_fallbacks`, `require_parameters`, `zdr`, `data_collection`, `parallel_tool_calls`, `quantizations`, `fallback_models` |
| **API key env var** | `/fal api-key env <VAR>` | — | `apiKeyEnv` | Env var name to read your FAL key from |
| **Catalog settings** | `/fal refresh` | — | `catalog.refreshIntervalMs`, `catalog.includeMetaRouters`, `catalog.includeStealthModels` | Control catalog refresh interval and hidden model groups |

Other helpful subcommands: `/fal status`, `/fal save`, `/fal reset [session|all]`.

## License

MIT — see [LICENSE](LICENSE).
