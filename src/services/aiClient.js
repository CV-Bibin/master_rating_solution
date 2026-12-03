// src/services/aiClient.js
import { GoogleGenAI } from "@google/genai";

// ==========================================
// 1. API KEY SETUP & PARSING
// ==========================================
const groqKeysString =
  import.meta.env.VITE_GROQ_API_KEYS ||
  import.meta.env.GROQ_API_KEYS ||
  import.meta.env.VITE_GROQ_API_KEY ||
  "";

const openRouterKeysString =
  import.meta.env.VITE_OPENROUTER_API_KEYS ||
  import.meta.env.VITE_OPENROUTER_API_KEY ||
  "";

const geminiKeysString =
  import.meta.env.VITE_GEMINI_API_KEYS ||
  import.meta.env.VITE_GEMINI_API_KEY ||
  "";

const groqApiKeys = groqKeysString.split(",").map((key) => key.trim()).filter(Boolean);
const openRouterApiKeys = openRouterKeysString.split(",").map((key) => key.trim()).filter(Boolean);
const geminiApiKeys = geminiKeysString.split(",").map((key) => key.trim()).filter(Boolean);

let currentGroqClientIndex = 0;
let currentOpenRouterClientIndex = 0;
let currentGeminiClientIndex = 0;

const deadOpenRouterKeys = new Set(); // Skips 401/403 keys for the rest of the session
const deadGeminiKeys = new Set();     // Skips 401/403 keys for the rest of the session

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ==========================================
// HELPER: VALIDATE JSON BEFORE ACCEPTING RESPONSE
// Prevents broken JSON from ever reaching UserProAiWindow.jsx
// ==========================================
function extractAndValidateJson(rawText) {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("Model returned empty text.");
  }

  let cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/```json/gi, "")
    .replace(/```/gi, "")
    .replace(/,\s*([}\]])/g, "$1")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("No JSON object found in model response.");
  }

  cleaned = cleaned.substring(start, end + 1);

  // Throws SyntaxError if malformed so the load balancer automatically fails over
  JSON.parse(cleaned);
  return cleaned;
}

// ==========================================
// 2. GROQ API HANDLER (PRIMARY FOR STEP 1 & STEP 2)
// ==========================================
const callGroq = async (prompt) => {
  const totalKeys = groqApiKeys.length;
  let lastGroqError = null;

  for (let i = 0; i < totalKeys; i++) {
    const keyIndex = (currentGroqClientIndex + i) % totalKeys;
    const key = groqApiKeys[keyIndex];

    try {
      console.log(`🚀 Trying Groq (Qwen 3.8 27B) | Key ${keyIndex + 1}/${totalKeys}`);

      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "qwen/qwen3.8-27b",
          messages: [{ role: "user", content: prompt }],
          temperature: 0.1,
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        const errorObj = new Error(`Groq Error (${response.status}): ${errText}`);
        errorObj.status = response.status;
        throw errorObj;
      }

      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content || !content.trim()) {
        throw new Error("Groq returned an empty response.");
      }

      currentGroqClientIndex = (keyIndex + 1) % totalKeys;
      console.log(`✅ SUCCESS: Groq (Qwen 3.8 27B) | Key ${keyIndex + 1}`);
      return content;
    } catch (error) {
      lastGroqError = error;
      console.warn(`⚠️ Groq Key ${keyIndex + 1} failed (${error.status || error.message}).`);
      if (error.status === 413) {
        throw error;
      }
    }
  }

  currentGroqClientIndex = (currentGroqClientIndex + 1) % totalKeys;
  throw lastGroqError;
};

