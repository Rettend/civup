-- Upload completion must commit even when analysis cannot be queued.
-- The processor can recover registered, uploaded artifacts with no job.
DROP TRIGGER IF EXISTS game_artifact_upload_completed;
--> statement-breakpoint
CREATE INDEX game_artifacts_waiting_for_job_idx ON game_artifacts(created_at, id) WHERE state = 'uploading';
