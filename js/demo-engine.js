// Demo engine: a deterministic, rule-based stand-in for the LLM router.
// It lets anyone run the full SehatDesa agent network in the browser with no
// API key. The UI labels this mode clearly as "Demo mode (no LLM)".
// It answers in the same shape the LLM path returns: { content, tool_calls }.
// The front agent delegates to internal agents and to the pharmacy peer
// exactly like the LLM path does, so the execution trace shows the real
// multi-agent graph.

const RED_FLAGS = [
  "trouble breathing", "difficulty breathing", "sesak", "chest pain", "nyeri dada",
  "faint", "pingsan", "heavy bleeding", "pendarahan hebat", "unconscious",
  "tidak sadarkan diri", "seizure", "kejang",
];

function hasRedFlag(text) {
  const t = (text || "").toLowerCase();
  return RED_FLAGS.find((f) => t.includes(f)) || null;
}

function looksLikeSymptoms(text) {
  const t = (text || "").toLowerCase();
  return /(fever|demam|cough|batuk|headache|sakit kepala|rash|ruam|diarrhea|diare|vomit|muntah|pain|sakit|cold|flu|pilek|sore throat|sakit tenggorokan|dizzy|pusing|nausea|mual|baby|bayi|child|anak)/.test(t);
}

function looksLikeBooking(text) {
  const t = (text || "").toLowerCase();
  return /(book|booking|appointment|janji|daftar|visit|kunjungan)/.test(t);
}

function looksLikeFacility(text) {
  const t = (text || "").toLowerCase();
  return /(nearest|terdekat|clinic|klinik|hospital|rumah sakit|puskesmas|posyandu|where|dimana|open|buka|facility|fasilitas)/.test(t);
}

function looksLikeMedicine(text) {
  const t = (text || "").toLowerCase();
  return /(paracetamol|amoxicillin|oralit|ors|vitamin|obat|medicine|stock|stok|apotek|pharmacy|available|tersedia)/.test(t);
}

export function medicineName(text) {
  const t = (text || "").toLowerCase();
  for (const m of ["paracetamol", "amoxicillin", "oralit", "vitamin a", "albendazole", "salbutamol"]) {
    if (t.includes(m)) return m;
  }
  return "paracetamol";
}

function toolCall(id, name, args) {
  return { content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

function lastToolResult(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "tool") {
      try { return JSON.parse(messages[i].content); } catch { return { text: messages[i].content }; }
    }
  }
  return null;
}

