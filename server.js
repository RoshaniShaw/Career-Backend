import express from "express";
import axios from "axios";
import cors from "cors";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { PDFDocument } from "pdf-lib";
import Groq from "groq-sdk";

dotenv.config();
const app = express();

// ---------- Configuration ----------
const PORT = process.env.PORT || 3000;
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
// Default to the versatile model as requested replacement for gemini-2.5-pro
const DEFAULT_MODEL = "llama-3.3-70b-versatile"; 
const FLASH_MODEL = "llama-3.1-8b-instant";

const MAX_PROMPT_CHARS = parseInt(process.env.MAX_PROMPT_CHARS || "4000", 10);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "http://localhost:5500,http://127.0.0.1:5500,http://localhost:3000,https://viscaraiassist-5e2c5.web.app")
  .split(",").map(s => s.trim());
const AXIOS_TIMEOUT = parseInt(process.env.AXIOS_TIMEOUT_MS || "180000", 10);

const groq = new Groq({ apiKey: GROQ_API_KEY });

// ---------- Middlewares ----------
app.use(express.json({ limit: "6mb" })); 
app.use(morgan("dev"));
app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.indexOf(origin) !== -1) return callback(null, true);
    console.warn("Blocked CORS origin:", origin);
    return callback(new Error("CORS not allowed"), false);
  }
}));
app.use(rateLimit({ windowMs: 60 * 1000, max: 120 }));

// ---------- Helpers ----------
function sanitizeText(t) {
  if (!t) return "";
  return String(t).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
}
function maskKey(k) {
  if (!k) return "(missing)";
  return k.slice(0, 4) + "..." + k.slice(-4);
}

// ------- buffer parsing ---------
async function extractPdfTextBestEffort(buffer) {
  try {
   
    try {
      const pdfDoc = await PDFDocument.load(buffer);
      let text = "";
      const pages = pdfDoc.getPages();
      for (const page of pages) {
        if (typeof page.getTextContent === "function") {
          try {
            const content = await page.getTextContent();
            if (content && typeof content.items !== "undefined") {
              const pageText = (content.items || []).map(i => {
                if (typeof i.str === "string") return i.str;
                return String(i).replace(/\s+/g, " ");
              }).join(" ");
              text += pageText + "\n";
            }
          } catch (e) { 
          }
        }
      }
      if (typeof text === "string" && text.trim().length > 10) {
        return text.replace(/\s+/g, " ").trim();
      }
    } catch (e) {
    }

    // --------- Imports dynamically pdf-parse and parse the buffer directly ----------
    try {
      const mod = await import("pdf-parse");
      const pdfParse = mod.default || mod;
      const parsed = await pdfParse(buffer);
      if (parsed && parsed.text) {
        return String(parsed.text || "").replace(/\s+/g, " ").trim();
      }
    } catch (e) {
      console.warn("pdf-parse fallback failed:", e?.message || e);
    }

    // ----------- trying to decode some text which pdf contains -----------
    try {
      const maybeText = buffer.toString("utf8");
      if (maybeText && maybeText.length > 20) {
        return maybeText.replace(/\s+/g, " ").trim().slice(0, 20000);
      }
    } catch (e) {
    }

    return ""; 
  } catch (err) {
    console.warn("extractPdfTextBestEffort error:", err?.message || err);
    return "";
  }
}

// ---------- Helpers ----------
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// --------- Call Groq API with simple retry or backoff for transient errors ----------
async function callGroqWithRetries(messages, model, opts = {}) {
  const totalAttempts = typeof opts.attempts === 'number' ? opts.attempts : 3;
  const retryDelayMs = typeof opts.delayMs === 'number' ? opts.delayMs : 2000;

  let lastErr = null;
  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    try {
      const completion = await groq.chat.completions.create({
        messages: messages,
        model: model,
      });
      return completion.choices[0]?.message?.content || "";
    } catch (e) {
      lastErr = e;
      // --------- If it's a client error do not retry ---------
      const status = e.status || e.statusCode;
      if (status && status >= 400 && status < 500 && status !== 429) {
        throw e;
      }

      // ----------- If this is the last attempt then break and rethrow below -----------
      if (attempt === totalAttempts) break;
      console.warn(`Groq call attempt ${attempt} failed (${status || e.code || e.message}). Retrying in ${retryDelayMs}ms...`);
      await sleep(retryDelayMs);
    }
  }

  // ---------If all attempts failed then throw the last error ----------
  throw lastErr;
}

