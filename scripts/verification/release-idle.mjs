import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

dotenv.config({path:'.env.local',quiet:true});
const db = await mysql.createConnection(process.env.MYSQL_URL || process.env.DATABASE_URL);
try {
  const checks = {
    transactions: "SELECT COUNT(*) n FROM transactions WHERE status IN ('处理中','进行中','待处理','运行中','pending','processing')",
    artistJobs: "SELECT COUNT(*) n FROM dispatch_automation_jobs WHERE status IN ('queued','processing')",
    pendingAssignments: "SELECT COUNT(*) n FROM dispatch_orders WHERE status='pending_assignment'",
  };
  const counts = {};
  for (const [name,sql] of Object.entries(checks)) counts[name] = Number((await db.query(sql))[0][0].n);
  console.log(JSON.stringify({releaseIdle:counts}));
  if (Object.values(counts).some(Boolean)) process.exitCode = 2;
} finally { await db.end(); }
