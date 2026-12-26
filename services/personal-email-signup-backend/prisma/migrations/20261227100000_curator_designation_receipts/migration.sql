BEGIN;

-- SQL-only Auth lifecycle evidence. No implicit grant, backfill or privileged caller.
CREATE TABLE auth_lifecycle.curator_designation_receipt (
  origin text NOT NULL CHECK (origin IN ('COMMUNITY','CHALANT')),
  decision_id uuid NOT NULL,
  decision_revision bigint NOT NULL CHECK (decision_revision > 0),
  scope_id text NOT NULL,
  subject uuid NOT NULL REFERENCES public."User"(id) ON DELETE CASCADE,
  designation_revision bigint NOT NULL CHECK (designation_revision > 0),
  issued boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(origin,decision_id,decision_revision),
  CHECK ((origin='COMMUNITY' AND scope_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
      OR (origin='CHALANT' AND scope_id='GLOBAL'))
);
CREATE INDEX curator_designation_subject ON auth_lifecycle.curator_designation_receipt(subject);
REVOKE ALL ON auth_lifecycle.curator_designation_receipt FROM PUBLIC;

-- The lifecycle view includes active credentials, tombstone and protective fences.
CREATE FUNCTION public.auth_curator_observe(s uuid) RETURNS jsonb
LANGUAGE sql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object(
   'authSubject', s,
   'outcome', CASE WHEN a.eligible IS NULL THEN 'PENDING'
                   WHEN a.eligible AND d.state='CURRENT' THEN 'CURRENT'
                   ELSE 'DENIED' END,
   'designationRevision', CASE WHEN a.eligible THEN d.revision::text END,
   'expiresAt', floor(extract(epoch FROM statement_timestamp())*1000)+2000)
 FROM (SELECT s AS subject) r
 LEFT JOIN public.auth_lifecycle_current a USING(subject)
 LEFT JOIN public.platform_designation_facts d
   ON d.auth_subject=r.subject AND d.designation='CURATOR'
$$;
REVOKE ALL ON FUNCTION public.auth_curator_observe(uuid) FROM PUBLIC;

-- Execute only inside the isolated Auth transition service, after external verification.
-- No updates to current or revoked grants. Never compensate by revoking a designation.
CREATE FUNCTION public.auth_curator_ensure(
  src text, decision uuid, rev bigint, scope_key text, s uuid, expiry_ms bigint
) RETURNS text LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET lock_timeout='600ms' AS $$
DECLARE
  prior auth_lifecycle.curator_designation_receipt;
  designation_row public.platform_designation_facts;
  created boolean;
BEGIN
  IF src NOT IN ('COMMUNITY','CHALANT') OR rev < 1 OR
     (src='CHALANT' AND scope_key <> 'GLOBAL') OR
     (src='COMMUNITY' AND scope_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  THEN RETURN 'CONFLICT'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(src||decision::text,0));
  SELECT * INTO prior FROM auth_lifecycle.curator_designation_receipt
    WHERE origin=src AND decision_id=decision ORDER BY decision_revision DESC LIMIT 1;
  IF FOUND AND (prior.subject<>s OR prior.scope_id<>scope_key OR prior.decision_revision>rev)
    THEN RETURN 'CONFLICT'; END IF;

  PERFORM 1 FROM public."User" WHERE id=s FOR UPDATE;
  IF NOT FOUND THEN RETURN 'PENDING'; END IF;
  PERFORM 1 FROM auth_lifecycle.account WHERE subject=s FOR UPDATE;
  IF NOT FOUND THEN RETURN 'PENDING'; END IF;
  SELECT * INTO designation_row FROM public.platform_designation_facts
    WHERE auth_subject=s AND designation='CURATOR' FOR UPDATE;
  created:=NOT FOUND;
  IF NOT EXISTS(SELECT 1 FROM public.auth_lifecycle_current WHERE subject=s AND eligible)
    OR designation_row.state='REVOKED' THEN RETURN 'DENIED'; END IF;
  IF expiry_ms<=extract(epoch FROM clock_timestamp())*1000 THEN RETURN 'PENDING'; END IF;
  IF prior.decision_revision=rev THEN
    IF prior.designation_revision IS DISTINCT FROM designation_row.revision THEN RETURN 'CONFLICT'; END IF;
    RETURN 'CURRENT';
  END IF;
  IF created THEN
    INSERT INTO public.platform_designation_facts(id,auth_subject,designation)
      VALUES(gen_random_uuid(),s,'CURATOR') RETURNING * INTO designation_row;
  END IF;
  INSERT INTO auth_lifecycle.curator_designation_receipt
    (origin,decision_id,decision_revision,scope_id,subject,designation_revision,issued)
    VALUES(src,decision,rev,scope_key,s,designation_row.revision,created);
  IF expiry_ms<=extract(epoch FROM clock_timestamp())*1000 THEN
    RAISE EXCEPTION 'curator transition expired' USING ERRCODE='40001';
  END IF;
  RETURN 'CURRENT';
END $$;
REVOKE ALL ON FUNCTION public.auth_curator_ensure(text,uuid,bigint,text,uuid,bigint) FROM PUBLIC;
COMMIT;
