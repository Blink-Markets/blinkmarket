-- An upload may be sent compressed, so a stored object may be larger than the 1 MiB a request
-- body holds: up to 4 MiB, the largest `size` the upload answer names. No row changes.
ALTER TABLE content.objects DROP CONSTRAINT objects_size_check;
ALTER TABLE content.objects ADD CONSTRAINT objects_size_check
  CHECK (size BETWEEN 1 AND 4194304);
