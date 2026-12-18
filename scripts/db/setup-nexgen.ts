/**
 * Idempotently creates the 9 Nexora AI project pipeline tables in PostgreSQL
 * using Bun's built-in SQL client (no external npm packages needed in runner).
 *
 *   bun scripts/db/setup-nexgen.ts
 */
import { SQL } from "bun";
import { MIGRATION_STATEMENTS as PROJECT_STATEMENTS } from "../create-nexgen-project-tables";
import { MIGRATION_STATEMENTS as OUTREACH_STATEMENTS } from "../create-nexgen-outreach-tables";
import { CREATE_FOLLOWUP_TABLES_SQL } from "../create-nexgen-followup-tables";

const EXPECTED_TABLES = [
  "project_opportunities",
  "opportunity_scores",
  "project_proposals",
  "daily_business_reports",
  "agent_executions",
  "project_outreach_messages",
  "project_followup_sequences",
  "project_followup_tasks",
  "project_client_responses",
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");

  const sql = new SQL(url, {
    max: 1,
    tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });

  try {
    const existing: { table_name: string }[] = await sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ANY(${EXPECTED_TABLES})
    `;

    if (existing.length === EXPECTED_TABLES.length) {
      console.log(`Nexora project tables already present (${existing.length}/9).`);
      return;
    }

    console.log(`Ensuring Nexora project tables (${existing.length}/9 present)...`);

    for (const stmt of PROJECT_STATEMENTS) {
      await sql.unsafe(stmt).simple();
    }
    for (const stmt of OUTREACH_STATEMENTS) {
      await sql.unsafe(stmt).simple();
    }
    const followupStatements = CREATE_FOLLOWUP_TABLES_SQL.split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 5);
    for (const stmt of followupStatements) {
      await sql.unsafe(stmt).simple();
    }

    const verified: { table_name: string }[] = await sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ANY(${EXPECTED_TABLES})
    `;
    console.log(`Nexora project tables ready (${verified.length}/9).`);
  } finally {
    await sql.close();
  }
}

main().catch((err) => {
  console.error("setup-nexgen failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
