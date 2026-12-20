BEGIN;
CREATE TABLE auth_lifecycle.delivery (
 subject uuid NOT NULL, revision bigint NOT NULL,
 consumer text NOT NULL CHECK (consumer IN ('profile','chat','realtime','matching','community','messaging','notifications','moderation')),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','WITHHELD','HISTORICAL','CONFIRMED')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 next_attempt timestamptz NOT NULL DEFAULT clock_timestamp(), claim uuid,
 attempts bigint NOT NULL DEFAULT 0, receipt jsonb, acknowledged_at timestamptz,
 PRIMARY KEY(subject,revision,consumer),
 FOREIGN KEY(subject,revision) REFERENCES auth_lifecycle.journal(subject,revision)
);
CREATE INDEX delivery_ready ON auth_lifecycle.delivery (consumer,next_attempt,subject,revision)
 WHERE status IN ('PENDING','WITHHELD');
CREATE TABLE auth_lifecycle.nonce(id uuid PRIMARY KEY, expires timestamptz NOT NULL DEFAULT clock_timestamp()+interval '2 minutes');
CREATE INDEX nonce_expiry ON auth_lifecycle.nonce(expires);
CREATE TABLE auth_lifecycle.attestation(snapshot_id uuid PRIMARY KEY, subject uuid NOT NULL, revision bigint NOT NULL,
 incident uuid NOT NULL, issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(subject,revision) REFERENCES auth_lifecycle.journal(subject,revision));
CREATE FUNCTION auth_lifecycle.enqueue() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
 BEGIN
 INSERT INTO delivery(subject,revision,consumer)
 SELECT NEW.subject,NEW.revision,unnest(ARRAY['profile','chat','realtime','matching','community','messaging','notifications','moderation']);
 RETURN NEW;
 END $$;
CREATE TRIGGER queue_revision AFTER INSERT ON auth_lifecycle.journal FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.enqueue();
INSERT INTO auth_lifecycle.delivery(subject,revision,consumer)
 SELECT subject,revision,unnest(ARRAY['profile','chat','realtime','matching','community','messaging','notifications','moderation'])
 FROM auth_lifecycle.journal;

CREATE FUNCTION auth_lifecycle.claim_profile() RETURNS TABLE(token uuid, payload jsonb)
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
 WITH due AS (
 SELECT d.subject,d.revision FROM delivery d WHERE consumer='profile' AND status IN ('PENDING','WITHHELD')
 AND next_attempt<=statement_timestamp()
 AND NOT EXISTS(SELECT FROM delivery p WHERE p.subject=d.subject AND p.consumer=d.consumer
 AND p.revision<d.revision AND p.status IN ('PENDING','WITHHELD'))
 ORDER BY next_attempt,subject,revision LIMIT 8 FOR UPDATE OF d SKIP LOCKED
 ), leased AS (
 UPDATE delivery d SET claim=gen_random_uuid(),attempts=attempts+1,next_attempt=clock_timestamp()+interval '10 seconds'
 FROM due WHERE d.consumer='profile' AND (d.subject,d.revision)=(due.subject,due.revision)
 RETURNING d.claim,d.subject,d.revision)
 SELECT l.claim,j.event FROM leased l JOIN journal j USING(subject,revision);
$$;
CREATE FUNCTION auth_lifecycle.settle(t uuid,s uuid,r bigint,ack jsonb) RETURNS void
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
 UPDATE delivery SET claim=NULL,receipt=coalesce(ack,receipt),
 status=CASE WHEN ack IS NULL THEN status
 WHEN ack->>'outcome' IN ('applied','duplicate') AND ack->>'quarantined'='false'
 AND (ack->>'currentRevision')::bigint=r AND EXISTS(SELECT FROM account a WHERE a.subject=s AND a.revision=r) THEN 'CONFIRMED'
 WHEN ack->>'outcome' IN ('duplicate','applied') AND (ack->>'currentRevision')::bigint>=r AND (ack->>'quarantined'='false' OR (ack->>'currentRevision')::bigint>r OR EXISTS (SELECT FROM account a WHERE a.subject=s AND a.revision>r)) THEN 'HISTORICAL'
 ELSE 'WITHHELD' END,
 acknowledged_at=CASE WHEN ack IS NOT NULL THEN clock_timestamp() END,
 next_attempt=clock_timestamp()+interval '1 second' * (least(60,power(2,least(attempts,7)::int)*0.25)+random()*0.25)
 WHERE subject=s AND revision=r AND consumer='profile' AND claim=t AND next_attempt>clock_timestamp();
$$;
CREATE VIEW auth_lifecycle.delivery_health AS
 SELECT consumer,count(*) FILTER(WHERE status IN ('PENDING','WITHHELD')) AS pending,
 min(created_at) FILTER(WHERE status IN ('PENDING','WITHHELD')) AS oldest_pending,
 min(created_at) FILTER(WHERE attempts>1 AND status IN ('PENDING','WITHHELD')) AS oldest_retry,
 count(*) FILTER(WHERE receipt->>'outcome'='gap') AS gaps,
 count(*) FILTER(WHERE receipt->>'outcome'='conflict') AS conflicts,
 (SELECT count(*) FROM auth_lifecycle.account WHERE voluntary='PENDING_DELETION' AND deadline<=clock_timestamp()) AS due,
 (SELECT count(*) FROM auth_lifecycle.attestation) AS snapshots
 FROM auth_lifecycle.delivery GROUP BY consumer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA auth_lifecycle FROM PUBLIC;
COMMIT;
