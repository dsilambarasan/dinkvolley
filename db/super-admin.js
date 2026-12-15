// Usage: npm run super-admin -- person@example.com [--remove]
require("dotenv").config();
const { Pool } = require("pg");

async function main() {
  const [email, flag] = process.argv.slice(2);
  if (!email || (flag && flag !== "--remove")) throw new Error("Usage: npm run super-admin -- person@example.com [--remove]");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { rows } = await pool.query(
      "UPDATE users SET is_super = $1 WHERE LOWER(email) = LOWER($2) RETURNING name", [!flag, email]
    );
    if (!rows[0]) throw new Error("No account has that email. Register it first.");
    console.log(`${rows[0].name} is ${flag ? "no longer" : "now"} a super admin.`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
