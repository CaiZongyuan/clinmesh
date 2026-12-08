ALTER TABLE fhir_resource
  ADD COLUMN source_module TEXT NOT NULL DEFAULT 'legacy';
