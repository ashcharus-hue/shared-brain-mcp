import { runBackupRestoreDrill } from "../src/restore-drill.mjs";

try {
  const result = runBackupRestoreDrill();
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
