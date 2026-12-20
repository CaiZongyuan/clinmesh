ALTER TABLE workspace
  ADD COLUMN world_mode TEXT NOT NULL DEFAULT 'sandbox' CHECK (world_mode IN ('sandbox', 'live'));
