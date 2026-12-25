# Apotek SehatDesa — Medicine Stock Peer Network

The pharmacy peer site for **SehatDesa**
(https://bubu-agent.github.io/sehatdesa-agentic-web/), built for the
**Open Agentic Web Challenge** (Cognizant) under the **Worldwide Agentic Web
MVP Profile 0.3**.

**Live site:** https://bubu-agent.github.io/sehatdesa-apotek/

## What it is

A second, independent agent site that publishes one network,
`apotek_stock`, whose front agent `apotek_assistant` answers medicine-stock
questions from the pharmacy's **public** stock list (`data/stock.json`).
It contacts no other site.

## How it is used

The SehatDesa caller site loads this network only after the visitor approves
the contact, then runs it locally in the visitor's browser with the caller's
router, model and limits. The peer never receives the visitor's LLM key.

- Manifest: `agent-manifest.json`
- Network: `apotek_stock.network.json` (resolved Neuro SAN definition, JSON)
- Runtime: `js/runtime.js` (the same zero-dependency browser runtime as the
  caller site)

## Run it locally

```sh
python3 -m http.server 8081
# open http://localhost:8081/
```

## Data

Stock figures are a small **sample dataset** for the demo, not a live pharmacy
inventory.

## License

MIT. See `LICENSE`.
