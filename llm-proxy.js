// api/llm-proxy.js
export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const provider = req.query.provider;
  const targetUrl =
    provider === "mistral"
      ? "https://api.mistral.ai/v1/chat/completions"
      : provider === "sambanova"
        ? "https://api.sambanova.ai/v1/chat/completions"
        : provider === "nvidia"
          ? "https://integrate.api.nvidia.com/v1/chat/completions"
          : null;

  if (!targetUrl) {
    return res.status(400).json({ error: "Invalid provider" });
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: "POST",
      headers: {
        Authorization: req.headers.authorization || "",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req.body),
    });

    const data = await upstream.text();
    res.status(upstream.status).setHeader("Content-Type", "application/json").send(data);
  } catch (err) {
    res.status(500).json({ error: err.message || "Upstream proxy failed" });
  }
}