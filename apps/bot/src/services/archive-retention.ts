export async function cleanAnalyzedArchives(
  db: D1Database,
  bucket: R2Bucket,
  { apply = false, now = Date.now() } = {},
) {
  const cutoff = now - 30 * 86_400_000
  const rows = await db
    .prepare(`SELECT u.id,u.r2_key,j.report_key,j.public_key FROM autosave_uploads u
    JOIN game_artifacts a ON a.upload_id=u.id JOIN game_analysis_jobs j ON j.artifact_id=a.id
    WHERE a.source_kind='autosave-zip' AND a.state='verified' AND u.status='uploaded'
      AND u.uploaded_at<? AND j.state='completed' AND j.report_key IS NOT NULL AND j.public_key IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM game_analysis_jobs q WHERE q.artifact_id=a.id AND q.state IN ('pending','running'))
      AND NOT EXISTS(SELECT 1 FROM autosave_uploads v WHERE v.r2_key=u.r2_key AND v.id<>u.id)
    ORDER BY u.uploaded_at LIMIT 100`)
    .bind(cutoff)
    .all<{ id: string; r2_key: string; report_key: string; public_key: string }>()
  const eligible: string[] = []
  for (const row of rows.results) {
    if (
      eligible.includes(row.id) ||
      row.r2_key === row.report_key ||
      row.r2_key === row.public_key ||
      !(await bucket.head(row.report_key)) ||
      !(await bucket.head(row.public_key))
    )
      continue
    eligible.push(row.id)
    if (!apply) continue
    await bucket.delete(row.r2_key)
    await db
      .prepare(
        "UPDATE autosave_uploads SET status='deleted' WHERE id=? AND r2_key=? AND status='uploaded' AND uploaded_at<?",
      )
      .bind(row.id, row.r2_key, cutoff)
      .run()
  }
  return { dryRun: !apply, eligible }
}
