require("dotenv").config();

const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { Pool } = require("pg");

async function setupDatabase() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set. Copy .env.example to .env and configure it.");
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const schema = await readFile(path.join(__dirname, "schema.sql"), "utf8");
    await pool.query(schema);
    console.log("Database schema is ready.");
  } finally {
    await pool.end();
  }
}

setupDatabase().catch((error) => {
  console.error("Could not set up the database:", error.message);
  process.exitCode = 1;
});