// --------- GitHub link summary helper -----------
async function fetchGitHubSummary(gitUrl) {
  try {
    const u = new URL(gitUrl);
    if (!u.hostname.includes("github.com")) return "";
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length === 0) return "";

    // --------- Username only ----------
    if (parts.length === 1) {
      const username = parts[0];
      const reposResp = await axios.get(`https://api.github.com/users/${username}/repos?per_page=5&sort=pushed`, { timeout: AXIOS_TIMEOUT });
      const repos = reposResp.data || [];
      let collected = `GitHub user ${username}. Top repos: ${repos.map(r => r.name).slice(0, 5).join(", ")}. `;
      if (repos.length > 0) {
        const repo = repos[0];
        try {
          const readmeResp = await axios.get(
            `https://api.github.com/repos/${username}/${repo.name}/readme`,
            { headers: { Accept: "application/vnd.github.v3.raw" }, timeout: AXIOS_TIMEOUT }
          );
          collected += `Top repo (${repo.name}) README excerpt: ${String(readmeResp.data).slice(0, 1200)}`;
        } catch (e) { /* ignore readme fetch errors */ }
      }
      return collected;
    }

    // --------- owner repo ---------
    if (parts.length >= 2) {
      const owner = parts[0], repo = parts[1];
      try {
        const readmeResp = await axios.get(
          `https://api.github.com/repos/${owner}/${repo}/readme`,
          { headers: { Accept: "application/vnd.github.v3.raw" }, timeout: AXIOS_TIMEOUT }
        );
        return `GitHub repo ${owner}/${repo} README excerpt: ${String(readmeResp.data).slice(0, 5000)}`;
      } catch (e) {
        try {
          const meta = await axios.get(`https://api.github.com/repos/${owner}/${repo}`, { timeout: AXIOS_TIMEOUT });
          return `GitHub repo ${owner}/${repo}: ${meta.data?.description || ""}`;
        } catch (e2) { return ""; }
      }
    }
    return "";
  } catch (err) {
    console.warn("fetchGitHubSummary error:", err?.message || err);
    return "";
  }
}

// ---------- Health ----------
app.get("/", (req, res) => res.send("Groq proxy running. POST /api/groq"));
app.get("/health", (req, res) => res.json({
  status: "ok",
  now: new Date().toISOString(),
  key: GROQ_API_KEY ? maskKey(GROQ_API_KEY) : "(not-set)",
  axiosTimeoutMs: AXIOS_TIMEOUT
}));

// ---------- General Gemini proxy (Migrated to Groq) ----------
app.post("/api/groq", async (req, res) => {
  try {
    if (!GROQ_API_KEY) return res.status(500).json({ error: "Missing GROQ_API_KEY" });

    // ------- Accept `prompt` and optional `model` in the request body -----------
    let clientPrompt = req.body?.prompt || "";
    clientPrompt = sanitizeText(clientPrompt);
    if (!clientPrompt) return res.status(400).json({ error: "Empty prompt" });

    // ---------- Map Gemini models to Groq models ------------
    // "gemini-2.5-pro" -> "Llama-3.3-70b-versatile"
    // "gemini-2.5-flash" -> "Llama-3.1-8b-instant"
    
    let requestedModel = String(req.body?.model || "").trim();
    let modelToUse = DEFAULT_MODEL;

    if (requestedModel === "gemini-2.5-flash") {
      modelToUse = FLASH_MODEL;
    } else if (requestedModel === "gemini-2.5-pro") {
      modelToUse = DEFAULT_MODEL;
    } else {
       // Fallback or use requested if it's already a Groq model?
       // For safety, let's stick to the mapped defaults if unknown, or allow pass-through if it looks like a llama model.
       if (requestedModel.toLowerCase().includes("llama")) {
         modelToUse = requestedModel;
       }
    }

    const messages = [{ role: "user", content: clientPrompt }];

    // ---------- use retries wrapper -----------
   const text = await callGroqWithRetries(messages, modelToUse, { attempts: 3, delayMs: 3000 });
   return res.json({ reply: text });

  } catch (err) {
    console.error("Groq proxy error:", err?.message || err);
    if (err.status) {
      console.error(" Groq response status:", err.status);
    }
    return res.status(500).json({ error: "Groq API error", details: err.message || String(err) });
  }
});

