// server/index.js
import express from "express";
import cors from "cors";
import OpenAI from "openai";
import dotenv from "dotenv";
import { google } from "googleapis";
import session from "express-session";
 

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5001;

// OpenRouter uses OpenAI-compatible API — just swap baseURL + key
const client = new OpenAI({
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: "https://openrouter.ai/api/v1",
  defaultHeaders: {
    "HTTP-Referer": process.env.CLIENT_URL || "http://localhost:5173",
    "X-Title": "AutoReach AI",
  },
});

const MODEL = process.env.AI_MODEL || "openai/gpt-oss-120b:free";

app.set("trust proxy", 1); 

app.use(session({
  secret: process.env.SESSION_SECRET || "autoreach-secret-key",
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: true,        // ← must be true on HTTPS (Render uses HTTPS)
    sameSite: "none",    // ← required for cross-origin cookies
    maxAge: 24 * 60 * 60 * 1000,
  }, // 1 day
}));

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI // e.g. http://localhost:5000/auth/google/callback
);

const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/userinfo.email",
];

app.use(cors({
  origin: process.env.CLIENT_URL || "http://localhost:5173",
  credentials: true,
}));

app.use(express.json({ limit: "50mb" }));

// ─── Health check ─────────────────────────────────────────────────────────────
app.get("/api/health", (_, res) => res.json({ status: "ok" }));

// ─── Generate Email ───────────────────────────────────────────────────────────

app.get("/auth/google", (req, res) => {
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: GMAIL_SCOPES,
    prompt: "consent",
  });
  res.redirect(authUrl);
});

