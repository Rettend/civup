/** Private, durable owner/request receipts. R2 creation stays in the existing route. */
export interface UploadInitializationReceipt {
  upload_id: string
  metadata_json: string
  status: string
}

export async function getUploadInitializationReceipt(db: D1Database, owner: string, requestId: string) {
  return db
    .prepare(
      'SELECT upload_id,metadata_json,status FROM autosave_upload_init_receipts WHERE uploader_user_id=? AND request_id=?',
    )
    .bind(owner, requestId)
    .first<UploadInitializationReceipt>()
}

export async function reserveUploadInitialization(
  db: D1Database,
  input: {
    owner: string
    requestId: string
    uploadId: string
    metadataJson: string
    r2Key: string
    operationId: string
    displayName: string | null
    createdAt: number
  },
): Promise<UploadInitializationReceipt> {
  // The trigger reserves catalog/quota in the SAME D1 transaction. Only its winner
  // may call createMultipartUpload; retries never call R2 create.
  await db
    .prepare(
      `INSERT INTO autosave_upload_init_receipts (uploader_user_id,request_id,upload_id,metadata_json,r2_key,initialization_operation_id,uploader_display_name,created_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(uploader_user_id,request_id) DO NOTHING`,
    )
    .bind(
      input.owner,
      input.requestId,
      input.uploadId,
      input.metadataJson,
      input.r2Key,
      input.operationId,
      input.displayName,
      input.createdAt,
    )
    .run()
  const receipt = await getUploadInitializationReceipt(db, input.owner, input.requestId)
  if (!receipt) throw new Error('Upload initialization receipt was not recorded')
  return receipt
}