// ---------- returns only the extracted text from resume summary ------------
app.post("/api/uploadResume", async (req, res) => {
  try {
    if (!GROQ_API_KEY) {
      // --------- we return extracted text so frontend can call api -----------
      console.warn("Warning: GROQ_API_KEY not set");
    }
    const { filename, mime, dataURL, answers } = req.body || {};
    const resume_or_link = answers?.resume_or_link || "";

    // ---------- If user provids a GitHub Url then fetch summary via server and return it ----------
    if ((!filename || !dataURL) && resume_or_link && /^https?:\/\//i.test(resume_or_link)) {
      if (resume_or_link.toLowerCase().includes("github.com")) {
        const ghSummary = await fetchGitHubSummary(resume_or_link);
        return res.json({ source: "github", resumeSummary: ghSummary || "", extractedText: "" });
      }
      // ----------- LinkedIn scraping intentionally not supported for TOS reasons -----------
      return res.status(400).json({ error: "LinkedIn scraping not supported. Please paste profile text or upload resume." });
    }

    // ------------ File upload path ------------
    if (!filename || !dataURL) return res.status(400).json({ error: "Missing file" });
    const m = String(dataURL).match(/^data:(.+);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: "Invalid dataURL" });

    const fileMime = (m[1] || mime).toLowerCase();
    const fileBuffer = Buffer.from(m[2], "base64");

    console.log("📂 uploadResume: file received", {
      name: filename,
      mime: fileMime,
      size: fileBuffer.length,
      isBuffer: Buffer.isBuffer(fileBuffer)
    });

    // ----------- Extract text ----------
    let extractedText = "";
    if (fileMime.includes("pdf") || filename.toLowerCase().endsWith(".pdf")) {
      extractedText = await extractPdfTextBestEffort(fileBuffer);
    } else {
      // ----------- Trying to decode plain text so that frontend should send plain text if possible -----------
      try {
        extractedText = fileBuffer.toString("utf8");
      } catch (e) {
        extractedText = "";
      }
    }

    const extractedTrim = String(extractedText || "").slice(0, 15000);

    // ----------- Summarize resume using Groq only if we have the key available -----------
    let resumeSummary = "";
    if (extractedTrim) {
      const summarizationPrompt = `Summarize this resume into 3–6 sentences. Include name, current title, years experience, key skills, and top projects. Max 120 words.\n\n${extractedTrim}`;
      try {
        if (GROQ_API_KEY) {
            const messages = [{ role: "user", content: summarizationPrompt }];
            resumeSummary = await callGroqWithRetries(messages, DEFAULT_MODEL, { attempts: 3, delayMs: 3000 });
        } else {
          // -------- If no key on server then just return a simple truncated excerpt as summary ----------
          resumeSummary = extractedTrim.slice(0, 600);
        }
      } catch (e) {
        console.warn("summarization failed on server:", e?.message || e);
        resumeSummary = extractedTrim.slice(0, 600);
      }
    }

    // ----------- only return extractedText and resumeSummary where frontend will call API for suggestions -------------
    return res.json({ source: "upload", resumeSummary, extractedText: extractedTrim });
  } catch (err) {
    console.error("uploadResume error:", err?.message || err);
    return res.status(500).json({ error: "uploadResume error", details: err.message || String(err) });
  }
});

// ----------- Skill Gap Analysis -----------------
app.post("/api/skillGap", async (req, res) => {
  try {
    if (!GROQ_API_KEY) return res.status(500).json({ error: "Missing GROQ_API_KEY" });
    const { answers, role, resumeSummary } = req.body || {};
    if (!role) return res.status(400).json({ error: "Missing role" });

    const compact = answers && typeof answers === "object"
      ? Object.entries(answers).map(([k, v]) => `${k}:${v}`).join(" | ")
      : "";
    let prompt = `You are a career skill-gap analyst.
User survey: ${compact}
Target role: ${role}
Resume summary: ${resumeSummary || "N/A"}

Task:
1) Output EXACTLY one JSON object with keys:
{
 "currentSkills": ["..."],
 "skillsToLearn": ["..."],
 "matchPercent": 0-100
}
2) After the JSON, write 1–2 plain sentences explaining top 2 missing skills and one quick action to start.`;

    const messages = [{ role: "user", content: prompt }];
    const reply = await callGroqWithRetries(messages, DEFAULT_MODEL, { attempts: 3, delayMs: 3000 });
    
    return res.json({ reply });
  } catch (err) {
    console.error("skillGap error:", err?.message || err);
    return res.status(500).json({ error: "skillGap error", details: err.message || String(err) });
  }
});

app.listen(PORT, () => console.log(`✅ Server running on http://localhost:${PORT}`));
