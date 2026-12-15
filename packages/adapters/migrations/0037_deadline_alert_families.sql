-- Two deployment families for alert.evaluate. The vocabulary is closed, so the
-- family list is widened here; no row changes.
ALTER TABLE operations.alert_episodes DROP CONSTRAINT alert_episodes_family_check;
ALTER TABLE operations.alert_episodes ADD CONSTRAINT alert_episodes_family_check
  CHECK (family IN (
    'budget','pause','rpc','indexer_lag','keeper_overdue','jobs_dead','fees_undistributed',
    'deadline_far','round_restarted_near_deadline'
  ));
