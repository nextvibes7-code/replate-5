/* Gemini adapter for REPLATE.
 * Exposes the same interface app.js already uses from window.claude "sample":
 *   sample(input, { onText, images })  -> Promise<{ text }>   (input: string or [{role, content}])
 *   sample.json(prompt, { images })    -> Promise<object>
 *   sample.limits()                    -> Promise<{ images: boolean }>
 * Errors are thrown as { code } objects using the same codes app.js already maps to messages.
 */
(function () {
  const API = "https://generativelanguage.googleapis.com/v1beta/models/";

  const blobToBase64 = blob => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1]);
    fr.onerror = () => reject({ code: "image_rejected" });
    fr.readAsDataURL(blob);
  });

  async function imageParts(images) {
    const parts = [];
    for (const img of images || []) {
      parts.push({ inline_data: { mime_type: img.type || "image/jpeg", data: await blobToBase64(img) } });
    }
    return parts;
  }

  // Accepts a plain prompt string or the chat's [{ role, content }] array.
  async function toContents(input, images) {
    const turns = typeof input === "string"
      ? [{ role: "user", content: input }]
      : input.map(m => ({ role: m.role === "assistant" ? "model" : "user", content: String(m.content ?? "") }));
    const contents = turns.map(t => ({ role: t.role, parts: [{ text: t.content }] }));
    if (images?.length) {
      const last = [...contents].reverse().find(c => c.role === "user") || contents[contents.length - 1];
      last.parts.push(...await imageParts(images));
    }
    return contents;
  }

  function mapHttpError(status, body) {
    if (status === 400 || status === 401 || status === 403) return { code: "key_rejected", detail: body };
    if (status === 429) return { code: "rate_limited", detail: body };
    if (status === 413) return { code: "prompt_too_large", detail: body };
    return { code: "upstream_error", detail: body };
  }

  async function run(cfg, input, { onText, images, json } = {}) {
    if (!cfg?.apiKey) throw { code: "not_declared" };
    const body = {
      contents: await toContents(input, images),
      generationConfig: { maxOutputTokens: 8192, temperature: 0.7, ...(json ? { responseMimeType: "application/json" } : {}) }
    };
    let res;
    try {
      res = await fetch(`${API}${encodeURIComponent(cfg.model || "gemini-2.5-flash")}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": cfg.apiKey },
        body: JSON.stringify(body)
      });
    } catch { throw { code: "upstream_error" }; }
    if (!res.ok) {
      let detail = ""; try { detail = (await res.json())?.error?.message || ""; } catch {}
      throw mapHttpError(res.status, detail);
    }

    let text = "", blocked = false;
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    const handle = line => {
      if (!line.startsWith("data:")) return;
      let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch { return; }
      if (ev.promptFeedback?.blockReason) blocked = true;
      const cand = ev.candidates?.[0];
      if (cand?.finishReason === "SAFETY" || cand?.finishReason === "PROHIBITED_CONTENT") blocked = true;
      const chunk = (cand?.content?.parts || []).map(p => p.text || "").join("");
      if (chunk) { text += chunk; onText?.({ text }); }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    }
    if (buf.trim()) handle(buf.trim());

    if (blocked) throw { code: "refused" };
    if (!text.trim()) throw { code: "empty_completion" };
    return text;
  }

  function makeGeminiSample(cfg) {
    const sample = async (input, opts = {}) => {
      const text = await run(cfg, input, { onText: opts.onText, images: opts.images });
      return { text };
    };
    sample.json = async (prompt, opts = {}) => {
      const raw = await run(cfg, prompt, { images: opts.images, json: true });
      const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
      try { return JSON.parse(cleaned); } catch { throw { code: "invalid_json" }; }
    };
    sample.limits = async () => ({ images: true });
    return sample;
  }

  window.makeGeminiSample = makeGeminiSample;
})();
