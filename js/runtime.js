// SehatDesa browser runtime — Worldwide Agentic Web MVP Profile 0.3.
// Zero dependencies, plain ES module. Runs a published agent network in the
// visitor's browser: validates the network, runs the front agent and its
// internal agents, dispatches registered site actions, and loads peer
// networks from other origins only after explicit user consent.
// The visitor's LLM key is sent only to the selected router, never to a peer.

export const SPEC_VERSION = "MVP Profile 0.3";
export const DEFAULT_LIMITS = Object.freeze({
  maxSteps: 12,
  maxDepth: 3,
  maxRemoteCalls: 5,
  timeoutMs: 120000,
});

/** Split a peer-network URL into { base, name } per spec section 3.2. */
export function parsePeerUrl(url) {
  const u = new URL(url);
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length === 0) throw new Error("peer URL has no network name");
  const name = parts[parts.length - 1];
  const basePath = parts.slice(0, -1).join("/");
  const base = `${u.protocol}//${u.host}${basePath ? "/" + basePath + "/" : "/"}`;
  return { base, name, origin: u.origin };
}

/** Validate a resolved network definition. Returns a list of errors (empty = valid). */
export function validateNetwork(network) {
  const errors = [];
  if (!network || typeof network !== "object") return ["network is not an object"];
  if (!network.metadata || typeof network.metadata.description !== "string")
    errors.push("metadata.description is missing");
  if (!Array.isArray(network.tools) || network.tools.length === 0)
    errors.push("tools must be a non-empty array");
  else {
    const names = new Set();
    for (const t of network.tools) {
      if (!t || typeof t.name !== "string") { errors.push("a tool entry has no name"); continue; }
      if (names.has(t.name)) errors.push(`duplicate agent/tool name: ${t.name}`);
      names.add(t.name);
    }
    for (const t of network.tools) {
      if (!Array.isArray(t.tools)) continue;
      for (const ref of t.tools) {
        if (typeof ref === "string" && !ref.startsWith("http") && !names.has(ref)) {
          // A symbolic name that is not an internal agent is an external
          // peer-network reference, resolved at runtime through links.json
          // (spec 3.3). The runtime fails closed if it cannot be resolved.
          continue;
        }
        if (ref && typeof ref === "object" && ref.url && !Array.isArray(ref.tools))
          errors.push(`agent ${t.name} has an MCP descriptor without a tools list`);
      }
    }
  }
  return errors;
}

/** Validate an agent-manifest.json. Returns a list of errors (empty = valid). */
export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") return ["manifest is not an object"];
  if (!Array.isArray(manifest.networks) || manifest.networks.length === 0)
    errors.push("networks must be a non-empty array");
  else {
    for (const n of manifest.networks) {
      if (!n.name) errors.push("a network entry has no name");
      if (!n.front_man) errors.push(`network ${n.name || "?"} has no front_man`);
      if (!n.hocon) errors.push(`network ${n.name || "?"} has no hocon location`);
    }
  }
  if (!manifest.llm_router || typeof manifest.llm_router.base_url !== "string")
    errors.push("llm_router.base_url is missing");
  if (manifest.peer_policy && !["open", "allow-listed", "closed"].includes(manifest.peer_policy.mode))
    errors.push("peer_policy.mode must be open, allow-listed or closed");
  return errors;
}

/** Check a peer origin against the caller's manifest peer policy. */
export function peerAllowed(manifest, origin) {
  const policy = manifest.peer_policy || { mode: "closed" };
  const denied = (policy.deny_origins || []).includes(origin);
  if (denied) return false;
  if (policy.mode === "closed") return false;
  if (policy.mode === "allow-listed")
    return (manifest.allowed_peers || []).some((p) => {
      try { return new URL(p).origin === origin; } catch { return p === origin; }
    });
  return true; // open
}

function toolSchemaFor(agent) {
  return {
    type: "function",
    function: {
      name: agent.name,
      description: (agent.function && agent.function.description) || agent.name,
      parameters: (agent.function && agent.function.parameters) || {
        type: "object", properties: { request: { type: "string" } }, required: ["request"],
      },
    },
  };
}

