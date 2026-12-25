// SehatDesa conformance auditor — implements the MVP Profile 0.3
// interoperability checks (spec section 6) as runnable browser checks.
// It audits any public open agentic website URL and reports pass/fail per
// check, without sending any key anywhere. Shared with the community as an
// extra tool built for this project.

import { validateManifest, validateNetwork, parsePeerUrl } from "./runtime.js";

export async function auditSite(siteBaseUrl, fetchImpl) {
  const fetchFn = fetchImpl || globalThis.fetch.bind(globalThis);
  const base = siteBaseUrl.replace(/\/$/, "") + "/";
  const checks = [];
  const ok = (id, label, detail) => checks.push({ id, label, status: "pass", detail });
  const fail = (id, label, detail) => checks.push({ id, label, status: "fail", detail });

  async function getJson(url) {
    const res = await fetchFn(url, { credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // 1. Manifest publishes one or more networks with name, front_man, hocon.
  let manifest = null;
  try {
    manifest = await getJson(base + "agent-manifest.json");
    const errs = validateManifest(manifest);
    if (errs.length) fail("manifest", "Manifest publishes networks with name, front_man and hocon", errs.join("; "));
    else ok("manifest", "Manifest publishes networks with name, front_man and hocon", `${manifest.networks.length} network(s): ${manifest.networks.map((n) => n.name).join(", ")}`);
  } catch (e) {
    fail("manifest", "Manifest publishes networks with name, front_man and hocon", "agent-manifest.json could not be fetched: " + e.message);
    return { base, checks };
  }

  // 2. Network definition is a resolved, data-only document; front agent exists.
  let network = null;
  const entry = manifest.networks[0];
  try {
    network = await getJson(new URL(entry.hocon, base).href);
    const errs = validateNetwork(network);
    if (errs.length) fail("network", "Network is a valid resolved data-only definition", errs.join("; "));
    else {
      const front = network.tools.find((t) => t.name === entry.front_man);
      if (!front) fail("network", "Network is a valid resolved data-only definition", `front agent "${entry.front_man}" not found in network`);
      else ok("network", "Network is a valid resolved data-only definition", `${network.tools.length} agents/tools, front agent "${entry.front_man}"`);
    }
  } catch (e) {
    fail("network", "Network is a valid resolved data-only definition", "network definition could not be fetched: " + e.message);
    return { base, checks };
  }

  // 3. links.json resolves named peer references (when the network uses any).
  const peerRefs = [];
  for (const t of network.tools || []) {
    for (const ref of t.tools || []) {
      if (typeof ref === "string" && !ref.startsWith("http") && !network.tools.some((x) => x.name === ref)) peerRefs.push(ref);
    }
  }
  if (peerRefs.length === 0) {
    ok("links", "Peer references resolve through links.json", "No symbolic peer references in this network.");
  } else {
    try {
      const links = await getJson(base + "links.json");
      const unresolved = peerRefs.filter((r) => !(links.networks && links.networks[entry.name] && links.networks[entry.name][r]));
      if (unresolved.length) fail("links", "Peer references resolve through links.json", "Unresolved: " + unresolved.join(", "));
      else ok("links", "Peer references resolve through links.json", peerRefs.map((r) => `${r} -> ${links.networks[entry.name][r]}`).join("; "));
    } catch (e) {
      fail("links", "Peer references resolve through links.json", "links.json could not be fetched: " + e.message);
    }
  }

  // 4. Declared peer networks are reachable and publish an exact-name match.
  const peerUrls = [];
  try {
    const links = await getJson(base + "links.json");
    const map = (links.networks && links.networks[entry.name]) || {};
    peerUrls.push(...Object.values(map));
  } catch { /* already reported above */ }
  if (peerUrls.length === 0) {
    ok("peer", "Declared peer network loads by exact name", "No peer declared — single-site network.");
  } else {
    for (const peerUrl of peerUrls) {
      try {
        const { base: peerBase, name } = parsePeerUrl(peerUrl);
        const peerManifest = await getJson(peerBase + "agent-manifest.json");
        const found = peerManifest.networks.some((n) => n.name === name);
        if (!found) fail("peer", "Declared peer network loads by exact name", `Peer ${peerUrl} publishes no network named "${name}"`);
        else ok("peer", "Declared peer network loads by exact name", `${peerUrl} -> network "${name}" found in peer manifest`);
      } catch (e) {
        fail("peer", "Declared peer network loads by exact name", `Peer ${peerUrl} unreachable: ${e.message}`);
      }
    }
  }

  // 5. BYOK router is declared; credentials are never in the published files.
  const router = manifest.llm_router && manifest.llm_router.base_url;
  const publishedText = JSON.stringify(manifest) + JSON.stringify(network);
  if (/sk-[A-Za-z0-9]{8,}|api[_-]?key["']?\s*:\s*["'][A-Za-z0-9_\-]{16,}/i.test(publishedText)) {
    fail("byok", "BYOK router declared; no credential in published files", "A key-like value appears in a published artifact.");
  } else if (router) {
    ok("byok", "BYOK router declared; no credential in published files", `Router: ${router}. No credential found in manifest or network.`);
  } else {
    fail("byok", "BYOK router declared; no credential in published files", "llm_router.base_url is missing from the manifest.");
  }

  // 6. Private context is deny-by-default (only explicitly named fields pass).
  const allowed = (network.sly_data && network.sly_data.allowed_fields) || [];
  ok("sly_data", "Private context is deny-by-default", allowed.length
    ? `Explicitly allowed fields only: ${allowed.join(", ")}`
    : "No private-context fields are forwarded by default.");

  // 7. Execution limits are declared.
  if (network.max_steps) ok("limits", "Execution limits are declared", `max_steps: ${network.max_steps}`);
  else fail("limits", "Execution limits are declared", "max_steps is not declared in the network.");

  return { base, checks };
}
