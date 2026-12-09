require("dotenv").config();
const express = require("express");
const path = require("path");
const Database = require("better-sqlite3");
const OpenAI = require("openai");

const app = express();
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

const dbPath = process.env.DB_PATH || path.join(__dirname, "reporter.sqlite");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_alias TEXT NOT NULL,
  article_type TEXT NOT NULL,
  topic TEXT NOT NULL,
  article TEXT NOT NULL,
  feedback TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`);

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

function requireTeacher(req, res, next) {
  const expected = process.env.TEACHER_PASSWORD;
  if (!expected) return res.status(503).send("교사용 비밀번호가 아직 설정되지 않았습니다.");
  const auth = req.headers.authorization || "";
  const [scheme, encoded] = auth.split(" ");
  if (scheme !== "Basic" || !encoded) {
    res.set("WWW-Authenticate", 'Basic realm="Teacher dashboard"');
    return res.status(401).send("교사용 계정으로 로그인해 주세요.");
  }
  let decoded = "";
  try { decoded = Buffer.from(encoded, "base64").toString("utf8"); } catch {}
  const password = decoded.slice(decoded.indexOf(":") + 1);
  if (password !== expected) {
    res.set("WWW-Authenticate", 'Basic realm="Teacher dashboard"');
    return res.status(401).send("비밀번호가 올바르지 않습니다.");
  }
  next();
}

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/api/feedback", async (req, res) => {
  try {
    const { studentAlias, articleType, topic, article } = req.body || {};
    if (![studentAlias, articleType, topic, article].every(v => typeof v === "string" && v.trim())) {
      return res.status(400).json({ error: "모든 항목을 입력해 주세요." });
    }
    if (article.trim().length < 80) {
      return res.status(400).json({ error: "기사는 80자 이상 작성해 주세요." });
    }
    if (!process.env.OPENAI_API_KEY || !process.env.OPENAI_MODEL) {
      return res.status(503).json({ error: "AI 설정이 아직 완료되지 않았습니다. 선생님께 문의해 주세요." });
    }

    const prompt = `너는 초등학교 6학년 기사문 쓰기를 돕는 친절하고 정확한 글쓰기 코치다.
학생이 쓴 글을 대신 고쳐 쓰지 말고, 스스로 고칠 수 있도록 구체적으로 안내한다.
기사 유형: ${articleType}
주제: ${topic}
학생이 입력한 글:
${article}

다음 항목을 포함해 한국어로 답하라.
1. 잘한 점 2가지
2. 더 좋아지려면 고칠 점 2~3가지(문장이나 위치를 구체적으로 짚기)
3. 기사문 구성·사실의 명확성·문장 표현·맞춤법을 각각 5점 만점으로 평가하고 이유 설명
4. 학생에게 먼저 생각해 보게 하는 질문 2개
5. 학생이 직접 수정할 수 있는 짧은 다음 단계
사실 여부를 확인할 수 없는 내용은 사실이라고 단정하지 말고, 출처 확인이 필요하다고 알려라.
학생의 개인정보를 추측하거나 요구하지 말고, 격려하되 과장하지 마라.`;

    const result = await openai.responses.create({
      model: process.env.OPENAI_MODEL,
      input: prompt
    });
    const feedback = result.output_text || "피드백을 생성하지 못했습니다.";
    const insert = db.prepare(`INSERT INTO submissions
      (student_alias, article_type, topic, article, feedback)
      VALUES (?, ?, ?, ?, ?)`);
    const info = insert.run(studentAlias.trim().slice(0, 30), articleType.trim().slice(0, 30),
      topic.trim().slice(0, 150), article.trim().slice(0, 12000), feedback);
    res.json({ id: info.lastInsertRowid, feedback });
  } catch (err) {
    console.error("feedback error:", err.message);
    res.status(500).json({ error: "피드백을 만드는 중 문제가 생겼습니다. 잠시 후 다시 시도해 주세요." });
  }
});

app.get("/teacher", requireTeacher, (_req, res) => {
  const rows = db.prepare("SELECT id, student_alias, article_type, topic, article, feedback, created_at FROM submissions ORDER BY id DESC LIMIT 300").all();
  res.type("html").send(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>교사용 결과 확인</title>
  <style>body{font-family:system-ui,sans-serif;max-width:1100px;margin:32px auto;padding:0 16px;color:#243044}article{border:1px solid #ddd;border-radius:12px;padding:18px;margin:16px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;background:#f7f8fa;padding:12px;border-radius:8px}.muted{color:#667085}</style>
  <h1>나도 꼬마 기자! · 교사용 결과</h1><p class="muted">최근 제출 순 · 최대 300건</p>
  ${rows.map(r => `<article><h2>#${r.id} · ${escapeHtml(r.student_alias)} · ${escapeHtml(r.topic)}</h2><p class="muted">${escapeHtml(r.created_at)} · ${escapeHtml(r.article_type)}</p><h3>학생 기사</h3><pre>${escapeHtml(r.article)}</pre><h3>AI 피드백</h3><pre>${escapeHtml(r.feedback)}</pre></article>`).join("") || "<p>아직 제출된 기사가 없습니다.</p>"}
  </html>`);
});
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
}
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
const port = process.env.PORT || 3000;
app.listen(port, "0.0.0.0", () => console.log(`Little Reporter listening on ${port}`));