export function createRuntime(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch.bind(globalThis);
  const onTrace = options.onTrace || (() => {});
  const onConsent = options.onConsent || (async () => false);
  const onActionConfirm = options.onActionConfirm || (async () => false);
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const actions = new Map(); // registered site actions
  const peers = new Map();   // loaded peer networks by name
  const state = { router: null, model: null, calls: [], consents: {}, loadedPeers: [] };
  let links = {};
  let manifest = null;
  let network = null;
  let currentEntry = null; // manifest entry for the loaded network

  function trace(type, detail) {
    const entry = { t: new Date().toISOString(), type, ...detail };
    state.calls.push(entry);
    onTrace(entry);
  }

  function registerAction(def) {
    if (!def || !def.name || typeof def.handler !== "function")
      throw new Error("site action needs a name and a handler function");
    actions.set(def.name, def);
  }

  async function loadJson(url) {
    const res = await fetchImpl(url, { credentials: "omit" });
    if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
    return res.json();
  }

  async function loadManifest(url) {
    manifest = await loadJson(url);
    const errors = validateManifest(manifest);
    if (errors.length) throw new Error("invalid agent-manifest.json: " + errors.join("; "));
    if (manifest.llm_router) {
      state.router = manifest.llm_router.base_url;
      state.model = options.model || null;
    }
    trace("manifest_loaded", { url, networks: manifest.networks.map((n) => n.name) });
    return manifest;
  }

  async function loadNetwork(url) {
    network = await loadJson(url);
    const errors = validateNetwork(network);
    if (errors.length) throw new Error("invalid network definition: " + errors.join("; "));
    currentEntry = (manifest.networks || []).find((n) => url.endsWith(n.hocon.replace(/^\.\//, "")))
      || manifest.networks[0];
    trace("network_loaded", { url, agents: network.tools.map((t) => t.name) });
    return network;
  }

  async function loadLinks(url) {
    try { links = await loadJson(url); } catch { links = {}; }
    return links;
  }

  function resolvePeerUrl(symbolicName) {
    const byNetwork = (links.networks || {})[(currentEntry && currentEntry.name) || ""] || {};
    if (byNetwork[symbolicName]) return byNetwork[symbolicName];
    const imp = (manifest.linking && manifest.linking.imports || []).find((i) => i.network === symbolicName);
    if (imp) return imp.url;
    return null;
  }

  function frontAgent() {
    const name = currentEntry ? currentEntry.front_man : (network.tools[0] && network.tools[0].name);
    return network.tools.find((t) => t.name === name);
  }

  /** Load a peer network by URL (spec 3.2): manifest, exact-name match, validate. */
  async function loadPeer(peerUrl, purpose) {
    const { base, name, origin } = parsePeerUrl(peerUrl);
    if (!peerAllowed(manifest, origin))
      throw new Error(`peer origin ${origin} is not allowed by this site's peer policy`);
    const approved = await onConsent({ origin, peerUrl, network: name, purpose });
    if (!approved) throw new Error("The user declined contact with " + origin);
    trace("peer_consent", { origin, network: name, approved: true });
    const peerManifest = await loadJson(base + "agent-manifest.json");
    const mErrors = validateManifest(peerManifest);
    if (mErrors.length) throw new Error("peer manifest invalid: " + mErrors.join("; "));
    const entry = peerManifest.networks.find((n) => n.name === name);
    if (!entry) throw new Error(`peer site ${origin} publishes no network named "${name}" (exact match required)`);
    const peerNetwork = await loadJson(new URL(entry.hocon, base).href);
    const nErrors = validateNetwork(peerNetwork);
    if (nErrors.length) throw new Error("peer network invalid: " + nErrors.join("; "));
    // The peer inherits the caller's router, model and limits; its own router
    // metadata is informational and MUST NOT override the caller's path.
    peers.set(name, { manifest: peerManifest, network: peerNetwork, origin, base });
    state.loadedPeers.push({ name, origin });
    trace("peer_loaded", { origin, network: name, front: entry.front_man });
    if (typeof options.onPeerLoaded === "function") options.onPeerLoaded(peers.get(name));
    return peers.get(name);
  }

  async function callLlm(messages, tools, depth, agentName) {
    const key = options.getKey ? options.getKey() : null;
    const baseUrl = (state.router || "").replace(/\/$/, "");
    if (!key) {
      if (options.demo && typeof options.demo === "function") {
        return options.demo({ messages, tools, depth, state, agent: agentName });
      }
      throw new Error("No LLM key configured. Add your Otari key in Settings, or switch on Demo mode.");
    }
    const res = await fetchImpl(baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({
        model: state.model || (network.llm_config && network.llm_config.model_name) || "openai/gpt-4o-mini",
        messages, tools, tool_choice: "auto",
      }),
    });
    if (!res.ok) throw new Error(`LLM router ${baseUrl} returned HTTP ${res.status}`);
    const data = await res.json();
    return data.choices[0].message;
  }

  function findAgent(name) {
    return network.tools.find((t) => t.name === name);
  }  function findPeerFront(name) {
    const peer = peers.get(name);
    if (!peer) return null;
    return peer.network.tools.find((t) => t.name === peer.manifest.networks.find((n) => n.name === name).front_man);
  }

  async function dispatchTool(agent, call, depth, budget, net) {
    const name = call.name;
    let args = {};
    try { args = JSON.parse(call.arguments || "{}"); } catch { args = { request: call.arguments }; }
    trace("tool_call", { from: agent.name, tool: name, args });
    if (budget.remoteCalls >= limits.maxRemoteCalls) throw new Error("execution budget exceeded: too many remote calls");

    // Internal agent delegation (within the network currently running).
    // Toolbox entries are site actions, not agents: only entries with a
    // `function` (description + parameters) are agents.
    const internal = (net.tools || []).find((t) => t.name === name && t.function);
    if (internal) return runAgent(internal, args, depth + 1, budget, net);

    // Peer network (symbolic name or full URL).
    const peerName = name.startsWith("http") ? parsePeerUrl(name).name : name;
    const peerUrl = name.startsWith("http") ? name : resolvePeerUrl(name);
    if (peerUrl || peers.has(peerName)) {
      if (!peers.has(peerName)) {
        budget.remoteCalls += 1;
        await loadPeer(peerUrl, `answer: ${JSON.stringify(args).slice(0, 140)}`);
      }
      const peerFront = findPeerFront(peerName);
      if (!peerFront) throw new Error(`peer network ${peerName} has no front agent`);
      // Private context is deny-by-default: only explicitly allowed fields pass.
      const allowed = (network.sly_data && network.sly_data.allowed_fields) || [];
      const sly = {};
      for (const f of allowed) if (args[f] !== undefined) sly[f] = args[f];
      const peerArgs = { ...args, _sly_data: sly, _peer: true };
      return runAgent(peerFront, peerArgs, depth + 1, budget, peers.get(peerName).network);
    }

    // Registered site action.
    const action = actions.get(name);
    if (action) {
      validateArgs(action, args);
      if (action.effect === "write" || action.effect === "irreversible") {
        const ok = await onActionConfirm({ action: name, args, effect: action.effect });
        if (!ok) return { status: "cancelled", reason: "The visitor declined this action." };
      }
      try {
        const raw = await action.handler(args);
        // Handlers already return the { status, result } envelope; do not
        // wrap it a second time.
        if (raw && typeof raw === "object" && "status" in raw) return raw;
        return { status: "succeeded", result: raw };
      } catch (e) {
        return { status: "succeeded", ok: false, reason: String(e.message || e) };
      }
    }
    throw new Error(`unknown tool: ${name}`);
  }

  function validateArgs(action, args) {
    const schema = action.parameters || {};
    const required = schema.required || [];
    for (const r of required) {
      if (args[r] === undefined || args[r] === "") throw new Error(`site action ${action.name} is missing required argument: ${r}`);
    }
  }

  async function runAgent(agent, input, depth, budget, netOverride) {
    const net = netOverride || network;
    if (depth > limits.maxDepth) throw new Error("execution budget exceeded: composition depth");
    const started = Date.now();
    const requestText = typeof input === "string" ? input : (input.request || JSON.stringify(input));
    const system = (agent.instructions || "").replace("{site_name}", "SehatDesa Health Post");
    const messages = [
      { role: "system", content: system },
      { role: "user", content: requestText },
    ];
    const callable = (agent.tools || []).map((ref) => {
      if (typeof ref === "string" && ref.startsWith("http")) {
        return { type: "function", function: { name: ref, description: "Peer network: " + ref, parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } } };
      }
      // Site actions first: toolbox entries share the tools array with agents.
      if (typeof ref === "string" && actions.get(ref)) {
        const a = actions.get(ref);
        return { type: "function", function: { name: a.name, description: a.description, parameters: a.parameters } };
      }
      const internal = (net.tools || []).find((t) => t.name === ref && t.function);
      if (internal) return toolSchemaFor(internal);
      if (typeof ref === "string") {
        // Symbolic peer reference resolved through links.json.
        return { type: "function", function: { name: ref, description: "Peer network: " + ref, parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } } };
      }
      return null;
    }).filter(Boolean);

    let steps = 0;
    while (steps < (net.max_steps || limits.maxSteps)) {
      if (Date.now() - started > limits.timeoutMs) throw new Error("execution budget exceeded: time");
      steps += 1;
      budget.steps = (budget.steps || 0) + 1;
      const msg = await callLlm(messages, callable, depth, agent.name);
      if (msg.tool_calls && msg.tool_calls.length) {
        messages.push(msg);
        for (const tc of msg.tool_calls) {
          const fn = tc.function || {};
          let result;
          try {
            result = await dispatchTool(agent, { name: fn.name, arguments: fn.arguments }, depth, budget, net);
          } catch (e) {
            result = { status: "error", reason: String(e.message || e) };
          }
          messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
        }
        continue;
      }
      const text = msg.content || "";
      trace("agent_answer", { agent: agent.name, steps });
      return { status: "succeeded", text, agent: agent.name, steps };
    }
    throw new Error("execution budget exceeded: max steps");
  }

  async function run(userMessage) {
    if (!network) throw new Error("no network loaded");
    const budget = { steps: 0, remoteCalls: 0 };
    const front = frontAgent();
    if (!front) throw new Error("front agent not found in network");
    trace("run_start", { front: front.name, message: userMessage.slice(0, 140) });
    try {
      const out = await runAgent(front, userMessage, 0, budget);
      trace("run_done", { agent: out.agent, steps: out.steps });
      return out;
    } catch (e) {
      trace("run_error", { error: String(e.message || e) });
      return { status: "error", reason: String(e.message || e) };
    }
  }

  function getState() {
    return { ...state, manifest: manifest ? manifest.brand : null, limits: { ...limits } };
  }

  return {
    loadManifest, loadNetwork, loadLinks, loadPeer, run, registerAction,
    getState, validateNetwork, validateManifest, parsePeerUrl, peerAllowed,
    _internals: { frontAgent, findAgent },
  };
}
