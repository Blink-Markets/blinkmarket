-- A request can ask to sell shares to a maker (next-generation spec O-50). Every earlier request opens a position.
ALTER TABLE rfq.requests ADD COLUMN action TEXT NOT NULL DEFAULT 'OPEN' CHECK (action IN ('OPEN','SELL'));

-- A bid that a holder sold to is matched to its quote by digest, as a fill is.
DROP INDEX protocol.protocol_events_quote_digest;
CREATE INDEX protocol_events_quote_digest ON protocol.events (deployment_id, (lower(args->>'digest')))
  WHERE name IN ('QuoteFilled','PositionSold','QuoteCancelled');
