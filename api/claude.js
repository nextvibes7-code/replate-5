// Sends the site's AI requests (recipes, chat, photo checks) to Google Gemini. The key stays on the server.
// Set GEMINI_API_KEY in Vercel's Environment Variables; never put it in the page.
// (The file keeps its name so the page's /api/claude address still works.)
// gemini-2.5-flash was retired for new users; these are models the project's key can call.
const MODELS = { quick: "gemini-3.5-flash-lite", default: "gemini-3.8-flash", complex: "gemini-3.8-flash", fallback: "gemini-3.5-flash" };

function parts(c) {
  if (typeof c === "string") return [{ text: c }];
  return c.map(b => (b.type === "image"
    ? { inline_data: { mime_type: b.source.media_type, data: b.source.data } }
    : { text: b.text || "" }));
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ code: "invalid_request", message: "POST only" });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ code: "sampling_disabled", message: "The Gemini key is not set on the server." });

  const body = req.body || {};
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  if (!msgs.length) return res.status(400).json({ code: "invalid_request", message: "No messages" });
  const model = MODELS[body.tier] || MODELS.default;
  // If the model is overloaded (503), try the fallback model once.
  const models = [model, MODELS.fallback].filter((m, i, a) => m && a.indexOf(m) === i);

  const contents = msgs.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: parts(m.content) }));

  try {
    let r, data;
    for (const m of models) {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: 8192 } })
      });
      data = await r.json();
      if (r.status !== 503) break;
    }
    if (!r.ok) {
      const limited = r.status === 429;
      return res.status(limited ? 429 : 502).json({ code: limited ? "rate_limited" : "upstream_error", message: (data.error && data.error.message) || "Gemini request failed" });
    }
    const cand = (data.candidates || [])[0] || {};
    const text = ((cand.content && cand.content.parts) || []).map(p => p.text || "").join("").trim();
    if (!text) return res.status(502).json({ code: "empty_completion", message: "No text returned" });
    res.json({ text });
  } catch (e) {
    res.status(502).json({ code: "upstream_error", message: "Could not reach Gemini" });
  }
};
