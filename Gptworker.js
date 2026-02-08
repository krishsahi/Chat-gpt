function detectLanguage(text) {
  if (/[\u0B00-\u0B7F]/.test(text)) return "Odia";
  if (/[\u0900-\u097F]/.test(text)) return "Hindi";
  if (/[a-zA-Z]/.test(text)) return "English";
  return "English";
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

export default {
  async fetch(request, env) {
    // CORS preflight
    if (request.method === "OPTIONS") return new Response(null, { status: 204 });

    const url = new URL(request.url);

    // Health check
    if (url.pathname === "/health") {
      return jsonResponse({ ok: true });
    }

    // Chat endpoint (with memory)
    if (url.pathname === "/chat") {
      let body = {};
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Send JSON body: { session_id, text }" }, 400);
      }

      const session_id = (body.session_id || "").toString().trim();
      const text = (body.text || "").toString().trim();

      if (!session_id) return jsonResponse({ error: "session_id is required" }, 400);
      if (!text) return jsonResponse({ error: "text is required" }, 400);

      // Route to Durable Object instance (one per session)
      const id = env.CHAT_SESSIONS.idFromName(session_id);
      const stub = env.CHAT_SESSIONS.get(id);

      // Forward request to DO
      return await stub.fetch("https://do/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id, text }),
      });
    }

    return jsonResponse(
      { error: "Not found", endpoints: ["/chat (POST)", "/health (GET)"] },
      404
    );
  },
};

// =======================
// Durable Object: ChatSessions
// =======================
export class ChatSessions {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method !== "POST" || url.pathname !== "/chat") {
      return jsonResponse({ error: "Use POST /chat" }, 405);
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400);
    }

    const session_id = (body.session_id || "").toString().trim();
    const text = (body.text || "").toString().trim();

    if (!session_id) return jsonResponse({ error: "session_id is required" }, 400);
    if (!text) return jsonResponse({ error: "text is required" }, 400);

    // Load existing conversation
    let history = (await this.state.storage.get("history")) || [];

    // Add user message
    history.push({ role: "user", content: text });

    // Keep only last N messages (to avoid huge payloads)
    const MAX_MESSAGES = 12; // last 12 messages (6 turns)
    if (history.length > MAX_MESSAGES) history = history.slice(history.length - MAX_MESSAGES);

    const lang = detectLanguage(text);

    // System instruction (controls style + language + short answer)
    const system = {
      role: "system",
      content: `Reply in ${lang} only. Keep it short, direct, and no headings or markdown.`,
    };

    // Build messages for your chatbot API
    const payload = {
      messages: [system, ...history],
    };

    // Call your chatbot API
    let apiRes;
    try {
      apiRes = await fetch("https://chatbot-ji1z.onrender.com/chatbot-ji1z", {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "User-Agent": "CF-Worker-Memory/1.0",
        },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      return jsonResponse({ error: "Chat server unreachable", detail: String(e) }, 502);
    }

    const status = apiRes.status;
    const rawText = await apiRes.text();

    if (status !== 200) {
      return jsonResponse({ error: `Chat server failed (HTTP ${status})`, raw: rawText.slice(0, 400) }, 502);
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      return jsonResponse({ error: "Invalid JSON from chat server", raw: rawText.slice(0, 400) }, 502);
    }

    let reply = data?.choices?.[0]?.message?.content || "";

    if (!reply.trim()) {
      return jsonResponse({ error: "No reply received" }, 502);
    }

    // Add assistant reply to memory
    history.push({ role: "assistant", content: reply });

    // Save updated conversation
    await this.state.storage.put("history", history);

    // Return
    return jsonResponse({
      session_id,
      language: lang,
      reply,
      messages_saved: history.length,
    });
  }