// ==========================================
// 3. OPENROUTER HANDLER (FAST MODELS FIRST + RESPONSE HEALING + JSON VALIDATION)
// ==========================================
const callOpenRouter = async (prompt) => {
  const openRouterModels = (
    import.meta.env.VITE_OPENROUTER_MODELS ||
    [
      "nvidia/nemotron-3.5-super-vl:free",       // Fast (~80 tok/s), 100% uptime, clean JSON
      "baidu/ernie-5.5-flash-preview:free",      // Very fast (~100-200 tok/s), 1M context
      "google/gemma-4-31b-it:free",              // Fast dense 31B, strong Malayalam/Hindi
      "nvidia/nemotron-3-ultra-550b-a55b:free",  // Deep reasoning backup (slower)
      "google/gemma-4-26b-a4b-it:free",          // Final fast fallback
    ].join(",")
  )
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  const totalKeys = openRouterApiKeys.length;
  let lastOpenRouterError = null;

  for (let mIdx = 0; mIdx < openRouterModels.length; mIdx++) {
    const model = openRouterModels[mIdx];
    let triedAnyKeyForModel = false;

    for (let kOffset = 0; kOffset < totalKeys; kOffset++) {
      const keyIndex = (currentOpenRouterClientIndex + kOffset) % totalKeys;
      if (deadOpenRouterKeys.has(keyIndex)) continue;
      triedAnyKeyForModel = true;

      const key = openRouterApiKeys[keyIndex];

      try {
        console.log(
          `🌐 [OpenRouter ${mIdx + 1}/${openRouterModels.length}] Trying ${model} | Key ${keyIndex + 1}/${totalKeys}`
        );

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 35000); // 35s max per model so UI never hangs

        let response;
        try {
          response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${key}`,
              "Content-Type": "application/json",
              "HTTP-Referer": typeof window !== "undefined" ? window.location.origin : "http://localhost",
              "X-Title": "Rater Pro Workspace",
            },
            body: JSON.stringify({
              model,
              messages: [
                {
                  role: "system",
                  content:
                    "You are a strict JSON generator. Return ONLY one valid RFC 8259 JSON object with no markdown, no comments, and properly escaped quotes inside all string values.",
                },
                { role: "user", content: prompt },
              ],
              temperature: 0.1,
              max_tokens: 6144,
              response_format: { type: "json_object" },
              plugins: [{ id: "response-healing" }],
              reasoning: { effort: "low", exclude: true },
            }),
          });
        } finally {
          clearTimeout(timeoutId);
        }

        if (!response.ok) {
          const errText = await response.text();
          const errorObj = new Error(`OpenRouter Error (${response.status}): ${errText}`);
          errorObj.status = response.status;
          throw errorObj;
        }

        const data = await response.json();
        const choice = data?.choices?.[0];
        const content = choice?.message?.content;

        if (choice?.finish_reason === "length") {
          throw new Error(`OpenRouter (${model}) truncated response (finish_reason: length).`);
        }

        // Validate JSON syntax before accepting; broken JSON automatically moves to next model!
        const validJson = extractAndValidateJson(content);

        currentOpenRouterClientIndex = (keyIndex + 1) % totalKeys;
        console.log(`✅ SUCCESS (Valid JSON): OpenRouter (${model}) | Key ${keyIndex + 1}`);
        return validJson;
      } catch (error) {
        lastOpenRouterError = error;
        const status = error?.status ?? null;
        const isTimeout = error?.name === "AbortError";
        const isBadJson =
          error instanceof SyntaxError ||
          String(error?.message || "").includes("JSON") ||
          String(error?.message || "").includes("truncated");

        console.warn(
          `⚠️ OpenRouter (${model}) Key ${keyIndex + 1} failed (${isTimeout ? "35s Timeout" : status || error.message}).`
        );

        if (status === 401 || status === 403) {
          deadOpenRouterKeys.add(keyIndex);
        } else if (
          isTimeout ||
          isBadJson ||
          status === 404 ||
          status === 400 ||
          status === 502 ||
          status === 503
        ) {
          // Slow/broken/unavailable model — move straight to the next model
          break;
        } else if (status === 429) {
          await delay(800);
        }
      }
    }

    if (!triedAnyKeyForModel) {
      throw new Error("All OpenRouter API keys returned 401/403 (invalid or restricted).");
    }
  }

  throw lastOpenRouterError;
};

// ==========================================
// 4. GEMINI API HANDLER (FINAL BACKUP IF BOTH GROQ & OPENROUTER FAIL)
// ==========================================
const getGeminiClient = (keyIndex) => {
  if (geminiApiKeys.length === 0) throw new Error("No Gemini API keys configured.");
  const key = geminiApiKeys[keyIndex];
  if (!key) throw new Error(`Gemini API key ${keyIndex + 1} does not exist.`);
  return new GoogleGenAI({ apiKey: key });
};

const callGeminiCascade = async (prompt) => {
  const modelCascade = (
    import.meta.env.VITE_GEMINI_MODELS ||
    "gemini-3.5-flash-lite,gemini-3.8-flash,gemini-3.6-flash,gemini-3.1-flash-lite"
  )
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);

  let lastGeminiError = null;

  for (let mIdx = 0; mIdx < modelCascade.length; mIdx++) {
    const currentModel = modelCascade[mIdx];
    const totalKeys = geminiApiKeys.length;
    let triedAnyKeyForModel = false;

    for (let kOffset = 0; kOffset < totalKeys; kOffset++) {
      const keyIndex = (currentGeminiClientIndex + kOffset) % totalKeys;
      if (deadGeminiKeys.has(keyIndex)) continue;
      triedAnyKeyForModel = true;

      try {
        console.log(
          `[Gemini Final Backup | Model ${mIdx + 1}/${modelCascade.length}] Trying ${currentModel} | API Key ${keyIndex + 1}/${totalKeys}`
        );

        const ai = getGeminiClient(keyIndex);
        const apiConfig = {
          responseMimeType: "application/json",
        };

        if (import.meta.env.VITE_ENABLE_GEMINI_SEARCH === "true") {
          apiConfig.tools = [{ googleSearch: {} }];
        }

        const response = await ai.models.generateContent({
          model: currentModel,
          contents: prompt,
          config: apiConfig,
        });

        if (!response || !response.text) {
          throw new Error("Gemini returned an empty response.");
        }

        currentGeminiClientIndex = (keyIndex + 1) % totalKeys;
        console.log(`✅ SUCCESS: ${currentModel} | API Key ${keyIndex + 1}`);
        return response.text;
      } catch (error) {
        lastGeminiError = error;
        const status = error?.status ?? error?.response?.status ?? error?.error?.code ?? null;
        const message = error?.message || "Unknown error";

        if (status === 404 || status === 400) {
          console.warn(`🛑 Model [${currentModel}] rejected (${status}). Moving to next model...`);
          break;
        } else if (status === 401 || status === 403) {
          console.warn(`🛑 Key ${keyIndex + 1} Restricted (${status}). Blacklisting & rotating...`);
          deadGeminiKeys.add(keyIndex);
        } else if (status === 429 || status === 503) {
          const isQuotaExhausted =
            message.toLowerCase().includes("quota") ||
            message.toLowerCase().includes("resource_exhausted");
          if (isQuotaExhausted) {
            console.warn(
              `🛑 Key ${keyIndex + 1} exhausted on [${currentModel}]. Trying next key...`
            );
          } else {
            console.warn(`⚠️ Rate Limited (${status}) on Key ${keyIndex + 1}. Waiting 1.5s...`);
            await delay(1500);
          }
        } else {
          console.error(`❌ Unhandled Gemini Error on Key ${keyIndex + 1}: ${message}`);
        }
      }
    }

    if (!triedAnyKeyForModel) {
      throw new Error("All Gemini API keys returned 401/403 (invalid or restricted).");
    }

    console.warn(`🔄 All keys exhausted for [${currentModel}]. Switching to next Gemini model...`);
  }

  throw lastGeminiError || new Error("All Gemini models and keys failed.");
};

// ==========================================
// MASTER MULTI-PROVIDER AUTO-HEALING EXECUTOR
// - First Steps (Step 1 & 2): Groq -> OpenRouter -> Gemini
// - Last Step (Step 3):       OpenRouter -> Groq -> Gemini
// ==========================================
export const executeWithAutoHealing = async (prompt) => {
  let lastError = null;
  const estimatedTokens = Math.ceil(prompt.length / 3.5);
  const isFinalStep =
    prompt.includes("STEP 3 (FINAL RELEVANCE EVALUATION)") ||
    prompt.includes("executing STEP 3");

  console.log("==============================================");
  console.log(
    `⚖️ LOAD BALANCER | ${isFinalStep ? "FINAL STEP (Step 3)" : "FIRST STEPS (Step 1/2)"} | Est. Input: ~${estimatedTokens} tokens`
  );
  console.log(
    `Groq Keys: ${groqApiKeys.length} | OpenRouter Keys: ${openRouterApiKeys.length} | Gemini Keys: ${geminiApiKeys.length}`
  );
  console.log("==============================================");

  const providerOrder = isFinalStep
    ? [
        { name: "OpenRouter", enabled: openRouterApiKeys.length > 0, fn: callOpenRouter },
        { name: "Groq", enabled: groqApiKeys.length > 0, fn: callGroq },
        { name: "Gemini", enabled: geminiApiKeys.length > 0, fn: callGeminiCascade },
      ]
    : [
        { name: "Groq", enabled: groqApiKeys.length > 0, fn: callGroq },
        { name: "OpenRouter", enabled: openRouterApiKeys.length > 0, fn: callOpenRouter },
        { name: "Gemini", enabled: geminiApiKeys.length > 0, fn: callGeminiCascade },
      ];

  for (const provider of providerOrder) {
    if (!provider.enabled) continue;
    try {
      return await provider.fn(prompt);
    } catch (error) {
      lastError = error;
      console.warn(
        `🛑 ${provider.name} failed (${error.status || error.message}). Failing over to next provider...`
      );
    }
  }

  throw new Error(
    `CRITICAL: Workflow failed across Groq, OpenRouter, and Gemini. Last error: ${lastError?.message}`
  );
};