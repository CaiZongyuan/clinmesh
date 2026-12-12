ALTER TABLE external_report_receipt ADD COLUMN placer_order_no TEXT
  CHECK (placer_order_no IS NULL OR length(trim(placer_order_no)) > 0);

CREATE INDEX external_report_receipt_placer_idx
  ON external_report_receipt(workspace_id, epoch, patient_id, placer_order_no, received_at)
  WHERE ingestion_channel='diagnostic-report-feed' AND service_request_id IS NULL AND placer_order_no IS NOT NULL;
