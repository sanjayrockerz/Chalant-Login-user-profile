BEGIN;
-- Only the internal dispatcher can lease work. Remote consumers never receive
-- a SQL token. Preserve the legacy Profile entrypoints for rolling upgrades.
CREATE OR REPLACE FUNCTION auth_lifecycle.claim_consumer(target text) RETURNS TABLE(token uuid,payload jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
 WITH due AS (
  SELECT d.subject,d.revision FROM delivery d
  WHERE target IN ('profile','chat','matching','realtime','community','messaging')
    AND d.consumer=target AND d.status IN ('PENDING','WITHHELD') AND d.next_attempt<=statement_timestamp()
    AND (d.revision=1 OR EXISTS (SELECT FROM delivery prev WHERE prev.subject=d.subject
      AND prev.consumer=target AND prev.revision=d.revision-1 AND prev.status IN ('HISTORICAL','CONFIRMED')))
    AND NOT EXISTS (SELECT FROM delivery p WHERE p.subject=d.subject AND p.consumer=target
      AND p.revision<d.revision AND p.status IN ('PENDING','WITHHELD'))
  ORDER BY d.next_attempt,d.subject,d.revision LIMIT 8 FOR UPDATE OF d SKIP LOCKED
 ), leased AS (
  UPDATE delivery d SET claim=gen_random_uuid(),attempts=attempts+1,next_attempt=clock_timestamp()+interval '10 seconds'
  FROM due WHERE d.consumer=target AND (d.subject,d.revision)=(due.subject,due.revision)
  RETURNING d.claim,d.subject,d.revision)
 SELECT l.claim,j.event FROM leased l JOIN journal j USING(subject,revision)
$$;

-- v3 journal values are flat JSON scalars. Recompute their canonical digest
-- independently of the transport before accepting any receipt.
CREATE OR REPLACE FUNCTION auth_lifecycle.settle_consumer(target text,t uuid,s uuid,r bigint,ack jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
DECLARE e jsonb; expected text; applied bigint;
BEGIN
 IF target IS NULL OR target NOT IN ('profile','chat','matching','realtime','community','messaging') THEN RETURN false; END IF;
 IF ack IS NOT NULL THEN
  SELECT event INTO STRICT e FROM journal WHERE subject=s AND revision=r;
  SELECT encode(sha256(convert_to('{'||string_agg(to_json(key)::text||':'||value::text,',' ORDER BY key COLLATE "C")||'}','UTF8')),'hex')
    INTO expected FROM jsonb_each(e);
  IF NOT coalesce(jsonb_typeof(ack)='object' AND
    (SELECT count(*)=8 FROM jsonb_object_keys(ack)) AND
    ack @> jsonb_build_object('consumer',target,'subject',s,'revision',r,'eventId',e->>'eventId','digest',expected)
    AND ack->>'outcome' IN ('applied','duplicate','gap','conflict')
    AND jsonb_typeof(ack->'quarantined')='boolean'
    AND jsonb_typeof(ack->'currentRevision')='number'
    AND ack->>'currentRevision' ~ '^(0|[1-9][0-9]{0,15})$',false) THEN RETURN false; END IF;
  applied:=(ack->>'currentRevision')::bigint;
  IF applied>9007199254740991 OR (ack->>'outcome'='applied' AND applied<>r) THEN RETURN false; END IF;
 END IF;
 UPDATE delivery d SET claim=NULL,receipt=coalesce(ack,d.receipt),
  status=CASE WHEN ack IS NULL THEN d.status
    WHEN ack->>'outcome' IN ('applied','duplicate') AND ack->>'quarantined'='false'
      AND applied=r AND EXISTS(SELECT FROM account a WHERE a.subject=s AND a.revision=r) THEN 'CONFIRMED'
    WHEN ack->>'outcome' IN ('applied','duplicate') AND applied>=r
      AND EXISTS(SELECT FROM account a WHERE a.subject=s AND a.revision>r AND a.revision>=applied) THEN 'HISTORICAL'
    ELSE 'WITHHELD' END,
  acknowledged_at=CASE WHEN ack IS NOT NULL THEN clock_timestamp() ELSE d.acknowledged_at END,
  next_attempt=clock_timestamp()+interval '1 second'*(least(60,power(2,least(attempts,7)::int)*0.25)+random()*0.25)
 WHERE d.subject=s AND d.revision=r AND d.consumer=target AND d.claim=t
   AND d.status IN ('PENDING','WITHHELD') AND d.next_attempt>clock_timestamp();
 RETURN FOUND;
END $$;
CREATE OR REPLACE FUNCTION auth_lifecycle.claim_profile() RETURNS TABLE(token uuid,payload jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
 SELECT * FROM claim_consumer('profile')
$$;
CREATE OR REPLACE FUNCTION auth_lifecycle.settle(t uuid,s uuid,r bigint,ack jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
BEGIN PERFORM settle_consumer('profile',t,s,r,ack); END $$;

CREATE OR REPLACE VIEW auth_lifecycle.consumer_health AS
 SELECT d.consumer,count(*) FILTER(WHERE d.status='CONFIRMED' AND d.revision=a.revision) AS confirmed_current,
 count(*) FILTER(WHERE d.status='HISTORICAL' OR (d.status='CONFIRMED' AND d.revision<a.revision)) AS historical,
 count(*) FILTER(WHERE d.status='WITHHELD') AS withheld,
 count(*) FILTER(WHERE d.receipt->>'quarantined'='true') AS quarantined,
 sum(greatest(d.attempts-1,0)) AS retries,
 count(*) FILTER(WHERE d.status IN ('PENDING','WITHHELD') AND d.attempts>0 AND d.claim IS NULL) AS unresolved_attempts,
 count(*) FILTER(WHERE d.claim IS NOT NULL AND d.next_attempt<=statement_timestamp()) AS expired_leases
 FROM auth_lifecycle.delivery d JOIN auth_lifecycle.account a USING(subject) GROUP BY d.consumer;

-- This is an account predicate only. No conversation, sender, or contact
-- permission can be inferred from a temporary storage candidate.
CREATE OR REPLACE FUNCTION auth_lifecycle.messaging_state(s uuid)
RETURNS TABLE(revision bigint,decision text) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,auth_lifecycle,pg_temp AS $$
 SELECT c.revision,CASE WHEN c.eligible THEN 'ACTIVE_ELIGIBLE'
 WHEN a.voluntary='DEACTIVATED' AND NOT a.suspended AND NOT a.disabled
   AND EXISTS (SELECT FROM public."User" u WHERE u.id=s AND u."isVerified" AND u."accountStatus"='ACTIVE')
   AND NOT EXISTS(SELECT FROM public.account_deletion_tombstones t WHERE t.auth_subject=s)
   AND NOT EXISTS(SELECT FROM public.safety_operations so WHERE so.subjects @> ARRAY[s]
     AND so.request_metadata->>'purpose'='ACCOUNT_DELETION_V1' AND so.state IN ('REQUESTED','HELD','RECOVERY_REQUIRED'))
 THEN 'DEACTIVATED_STORAGE_CANDIDATE' ELSE 'DENY' END
 FROM public.auth_lifecycle_current c JOIN account a USING(subject) WHERE c.subject=s
$$;
REVOKE ALL ON FUNCTION auth_lifecycle.claim_consumer(text),auth_lifecycle.settle_consumer(text,uuid,uuid,bigint,jsonb),
 auth_lifecycle.messaging_state(uuid) FROM PUBLIC;
REVOKE ALL ON auth_lifecycle.consumer_health FROM PUBLIC;
COMMIT;
