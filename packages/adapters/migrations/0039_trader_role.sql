-- TRADER is the one role that fills quotes and forecasts after p2-alpha-1, whose rows keep TAKER and
-- FORECASTER. The vocabulary is closed, so it is widened here; no row changes.
ALTER TABLE protocol.account_roles DROP CONSTRAINT account_roles_role_check;
ALTER TABLE protocol.account_roles ADD CONSTRAINT account_roles_role_check
  CHECK (role IN ('CREATOR','MAKER','TAKER','FORECASTER','TRADER','PROPOSER','CHALLENGER','JUROR'));
ALTER TABLE protocol.credit DROP CONSTRAINT credit_role_check;
ALTER TABLE protocol.credit ADD CONSTRAINT credit_role_check
  CHECK (role IN ('CREATOR','MAKER','TAKER','FORECASTER','TRADER','PROPOSER','CHALLENGER','JUROR'));
