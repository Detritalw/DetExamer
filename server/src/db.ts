import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";

export type DB = Database.Database;

const MIGRATIONS: { name: string; sql: string; run?: (db: DB) => void }[] = [
  {
    name: "0001_init",
    sql: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );
      CREATE TABLE auth_identities (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        secret_hash TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(provider, subject)
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE oauth_states (
        state TEXT PRIMARY KEY,
        verifier TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'login',
        link_user_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE crewrouter_connections (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        base_url TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        access_token_enc TEXT NOT NULL,
        refresh_token_enc TEXT,
        access_expires_at TEXT NOT NULL,
        refresh_expires_at TEXT,
        crewrouter_username TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_refresh_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(user_id, base_url)
      );
      CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT,
        link TEXT,
        priority TEXT NOT NULL DEFAULT 'normal',
        dedupe_key TEXT,
        created_at TEXT NOT NULL,
        read_at TEXT
      );
      CREATE INDEX idx_notifications_user_created ON notifications(user_id, created_at DESC);
      CREATE UNIQUE INDEX idx_notifications_dedupe ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE TABLE notification_prefs (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        prefs_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE ai_calls (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        purpose TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        duration_ms INTEGER,
        error TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0002_papers",
    sql: `
      CREATE TABLE files (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        paper_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        page INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE TABLE papers (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        subject TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        source_name TEXT,
        source_mime TEXT,
        source_sha256 TEXT,
        source_file_id TEXT,
        page_count INTEGER,
        parse_status TEXT NOT NULL DEFAULT 'uploaded',
        parse_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_papers_user ON papers(user_id, created_at DESC);
      CREATE TABLE questions (
        id TEXT PRIMARY KEY,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL,
        number TEXT,
        type TEXT NOT NULL,
        stem TEXT NOT NULL,
        options_json TEXT NOT NULL DEFAULT '[]',
        answer_json TEXT NOT NULL DEFAULT 'null',
        explanation TEXT,
        knowledge_points_json TEXT NOT NULL DEFAULT '[]',
        difficulty INTEGER,
        score REAL,
        confidence REAL,
        answer_status TEXT NOT NULL DEFAULT 'confirmed',
        anchors_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_questions_paper ON questions(paper_id, sort_order);
    `,
  },
  {
    name: "0003_practice",
    sql: `
      CREATE TABLE attempts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'paper',
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE TABLE responses (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        answer_json TEXT NOT NULL,
        confidence TEXT,
        time_ms INTEGER,
        is_correct INTEGER,
        self_grade TEXT,
        error_cause TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(attempt_id, question_id)
      );
      CREATE TABLE annotations (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_responses_user ON responses(user_id, created_at DESC);
      CREATE INDEX idx_annotations_question ON annotations(question_id, user_id);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        stage TEXT NOT NULL,
        agent_session_id TEXT,
        agent_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0004_learning",
    sql: `
      CREATE TABLE review_state (
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        stability REAL NOT NULL DEFAULT 0,
        difficulty REAL NOT NULL DEFAULT 5,
        due_at TEXT NOT NULL,
        last_review_at TEXT,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (question_id, user_id)
      );
      CREATE INDEX idx_review_due ON review_state(user_id, due_at);
      CREATE TABLE plans (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE plan_items (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL,
        title TEXT NOT NULL,
        detail TEXT,
        kind TEXT NOT NULL DEFAULT 'task',
        knowledge_point TEXT,
        target_count INTEGER,
        duration_min INTEGER,
        link TEXT,
        done_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_plans_user_date ON plans(user_id, date DESC);
    `,
  },
  {
    name: "0005_oauth_state_config",
    sql: `
      ALTER TABLE oauth_states ADD COLUMN base_url TEXT;
      ALTER TABLE oauth_states ADD COLUMN client_id TEXT;
      ALTER TABLE oauth_states ADD COLUMN scope TEXT;
    `,
  },
  {
    name: "0006_device_auth",
    sql: `
      CREATE TABLE device_auth (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'login',
        link_user_id TEXT,
        base_url TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        device_code TEXT NOT NULL,
        user_code TEXT,
        verification_uri TEXT,
        verification_uri_complete TEXT,
        interval_sec INTEGER NOT NULL DEFAULT 5,
        last_poll_at TEXT,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        tokens_enc TEXT,
        username TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0007_agent_chat",
    sql: `
      CREATE TABLE agent_conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_agent_conv_user ON agent_conversations(user_id, updated_at DESC);
      CREATE TABLE agent_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_agent_msg_conv ON agent_messages(conversation_id, created_at);
    `,
  },
  {
    name: "0008_ai_grading",
    sql: `
      ALTER TABLE responses ADD COLUMN ai_feedback TEXT;
      ALTER TABLE responses ADD COLUMN graded_by TEXT;
    `,
  },
  {
    name: "0009_mistakes",
    sql: `
      CREATE TABLE mistake_entries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        title TEXT,
        error_type TEXT,
        analysis_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        model TEXT,
        mastered INTEGER NOT NULL DEFAULT 0,
        mastered_at TEXT,
        user_note TEXT,
        analyzed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(user_id, question_id)
      );
      CREATE INDEX idx_mistake_user ON mistake_entries(user_id, updated_at DESC);
      CREATE TABLE mistake_reports (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        data_json TEXT NOT NULL,
        based_on INTEGER NOT NULL DEFAULT 0,
        generated_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0010_analysis_reports",
    sql: `
      CREATE TABLE analysis_reports (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        data_json TEXT NOT NULL,
        signature TEXT NOT NULL,
        generated_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0011_question_materials",
    sql: `
      ALTER TABLE questions ADD COLUMN material TEXT;
      ALTER TABLE questions ADD COLUMN material_group TEXT;
    `,
  },
  {
    name: "0012_practice_sets",
    sql: `
      ALTER TABLE attempts ADD COLUMN title TEXT;
      ALTER TABLE attempts ADD COLUMN exam_mode INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE attempt_questions (
        attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
        question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (attempt_id, question_id)
      );
      CREATE INDEX idx_attempt_questions_attempt ON attempt_questions(attempt_id, sort_order);
    `,
  },
  {
    name: "0013_device_session_token",
    sql: `
      ALTER TABLE device_auth ADD COLUMN session_token_enc TEXT;
    `,
  },
  {
    name: "0014_clean_prompt_user_messages",
    sql: "",
    run: (db) => {
      const rows = db
        .prepare("SELECT id, content FROM messages WHERE role = 'user' AND content LIKE '你是 DetExam 的学习助手 Blora%'")
        .all() as Array<{ id: string; content: string }>;
      const stmt = db.prepare("UPDATE messages SET content = ? WHERE id = ?");
      for (const r of rows) stmt.run(extractDisplayUserText(r.content), r.id);
    },
  },
  {
    name: "0015_attempt_progress",
    sql: "",
    run: (db) => {
      const cols = new Set((db.prepare("PRAGMA table_info(attempts)").all() as Array<{ name: string }>).map((c) => c.name));
      if (!cols.has("last_question_index")) db.exec("ALTER TABLE attempts ADD COLUMN last_question_index INTEGER");
      if (!cols.has("last_question_id")) db.exec("ALTER TABLE attempts ADD COLUMN last_question_id TEXT");
      if (!cols.has("active_elapsed_sec")) db.exec("ALTER TABLE attempts ADD COLUMN active_elapsed_sec INTEGER NOT NULL DEFAULT 0");
      if (!cols.has("last_active_at")) db.exec("ALTER TABLE attempts ADD COLUMN last_active_at TEXT");
    },
  },
  {
    name: "0016_import_batches",
    sql: `
      CREATE TABLE import_batches (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'preview',
        status TEXT NOT NULL DEFAULT 'uploading',
        assess_error TEXT,
        auto_confirm_threshold REAL NOT NULL DEFAULT 0.85,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_import_batches_user ON import_batches(user_id, created_at DESC);

      CREATE TABLE import_groups (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        temp_key TEXT NOT NULL,
        title TEXT NOT NULL,
        subject TEXT,
        confidence REAL NOT NULL DEFAULT 0,
        reason TEXT,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT 'agent',
        confirmed INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        paper_id TEXT REFERENCES papers(id) ON DELETE SET NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_import_groups_batch ON import_groups(batch_id, sort_order);

      CREATE TABLE import_files (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
        group_id TEXT REFERENCES import_groups(id) ON DELETE SET NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        ext TEXT NOT NULL,
        mime TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        extracted_path TEXT,
        status TEXT NOT NULL DEFAULT 'staged',
        error TEXT,
        page_count INTEGER,
        sample_text TEXT,
        role TEXT,
        role_source TEXT,
        confidence REAL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        excluded INTEGER NOT NULL DEFAULT 0,
        duplicate_of_file_id TEXT,
        existing_paper_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_import_files_batch ON import_files(batch_id, sort_order);
      CREATE INDEX idx_import_files_group ON import_files(group_id, sort_order);
      CREATE INDEX idx_import_files_sha ON import_files(batch_id, sha256);

      CREATE TABLE import_jobs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        batch_id TEXT REFERENCES import_batches(id) ON DELETE CASCADE,
        group_id TEXT REFERENCES import_groups(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'queued',
        stage TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_import_jobs_status ON import_jobs(status, created_at);
      CREATE INDEX idx_import_jobs_paper ON import_jobs(paper_id, status);
    `,
    run: (db) => {
      const fileCols = new Set((db.prepare("PRAGMA table_info(files)").all() as Array<{ name: string }>).map((c) => c.name));
      if (!fileCols.has("role")) db.exec("ALTER TABLE files ADD COLUMN role TEXT");
      if (!fileCols.has("rel_path")) db.exec("ALTER TABLE files ADD COLUMN rel_path TEXT");
      const paperCols = new Set((db.prepare("PRAGMA table_info(papers)").all() as Array<{ name: string }>).map((c) => c.name));
      if (!paperCols.has("parse_report_json")) db.exec("ALTER TABLE papers ADD COLUMN parse_report_json TEXT");
    },
  },
  {
    name: "0017_exam_time_plan",
    sql: "",
    run: (db) => {
      const cols = (table: string) =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      const paperCols = cols("papers");
      if (!paperCols.has("exam_duration_min")) db.exec("ALTER TABLE papers ADD COLUMN exam_duration_min INTEGER");
      if (!paperCols.has("exam_duration_source")) db.exec("ALTER TABLE papers ADD COLUMN exam_duration_source TEXT");
      if (!paperCols.has("time_plan_note")) db.exec("ALTER TABLE papers ADD COLUMN time_plan_note TEXT");
      const questionCols = cols("questions");
      if (!questionCols.has("suggested_time_sec")) db.exec("ALTER TABLE questions ADD COLUMN suggested_time_sec INTEGER");
      const groupCols = cols("import_groups");
      if (!groupCols.has("exam_duration_min")) db.exec("ALTER TABLE import_groups ADD COLUMN exam_duration_min INTEGER");
    },
  },
  {
    name: "0018_paper_parse_activity",
    sql: "",
    run: (db) => {
      const paperCols = new Set(
        (db.prepare("PRAGMA table_info(papers)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!paperCols.has("parse_activity")) db.exec("ALTER TABLE papers ADD COLUMN parse_activity TEXT");
    },
  },
  {
    name: "0019_photo_capture",
    sql: "",
    run: (db) => {
      const paperCols = new Set(
        (db.prepare("PRAGMA table_info(papers)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!paperCols.has("origin")) db.exec("ALTER TABLE papers ADD COLUMN origin TEXT NOT NULL DEFAULT 'import'");
      if (!paperCols.has("hide_in_library")) db.exec("ALTER TABLE papers ADD COLUMN hide_in_library INTEGER NOT NULL DEFAULT 0");
      const qCols = new Set(
        (db.prepare("PRAGMA table_info(questions)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!qCols.has("student_answer")) db.exec("ALTER TABLE questions ADD COLUMN student_answer TEXT");
      if (!qCols.has("capture_meta_json")) db.exec("ALTER TABLE questions ADD COLUMN capture_meta_json TEXT NOT NULL DEFAULT '{}'");
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_captures (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          mode TEXT NOT NULL DEFAULT 'mistake',
          status TEXT NOT NULL DEFAULT 'queued',
          activity TEXT,
          title TEXT,
          subject TEXT,
          files_json TEXT NOT NULL DEFAULT '[]',
          result_json TEXT NOT NULL DEFAULT '{}',
          paper_id TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_photo_captures_user ON photo_captures(user_id, updated_at DESC);
      `);
    },
  },
  {
    name: "0020_essay_review",
    sql: `
      CREATE TABLE IF NOT EXISTS essay_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        subject TEXT,
        essay_kind TEXT NOT NULL,
        max_score REAL NOT NULL DEFAULT 60,
        rubric_text TEXT NOT NULL,
        custom_target_word_count INTEGER,
        prompt_material TEXT,
        prompt_requirements TEXT,
        question_id TEXT REFERENCES questions(id) ON DELETE SET NULL,
        paper_id TEXT REFERENCES papers(id) ON DELETE SET NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_essay_sessions_user ON essay_sessions(user_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS essay_reviews (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES essay_sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        version_no INTEGER NOT NULL,
        parent_review_id TEXT,
        essay_text TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL DEFAULT 'text',
        source_meta_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'draft',
        activity TEXT,
        word_count INTEGER NOT NULL DEFAULT 0,
        total_score REAL,
        max_score REAL,
        band TEXT,
        dimensions_json TEXT NOT NULL DEFAULT '[]',
        deductions_json TEXT NOT NULL DEFAULT '[]',
        theme_analysis_json TEXT NOT NULL DEFAULT '{}',
        summary TEXT,
        top_suggestions_json TEXT NOT NULL DEFAULT '[]',
        annotations_json TEXT NOT NULL DEFAULT '[]',
        polish_examples_json TEXT NOT NULL DEFAULT '[]',
        english_checks_json TEXT NOT NULL DEFAULT '{}',
        comparison_json TEXT,
        error TEXT,
        in_mistakes INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(session_id, version_no)
      );
      CREATE INDEX IF NOT EXISTS idx_essay_reviews_session ON essay_reviews(session_id, version_no DESC);
    `,
  },
  {
    name: "0021_ready_papers_practiceable",
    sql: "",
    run: (db) => {
      // Remove the draft/publish gate: parsed papers with questions are immediately practiceable,
      // and normalize legacy rows that stored 'ready' in the status column.
      db.exec(`
        UPDATE papers SET status = 'published'
        WHERE status <> 'published' AND (
          status = 'ready'
          OR (parse_status = 'ready' AND EXISTS (SELECT 1 FROM questions q WHERE q.paper_id = papers.id))
        );
      `);
    },
  },
  {
    name: "0022_exam_composition",
    sql: "",
    run: (db) => {
      const cols = (table: string) =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      const responseCols = cols("responses");
      if (!responseCols.has("score_earned")) db.exec("ALTER TABLE responses ADD COLUMN score_earned REAL");
      if (!responseCols.has("score_max")) db.exec("ALTER TABLE responses ADD COLUMN score_max REAL");
      const questionCols = cols("questions");
      if (!questionCols.has("composition_kind")) db.exec("ALTER TABLE questions ADD COLUMN composition_kind TEXT");
    },
  },
];

/**
 * Extract the human-visible user message from legacy rows that mistakenly stored
 * the full assembled LLM prompt (system instructions + history + question).
 */
export function extractDisplayUserText(content: string): string {
  if (typeof content !== "string") return "";
  if (!content.startsWith("你是 DetExam 的学习助手 Blora")) return content;
  const followIdx = content.lastIndexOf("\n学生追问：");
  if (followIdx >= 0) {
    const tail = content.slice(followIdx + "\n学生追问：".length).trim();
    if (tail) return tail;
  }
  if (content.includes("学生已经提交作答。请解析这道题")) return "请解析这道题";
  if (content.trimEnd().endsWith("请给我下一级提示。")) {
    const level = content.match(/当前是第\s*(\d+)\s*级提示/)?.[1] ?? "1";
    return `给我第 ${level} 级提示`;
  }
  const lines = content.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] || content).slice(0, 200);
}

export function openDb(dataDir: string): DB {
  const db = new Database(path.join(dataDir, "detexam.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const applied = new Set(
    (db.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    const run = db.transaction(() => {
      if (m.sql) db.exec(m.sql);
      m.run?.(db);
      db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(m.name, new Date().toISOString());
    });
    run();
  }
  return db;
}

export function getSetting<T>(db: DB, key: string, fallback: T): T {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(db: DB, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), new Date().toISOString());
}