app.post("/api/send-email", async (req, res) => {
  const { to, subject, body, isTest , resumeBase64, resumeFileName } = req.body;
 
  if (!req.session?.gmailTokens) {
    return res.status(401).json({ error: "Gmail not connected. Please connect your Gmail account first." });
  }

  console.log("Session tokens:", req.session?.gmailTokens ? "EXISTS" : "MISSING");
  console.log("Session email:", req.session?.gmailEmail);
 
  try {
    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI
    );
    oauth2Client.setCredentials(req.session.gmailTokens);
 
    // Auto-refresh expired tokens
    oauth2Client.on("tokens", (tokens) => {
      if (tokens.refresh_token) req.session.gmailTokens = { ...req.session.gmailTokens, ...tokens };
    });
 
    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
 
    // Test emails go to yourself
    const recipient = isTest ? req.session.gmailEmail : to;
 
    // Build RFC 2822 message
    const encodedSubject = `=?UTF-8?B?${Buffer.from((isTest ? "[TEST] " : "") + subject).toString("base64")}?=`;
    const boundary = "AutoReachBoundary";

    const messageParts = [
    `To: ${recipient}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",      // ← missing
    "Content-Transfer-Encoding: base64",            // ← missing
    "",
    Buffer.from(
      `<!DOCTYPE html>
      <html>
      <body style="margin:0; background:#ffffff;font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#1a1a1a;">
        ${body
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/\n/g, "<br>")}
      </body>
      </html>`
).toString("base64")
  ];

  if (resumeBase64) {
  messageParts.push(
    `--${boundary}`,
    "Content-Type: application/pdf",
    `Content-Disposition: attachment; filename="${resumeFileName || "Resume.pdf"}"`,
    "Content-Transfer-Encoding: base64",
    "",
    resumeBase64,
    `--${boundary}--`
  );
} else {
  messageParts.push(`--${boundary}--`);
}
const message = messageParts.join("\r\n");
 
    const raw = Buffer.from(message)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
 
    await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw },
    });
 
    return res.json({ success: true });
 
  } catch (err) {
    console.error("Send email error:", err.message);
    if (err.code === 401 || err.message?.includes("invalid_grant")) {
      req.session.gmailTokens = null;
      return res.status(401).json({ error: "Gmail session expired. Please reconnect your Gmail." });
    }
    return res.status(500).json({ error: err.message || "Failed to send email." });
  }
});


app.get("/auth/google/callback", async (req, res) => {
  const { code } = req.query;
 
  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
 
    // Get user's email
    const oauth2 = google.oauth2({ version: "v2", auth: oauth2Client });
    const { data } = await oauth2.userinfo.get();
 
    // Store tokens in session
    req.session.gmailTokens = tokens;
    req.session.gmailEmail = data.email;
 
    // Redirect back to frontend with success
    res.redirect(`${process.env.CLIENT_URL}/dashboard?gmail=connected&email=${encodeURIComponent(data.email)}`);
 
  } catch (err) {
    console.error("OAuth error:", err.message);
    res.redirect(`${process.env.CLIENT_URL}?gmail=error`);
  }
});

app.get("/auth/status", (req, res) => {
  if (req.session.gmailTokens) {
    res.json({ connected: true, email: req.session.gmailEmail });
  } else {
    res.json({ connected: false, email: null });
  }
});

// ─── Disconnect ───────────────────────────────────────────────────────────────
app.post("/auth/disconnect", (req, res) => {
  req.session.gmailTokens = null;
  req.session.gmailEmail = null;
  res.json({ success: true });
});


app.post("/api/generate-email", async (req, res) => {
  const {
    resumeText,
    targetRole,
    tone = "Professional",
    experience = "Senior",
    companyFocus = "",
    extraInstructions = "",
    recruiterName = null,
    company = null,
  } = req.body;

  if (!resumeText || resumeText.trim().length < 50) {
    return res.status(400).json({ error: "Resume text is too short or missing." });
  }

  const personalization = recruiterName || company
    ? `Personalize this email specifically for:
- Recruiter name: ${recruiterName || "unknown (use 'Hi there')"}
- Company: ${company || "their company"}`
    : `Use {{RecruiterName}} and {{Company}} as placeholders so the email can be personalized for each lead.`;

    const prompt = `You are an expert at writing cold outreach emails for job seekers.

Write a short, personalized cold email from a fresher (0–1 years experience or internship background) to a recruiter or HR professional.

RESUME:
${resumeText.slice(0, 3000)}

CAMPAIGN SETTINGS:
- Target role: ${targetRole || "not specified"}
- Tone: ${tone}
- Experience level: Entry-level / Fresher

INSTRUCTIONS:
- The candidate is a fresher or has only internships/projects (no full-time experience)
- The recruiter and company are unknown — do NOT mention any company name or placeholders
- Use a simple, natural greeting (e.g., "Hi," or "Hello,")
- Keep it concise — 3 to 5 short paragraphs max
- Sound natural, confident, and human (not desperate, not overly formal)
- Start with a quick introduction and what the candidate is looking for
- Highlight 1–2 relevant projects, internships, or skills from the resume
- Emphasize willingness to learn and contribute
- Avoid sounding like a bulk/template email
- End with a clear and polite call to action asking for a short call or interview opportunity
- Do NOT use buzzwords like "passionate", "synergy", "leverage", "dynamic"
- Do NOT use bullet points inside the email body
- End with a clear and polite call to action asking for a short call or interview opportunity
- Mention naturally toward the end that the resume is attached for reference (e.g., "I've attached my resume for your review")
- Do NOT use buzzwords...
${extraInstructions ? `- Additional instructions: ${extraInstructions}` : ""}

Return ONLY valid JSON. Do not include backticks or markdown. Ensure it is directly parsable using JSON.parse():
{
  "subject": "a short, compelling subject line for fresher outreach",
  "body": "the full email body"
}`;

  try {
    const completion = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 1024,
      temperature: 0.7,
    });

    const raw = completion.choices[0].message.content.trim();
    const cleaned = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(cleaned);

    if (!parsed.subject || !parsed.body) throw new Error("Invalid response structure from AI.");

    return res.json({ subject: parsed.subject, body: parsed.body });

  } catch (err) {
    console.error("Email generation error:", err.message);
    if (err instanceof SyntaxError) {
      return res.status(500).json({ error: "AI returned an unexpected format. Please try again." });
    }
    return res.status(500).json({ error: err.message || "Failed to generate email." });
  }
});

// ─── Improve Tone ─────────────────────────────────────────────────────────────
app.post("/api/improve-tone", async (req, res) => {
  const { body, tone = "Professional" } = req.body;

  if (!body || body.trim().length < 20) {
    return res.status(400).json({ error: "Email body is too short." });
  }

    const prompt = `Rewrite the following cold job application email to have a more ${tone.toLowerCase()} tone.
    Keep the same core content, facts, and structure. Only adjust the language and phrasing.
    Do NOT add bullet points or new sections.

    ORIGINAL EMAIL:
    ${body}

    Return ONLY a JSON object:
    {
    "body": "the rewritten email body"
    }`;

  try {
    const completion = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 1024,
      temperature: 0.7,
    });

    const raw = completion.choices[0].message.content.trim();
    const cleaned = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(cleaned);

    return res.json({ body: parsed.body });

  } catch (err) {
    console.error("Tone improvement error:", err.message);
    return res.status(500).json({ error: "Failed to improve tone. Please try again." });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`Using model: ${MODEL}`);
});