export function createDemoEngine(helpers) {
  const { getFacilities, getSlots, bookVisit, getStock } = helpers;

  function triageAssessment(text) {
    const flag = hasRedFlag(text);
    if (flag) {
      return { urgency: "urgent", red_flags: [flag], guidance: `"${flag}" is a red-flag symptom. Go to the nearest hospital emergency unit now (RSUD Majalengka, 18.5 km, emergency 24h) or call emergency services. Do not wait for a booked visit.`, next_step: "Go to the hospital emergency unit now." };
    }
    if (/fever|demam/.test((text || "").toLowerCase()) && /(3 days|three days|3 hari|lebih dari 3)/.test((text || "").toLowerCase())) {
      return { urgency: "see-health-worker-soon", red_flags: [], guidance: "A fever lasting more than 3 days needs a check at the health post. Rest, drink water often, and keep the fever down with paracetamol as directed on the pack.", next_step: "Visit the health post." };
    }
    return { urgency: "see-health-worker-soon", red_flags: [], guidance: "Based on what you described, the health post should check you in person. Rest, drink water often, and avoid heavy work.", next_step: "Visit the health post." };
  }

  async function demo({ messages, tools, depth, agent }) {
    const toolNames = (tools || []).map((t) => t.function.name);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const text = (lastUser && lastUser.content) || "";

    // --- Peer network turn: the pharmacy assistant answers from public stock data.
    if (agent === "apotek_assistant") {
      const med = medicineName(text);
      const stock = await getStock(med);
      if (!stock) return { content: `I could not check stock for "${med}" right now. The pharmacy peer publishes its stock list publicly; please try again in a moment.` };
      const line = stock.in_stock
        ? `Yes — **${stock.name} ${stock.strength}** is in stock at **${stock.pharmacy}**: ${stock.quantity} ${stock.unit} available at Rp${stock.price_idr.toLocaleString("id-ID")} per ${stock.unit}.`
        : `Sorry — **${stock.name} ${stock.strength}** is out of stock at **${stock.pharmacy}** right now. The next restock is ${stock.restock}.`;
      return { content: `${line}\n\nSource: Apotek SehatDesa peer network (public stock list, updated ${stock.updated}).` };
    }

    // --- Internal agent turns (delegated by the front agent).
    if (depth > 0) {
      if (agent === "triage_agent") {
        const a = triageAssessment(text);
        return { content: JSON.stringify(a) };
      }
      if (agent === "facility_agent") {
        const list = await getFacilities({ area: "", care_needed: "general", open_now: false });
        const rows = list.result.slice(0, 3).map((f) => `- **${f.name}** (${f.type}) — ${f.distance_km} km, ${f.hours}, ${f.phone}`).join("\n");
        return { content: `Nearest facilities:\n${rows}` };
      }
      return { content: "I can help with symptom triage, finding the nearest clinic, and booking a visit." };
    }

    // --- Front-agent turn: if a tool just answered, compose the final reply.
    const toolResult = lastToolResult(messages);
    if (toolResult) {
      // An internal agent answers in `text` (possibly a JSON assessment);
      // a site action answers in `result`.
      if (typeof toolResult.text === "string") {
        let parsed = null;
        try { parsed = JSON.parse(toolResult.text); } catch { parsed = null; }
        if (parsed && parsed.urgency) {
          const head = parsed.urgency === "urgent" ? "**Urgent — go now.**" : "**See a health worker soon.**";
          return { content: `${head}\n\n${parsed.guidance}\n\nWatch for red flags: trouble breathing, chest pain, fainting, or heavy bleeding — if any appear, go to the hospital now.\n\nThis is guidance only, not a diagnosis. Shall I find the nearest open clinic for you?` };
        }
        return { content: toolResult.text };
      }
      if (toolResult.ok === false) return { content: `I could not complete that: ${toolResult.reason || "the site refused."}` };
      let inner = toolResult.result !== undefined ? toolResult.result : toolResult;
      // Tolerate one extra envelope layer from a site-action handler.
      if (inner && typeof inner === "object" && inner.status && inner.result !== undefined) inner = inner.result;
      if (typeof inner === "string") return { content: inner };
      if (inner && inner.urgency) {
        const head = inner.urgency === "urgent"
          ? "**Urgent — go now.**"
          : "**See a health worker soon.**";
        return { content: `${head}\n\n${inner.guidance}\n\nWatch for red flags: trouble breathing, chest pain, fainting, or heavy bleeding — if any appear, go to the hospital now.\n\nThis is guidance only, not a diagnosis. Shall I find the nearest open clinic for you?` };
      }
      if (inner && inner.visit_id) {
        return { content: `Booked! Your visit is confirmed:\n\n- Facility: ${inner.facility_name}\n- Date: ${inner.date}, ${inner.time}\n- Visitor: ${inner.visitor_name}\n- Visit ID: **${inner.visit_id}**\n\nPlease arrive 10 minutes early and bring your ID. Show this visit ID at the desk.` };
      }
      if (inner && inner.slots) {
        const list = inner.slots.slice(0, 4).map((s) => `- ${s}`).join("\n");
        return { content: `Here are the free visit slots at **${inner.facility_name}** for ${inner.date}:\n${list}\n\nReply with the time you want (for example "09:00") and your name, and I will book it. The browser will ask you to confirm before anything is written.` };
      }
      return { content: typeof inner === "object" ? JSON.stringify(inner) : String(inner) };
    }

    // --- Front-agent turn: route the visitor's message.
    if (hasRedFlag(text)) return toolCall("call_triage_1", "triage_agent", { symptoms: text });
    if (looksLikeMedicine(text) && toolNames.includes("apotek_stock")) {
      return toolCall("call_peer_1", "apotek_stock", { request: `Is ${medicineName(text)} in stock?`, medicine: medicineName(text), quantity: 1 });
    }
    if (looksLikeMedicine(text)) {
      return { content: "Medicine stock is checked by our pharmacy peer network, which needs your approval to contact. Please approve the peer request and ask again." };
    }
    const timeMatch = text.match(/((?:0[89]|1[0-9]):[0-5][0-9])/);
    if (timeMatch && toolNames.includes("website_book_visit")) {
      const nameMatch = text.match(/(?:name is|nama saya|i am|i'm)\s+([A-Za-z ]+)/i);
      return toolCall("call_book_1", "website_book_visit", { facility_id: "PKM-01", date: "tomorrow", time: timeMatch[1], visitor_name: nameMatch ? nameMatch[1].trim() : "Visitor" });
    }
    if (looksLikeBooking(text) && toolNames.includes("website_get_visit_slots")) {
      return toolCall("call_slots_1", "website_get_visit_slots", { facility_id: "PKM-01", date: "tomorrow" });
    }
    if (looksLikeFacility(text) && toolNames.includes("facility_agent")) {
      return toolCall("call_facility_1", "facility_agent", { area: "", care_needed: "general", open_now: false });
    }
    if (looksLikeSymptoms(text) && toolNames.includes("triage_agent")) {
      return toolCall("call_triage_1", "triage_agent", { symptoms: text });
    }
    return { content: "Hello! I am the SehatDesa health-post assistant. I can:\n- Check symptoms and tell you how urgent they look\n- Find the nearest open clinic\n- Book a visit\n- Ask our pharmacy peer whether a medicine is in stock\n\nWhat do you need? (Try: \"I have a fever and a cough for two days.\")" };
  }

  return demo;
}
