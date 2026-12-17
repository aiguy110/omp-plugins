# bore-llama-swap

An [omp](https://github.com/can1357/oh-my-pi) extension that registers the `bore-llama-swap` provider, with models discovered live from the [llama-swap](https://github.com/mostlygeek/llama-swap) server on `bore` rather than a hardcoded list.

llama-swap speaks the OpenAI-completions API but is not a llama.cpp server, and omp's generic `openai-models-list` discovery ignores the `meta.llamaswap` block that carries each model's context length, vision and reasoning flags. This extension reads that block; a model missing a flag is treated as not capable.

Discovery gives up after 2 seconds, so an offline `bore` does not stall session startup (omp otherwise waits up to 15 seconds for it on every new session).

## Install

```sh
omp plugin marketplace add aiguy110/omp-plugins
omp plugin install bore-llama-swap@aiguy110
```

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `BORE_LLAMA_BASE_URL` | `http://100.64.0.69:11434/v1` | llama-swap base URL (bore's tailnet IP; MagicDNS does not resolve through every system resolver). |
| `BORE_LLAMA_API_KEY` | `llama-swap` | API key sent to llama-swap. |
