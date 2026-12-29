-- A retained owner/request receipt prevents a lost init response from reserving twice.
-- No FK: cleanup/deletion must not erase the consumed request ID.
CREATE TABLE autosave_upload_init_receipts (
  uploader_user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  upload_id TEXT NOT NULL UNIQUE,
  metadata_json TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  initialization_operation_id TEXT NOT NULL,
  uploader_display_name TEXT,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'initializing' CHECK(status IN ('initializing','pending_upload','completing','cleanup_pending','cleaning','uploaded','closed','deleted')),
  PRIMARY KEY(uploader_user_id,request_id)
);
--> statement-breakpoint
-- Existing catalog active/count/storage quota triggers also apply to this insert.
-- A quota failure rolls back this receipt too; an exact retry inserts neither row.
CREATE TRIGGER autosave_upload_init_reservation AFTER INSERT ON autosave_upload_init_receipts
BEGIN
  INSERT INTO autosave_uploads (id,uploaded_at,uploader_user_id,uploader_display_name,channel_id,match_id,file_name,file_size_bytes,r2_key,multipart_operation_id,multipart_state_updated_at,status,parse_status)
  VALUES (NEW.upload_id,NEW.created_at,NEW.uploader_user_id,NEW.uploader_display_name,
    json_extract(NEW.metadata_json,'$.channelId'),json_extract(NEW.metadata_json,'$.matchId'),
    json_extract(NEW.metadata_json,'$.fileName'),json_extract(NEW.metadata_json,'$.fileSizeBytes'),
    NEW.r2_key,NEW.initialization_operation_id,NEW.created_at,'initializing','pending');
END;
--> statement-breakpoint
CREATE TRIGGER autosave_upload_init_status AFTER UPDATE OF status ON autosave_uploads
BEGIN
  UPDATE autosave_upload_init_receipts SET status=NEW.status WHERE upload_id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER autosave_upload_init_deleted AFTER DELETE ON autosave_uploads
BEGIN
  UPDATE autosave_upload_init_receipts SET status=CASE WHEN OLD.status='uploaded' THEN 'deleted' ELSE 'closed' END WHERE upload_id=OLD.id;
END;
