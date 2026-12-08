-- Retire the 9 legacy consultation recording / document-agent-content tables
-- introduced across 0054..0066 (consultation_turn has no FK dependency on them,
-- and no other tables reference them). Drop in reverse FK topological order.
DROP TABLE IF EXISTS consultation_history_addition_batch;
DROP TABLE IF EXISTS consultation_recording_verification;
DROP TABLE IF EXISTS consultation_recording_candidate_failure;
DROP TABLE IF EXISTS consultation_recording_job;
DROP TABLE IF EXISTS consultation_history_addition;
DROP TABLE IF EXISTS consultation_recording_batch;
DROP TABLE IF EXISTS consultation_recording_source;
DROP TABLE IF EXISTS consultation_recording;
DROP TABLE IF EXISTS clinical_document_agent_content;
