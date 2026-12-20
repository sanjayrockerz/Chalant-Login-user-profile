BEGIN;
-- SQL-only authority. Prisma's existing public models and v1 receipts stay intact.
CREATE SCHEMA auth_lifecycle;
REVOKE ALL ON SCHEMA auth_lifecycle FROM PUBLIC;

CREATE TABLE auth_lifecycle.journal (
  subject uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  event jsonb NOT NULL,
  PRIMARY KEY(subject,revision)
);
CREATE UNIQUE INDEX auth_lifecycle_event_identity ON auth_lifecycle.journal ((event->>'eventId'));
CREATE TABLE auth_lifecycle.account (
  subject uuid PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 0,
  voluntary text NOT NULL DEFAULT 'ACTIVE' CHECK (voluntary IN
    ('ACTIVE','DEACTIVATED','PENDING_DELETION','DELETION_IN_PROGRESS','DELETED')),
  suspended boolean NOT NULL,
  disabled boolean NOT NULL,
  prior_state text CHECK (prior_state IN ('ACTIVE','DEACTIVATED')),
  request_id uuid UNIQUE,
  requested_at timestamptz,
  deadline timestamptz,
  decision_id uuid UNIQUE,
  permanent_id uuid UNIQUE,
  claim_after timestamptz,
  CHECK ((voluntary IN ('PENDING_DELETION','DELETION_IN_PROGRESS','DELETED')) =
         (request_id IS NOT NULL AND prior_state IS NOT NULL AND requested_at IS NOT NULL
          AND deadline IS NOT NULL AND decision_id IS NOT NULL AND permanent_id IS NOT NULL)),
  CHECK (deadline = requested_at + interval '720 hours')
);
CREATE INDEX auth_lifecycle_due_scan ON auth_lifecycle.account (deadline,subject)
  WHERE voluntary IN ('PENDING_DELETION','DELETION_IN_PROGRESS');
CREATE TABLE auth_lifecycle.challenge (
  subject uuid PRIMARY KEY,
  challenge_id uuid UNIQUE NOT NULL,
  request_id uuid NOT NULL,
  revision bigint NOT NULL,
  purpose text NOT NULL CHECK (purpose='CANCEL_DELETION'),
  credential_hash text NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  consumed_at timestamptz
);
-- Local notification adapter. This inbox has no external dispatcher.
CREATE TABLE auth_lifecycle.security_notifications (
  subject uuid NOT NULL,
  revision bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('REACTIVATE','CANCEL_DELETION')),
  queued_at timestamptz NOT NULL,
  PRIMARY KEY(subject,revision)
);
CREATE VIEW public.auth_lifecycle_journal AS SELECT subject,revision,event FROM auth_lifecycle.journal;
CREATE VIEW public.auth_lifecycle_current AS
 SELECT a.subject,a.revision,j.event,
   (a.voluntary='ACTIVE' AND NOT a.suspended AND NOT a.disabled
    AND EXISTS (SELECT 1 FROM public."User" u WHERE u.id=a.subject
                  AND u."isVerified" AND u."accountStatus"='ACTIVE')
    AND NOT EXISTS (SELECT 1 FROM public.account_deletion_tombstones t WHERE t.auth_subject=a.subject)
    AND NOT EXISTS (SELECT 1 FROM public.safety_operations so
      WHERE so.subjects @> ARRAY[a.subject] AND so.request_metadata->>'purpose'='ACCOUNT_DELETION_V1'
      AND so.state IN ('REQUESTED','HELD','RECOVERY_REQUIRED'))) eligible
 FROM auth_lifecycle.account a JOIN auth_lifecycle.journal j USING(subject,revision);
CREATE FUNCTION public.auth_lifecycle_now() RETURNS timestamptz LANGUAGE sql VOLATILE
  AS $$SELECT date_trunc('milliseconds',clock_timestamp())$$;
CREATE FUNCTION auth_lifecycle.iso(t timestamptz) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  AS $$SELECT to_char(t AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')$$;

-- Only called after serializing the account. A cancellation snapshots the tuple
-- before clearing it from the active record in the same transaction.
CREATE FUNCTION auth_lifecycle.append_event(s uuid, op uuid, action text, at_time timestamptz)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account; result jsonb;
BEGIN
 UPDATE auth_lifecycle.account SET revision=revision+1 WHERE subject=s RETURNING * INTO STRICT a;
 result:=jsonb_build_object(
   'eventType','auth.lifecycle.v3','version',3,'source','auth','scope','ACCOUNT',
   'subject',s,'eventId',gen_random_uuid(),'operationId',op,'revision',a.revision,
   'action',action,'occurredAt',auth_lifecycle.iso(at_time),
   'state',CASE WHEN action='CANCEL_DELETION' THEN a.prior_state ELSE a.voluntary END,
   'priorState',a.prior_state,'requestId',a.request_id,'requestedAt',auth_lifecycle.iso(a.requested_at),
   'recoveryDeadline',auth_lifecycle.iso(a.deadline),'suspended',a.suspended,'disabled',a.disabled,
   'terminalOperationId',CASE WHEN a.voluntary IN ('DELETION_IN_PROGRESS','DELETED') THEN a.permanent_id END);
 IF action='CANCEL_DELETION' THEN
   UPDATE auth_lifecycle.account SET voluntary=a.prior_state,prior_state=NULL,request_id=NULL,
     requested_at=NULL,deadline=NULL,decision_id=NULL,permanent_id=NULL,claim_after=NULL WHERE subject=s;
 END IF;
 INSERT INTO auth_lifecycle.journal(subject,revision,event) VALUES (s,a.revision,result);
 IF action IN ('REACTIVATE','CANCEL_DELETION') THEN
   INSERT INTO auth_lifecycle.security_notifications VALUES(s,a.revision,action,at_time);
 END IF;
 RETURN result;
END $$;

CREATE FUNCTION auth_lifecycle.bootstrap(s uuid, status text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 INSERT INTO auth_lifecycle.account(subject,suspended,disabled) VALUES(s,status='SUSPENDED',status='DISABLED');
 PERFORM auth_lifecycle.append_event(s,gen_random_uuid(),'BOOTSTRAP',public.auth_lifecycle_now());
END $$;
CREATE FUNCTION auth_lifecycle.on_signup() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM auth_lifecycle.bootstrap(NEW.id,NEW."accountStatus"::text);
 RETURN NEW;
END $$;
CREATE TRIGGER lifecycle_signup AFTER INSERT ON public."User"
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.on_signup();
DO $$DECLARE u record;
BEGIN
 FOR u IN SELECT id,"accountStatus" FROM public."User" LOOP
   PERFORM auth_lifecycle.bootstrap(u.id,u."accountStatus"::text);
 END LOOP;
END $$;

CREATE FUNCTION auth_lifecycle.revoke_sessions(s uuid, at_time timestamptz) RETURNS void
 LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 WITH revoked AS (
   UPDATE public.identity_sessions SET revoked_at=at_time AT TIME ZONE 'UTC'
    WHERE user_id=s AND revoked_at IS NULL RETURNING id,gen_random_uuid() eid
 )
 INSERT INTO public.chat_profile_provisioning_outbox(id,event_type,aggregate_id,payload)
 SELECT eid,'auth.lifecycle.v1',s,jsonb_build_object('eventId',eid,'eventType','auth.lifecycle.v1',
    'version',1,'subject',s,'scope','SESSION','action','SESSION_REVOKED','sessionId',id,
    'occurredAt',auth_lifecycle.iso(at_time)) FROM revoked;
 DELETE FROM public."RefreshToken" WHERE "userId"=s;
END $$;

-- Existing User status guard has already checked the live SOC fence. The
-- legacy enum is just a summary. An explicit clear changes one authority.
CREATE FUNCTION auth_lifecycle.admin_status() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account; moment timestamptz; removing text;
BEGIN
 IF NEW."account_status_version"=OLD."account_status_version" AND
    OLD."accountStatus"=NEW."accountStatus" THEN RETURN NEW; END IF;
 SELECT * INTO STRICT a FROM auth_lifecycle.account WHERE subject=NEW.id FOR UPDATE;
 removing:=nullif(current_setting('app.lifecycle_clear',true),'');
 IF removing='SUSPENDED' THEN a.suspended:=false;
 ELSIF removing='DISABLED' THEN a.disabled:=false;
 ELSIF NEW."accountStatus"='SUSPENDED' THEN a.suspended:=true;
 ELSIF NEW."accountStatus"='DISABLED' THEN a.disabled:=true;
 ELSIF a.disabled AND a.suspended THEN RAISE EXCEPTION 'explicit restriction required';
 ELSE a.disabled:=false; a.suspended:=false;
 END IF;
 IF (NEW."accountStatus"='ACTIVE') IS DISTINCT FROM (NOT a.disabled AND NOT a.suspended)
    OR (NEW."accountStatus"='SUSPENDED' AND NOT a.suspended)
    OR (NEW."accountStatus"='DISABLED' AND NOT a.disabled) THEN
    RAISE EXCEPTION 'inconsistent restriction summary';
 END IF;
 moment:=public.auth_lifecycle_now();
 UPDATE auth_lifecycle.account SET suspended=a.suspended,disabled=a.disabled WHERE subject=NEW.id;
 IF a.suspended OR a.disabled THEN PERFORM auth_lifecycle.revoke_sessions(NEW.id,moment); END IF;
 PERFORM auth_lifecycle.append_event(NEW.id,current_setting('app.safety_operation_id')::uuid,
   'RESTRICTIONS_CHANGED',moment);
 RETURN NEW;
END $$;
CREATE TRIGGER lifecycle_admin AFTER UPDATE OF "accountStatus",account_status_version ON public."User"
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.admin_status();

-- Bind the management credential to current verified canonical password and
-- address. Recheck after waiting for the User row. No token is stored here.
CREATE FUNCTION auth_lifecycle.valid_login(s uuid, proof text, expires bigint) RETURNS boolean
 LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
 SELECT expires > extract(epoch FROM clock_timestamp()) AND EXISTS (
   SELECT 1 FROM public."User" u JOIN public.password_credentials p ON p.user_id=u.id
    WHERE u.id=s AND u."isVerified"
    AND encode(sha256(convert_to(u.email||':'||p.password_hash,'UTF8')),'hex')=proof)
$$;
CREATE FUNCTION public.auth_lifecycle_challenge(s uuid, req uuid, challenge uuid, token_digest text,
 credential text, expires bigint) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account; moment timestamptz;
BEGIN
 PERFORM id FROM public."User" WHERE id=s FOR UPDATE;
 SELECT * INTO a FROM auth_lifecycle.account WHERE subject=s FOR UPDATE;
 moment:=public.auth_lifecycle_now();
 IF a.voluntary IS DISTINCT FROM 'PENDING_DELETION' OR a.request_id IS DISTINCT FROM req
    OR moment>=a.deadline OR auth_lifecycle.valid_login(s,credential,expires) IS NOT TRUE THEN RETURN false; END IF;
 INSERT INTO auth_lifecycle.challenge(subject,challenge_id,request_id,revision,purpose,credential_hash,token_hash,expires_at)
 VALUES(s,challenge,req,a.revision,'CANCEL_DELETION',credential,token_digest,moment+interval '5 minutes')
 ON CONFLICT(subject) DO UPDATE SET challenge_id=excluded.challenge_id,request_id=excluded.request_id,
    revision=excluded.revision,credential_hash=excluded.credential_hash,token_hash=excluded.token_hash,
    expires_at=excluded.expires_at,attempts=0,consumed_at=NULL;
 RETURN true;
END $$;

-- Always return a durable denial for a business rejection. Throwing it from
-- the SOC callback would roll back the attempt and strand a HELD resource.
CREATE FUNCTION public.auth_lifecycle_apply(s uuid, action text, req uuid, challenge uuid, token_digest text,
 credential text, expires bigint) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account; moment timestamptz; op uuid; c auth_lifecycle.challenge;
BEGIN
 op:=nullif(current_setting('app.safety_operation_id',true),'')::uuid;
 IF NOT EXISTS (SELECT 1 FROM public.safety_resources r JOIN public.safety_operations so ON so.id=r.owner_operation_id
      WHERE r.resource_key='account:'||s::text AND so.id=op AND so.subjects=ARRAY[s]
        AND so.caller_service_id='auth-account-lifecycle' AND so.operation_type='ACCOUNT_MUTATION'
        AND so.state='HELD' AND r.fence_epoch::text=current_setting('app.safety_fence_epoch',true)
        AND so.fence_epochs->>r.resource_key=r.fence_epoch::text) THEN
   RAISE EXCEPTION 'missing SOC ownership' USING ERRCODE='23514';
 END IF;
 PERFORM id FROM public."User" WHERE id=s FOR UPDATE;
 SELECT * INTO a FROM auth_lifecycle.account WHERE subject=s FOR UPDATE;
 IF action='CANCEL_DELETION' THEN
   SELECT * INTO c FROM auth_lifecycle.challenge WHERE subject=s FOR UPDATE;
 END IF;
 moment:=public.auth_lifecycle_now();
 IF a.subject IS NULL OR a.voluntary IN ('DELETED','DELETION_IN_PROGRESS') OR
   EXISTS (SELECT 1 FROM public.account_deletion_tombstones WHERE auth_subject=s) OR
   EXISTS (SELECT 1 FROM public.safety_operations WHERE subjects @> ARRAY[s]
     AND request_metadata->>'purpose'='ACCOUNT_DELETION_V1' AND state IN ('REQUESTED','HELD','RECOVERY_REQUIRED')) THEN
   RETURN '{"denied":"permanent"}';
 END IF;
 IF action<>'FINALIZE_DELETION' AND auth_lifecycle.valid_login(s,credential,expires) IS NOT TRUE THEN
   RETURN '{"denied":"credential"}';
 END IF;
 IF action='DEACTIVATE' AND a.voluntary='ACTIVE' THEN
   UPDATE auth_lifecycle.account SET voluntary='DEACTIVATED' WHERE subject=s;
   PERFORM auth_lifecycle.revoke_sessions(s,moment);
 ELSIF action='REACTIVATE' AND a.voluntary='DEACTIVATED' THEN
   UPDATE auth_lifecycle.account SET voluntary='ACTIVE' WHERE subject=s;
 ELSIF action='REQUEST_DELETION' AND a.voluntary IN ('ACTIVE','DEACTIVATED') THEN
   UPDATE auth_lifecycle.account SET prior_state=a.voluntary,voluntary='PENDING_DELETION',
     request_id=gen_random_uuid(),requested_at=moment,deadline=moment+interval '720 hours',
     decision_id=gen_random_uuid(),permanent_id=gen_random_uuid(),claim_after=NULL WHERE subject=s;
   PERFORM auth_lifecycle.revoke_sessions(s,moment);
 ELSIF action='CANCEL_DELETION' AND a.voluntary='PENDING_DELETION' AND req=a.request_id THEN
   IF moment>=a.deadline THEN RETURN '{"denied":"expired"}'; END IF;
   IF c.challenge_id IS DISTINCT FROM challenge OR c.request_id IS DISTINCT FROM req OR c.revision<>a.revision
     OR c.purpose<>'CANCEL_DELETION' OR c.expires_at<=moment OR c.attempts>=5 OR c.consumed_at IS NOT NULL
     OR c.credential_hash IS DISTINCT FROM credential THEN RETURN '{"denied":"challenge"}'; END IF;
   IF token_digest IS DISTINCT FROM c.token_hash THEN
     UPDATE auth_lifecycle.challenge SET attempts=attempts+1 WHERE subject=s;
     RETURN '{"denied":"challenge"}';
   END IF;
   UPDATE auth_lifecycle.challenge SET consumed_at=moment WHERE subject=s;
 ELSIF action='FINALIZE_DELETION' AND a.voluntary='PENDING_DELETION' AND req=a.request_id
       AND moment>=a.deadline AND op=a.decision_id THEN
   UPDATE auth_lifecycle.account SET voluntary='DELETION_IN_PROGRESS',claim_after=NULL WHERE subject=s;
 ELSE RETURN '{"denied":"state"}'; END IF;
 RETURN auth_lifecycle.append_event(s,CASE WHEN action='FINALIZE_DELETION' THEN a.permanent_id ELSE op END,action,moment);
END $$;

-- Short lease only. A crash after the irreversible decision resumes at the
-- same permanent ID, including the gap before the v1 SOC operation exists.
CREATE FUNCTION public.auth_lifecycle_due(batch_size integer)
RETURNS TABLE(subject uuid, request_id uuid, decision_id uuid, permanent_id uuid, voluntary text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH due AS (
  SELECT a.subject FROM auth_lifecycle.account a
  WHERE a.voluntary IN ('PENDING_DELETION','DELETION_IN_PROGRESS')
    AND (a.voluntary='DELETION_IN_PROGRESS' OR a.deadline<=public.auth_lifecycle_now())
    AND (a.claim_after IS NULL OR a.claim_after<=clock_timestamp())
    AND NOT EXISTS (SELECT 1 FROM public.safety_operations so WHERE so.id=a.permanent_id)
  ORDER BY a.deadline,a.subject LIMIT greatest(1,least(25,batch_size)) FOR UPDATE SKIP LOCKED
 )
 UPDATE auth_lifecycle.account a SET claim_after=clock_timestamp()+interval '15 seconds'
 FROM due WHERE a.subject=due.subject RETURNING a.subject,a.request_id,a.decision_id,a.permanent_id,a.voluntary
$$;

-- Guard every new v1 start, including old binaries. Existing PREPARING
-- operations remain recoverable. No new permits for suppressed subjects.
CREATE FUNCTION auth_lifecycle.guard_operation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.request_metadata->>'purpose'='ACCOUNT_DELETION_V1' AND
    (TG_OP='INSERT' OR OLD.request_metadata->>'purpose' IS DISTINCT FROM 'ACCOUNT_DELETION_V1') AND
    NOT EXISTS (SELECT 1 FROM auth_lifecycle.account a WHERE a.subject=NEW.subjects[1]
     AND a.voluntary='DELETION_IN_PROGRESS' AND a.permanent_id=NEW.id) THEN
   RAISE EXCEPTION 'deletion must first reach an authorized irreversible decision' USING ERRCODE='23514';
 END IF;
 IF NEW.state='CHECKED' AND NEW.operation_type IN ('DISCLOSURE','MATCH','HISTORY_READ')
    AND EXISTS (SELECT 1 FROM unnest(NEW.subjects) s WHERE NOT EXISTS
        (SELECT 1 FROM public.auth_lifecycle_current c WHERE c.subject=s AND c.eligible)) THEN
   RAISE EXCEPTION 'permit requires eligible accounts' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lifecycle_operation BEFORE INSERT OR UPDATE OF state,request_metadata ON public.safety_operations
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.guard_operation();

-- Receipt and tombstone checks occur after User deletion but in the same
-- source transaction. Older operations cannot invent a v3 recovery tuple.
CREATE FUNCTION auth_lifecycle.on_terminal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account;
BEGIN
 IF NEW.state='FINALIZED' AND OLD.state='SOURCE_COMMITTED' AND
    NEW.request_metadata->>'purpose'='ACCOUNT_DELETION_V1' THEN
   SELECT * INTO a FROM auth_lifecycle.account WHERE subject=NEW.subjects[1] FOR UPDATE;
   IF a.voluntary='DELETION_IN_PROGRESS' THEN
     IF a.permanent_id IS DISTINCT FROM NEW.id OR NEW.request_metadata->>'phase' IS DISTINCT FROM 'CLEANUP_IN_PROGRESS'
       OR jsonb_array_length(NEW.request_metadata->'fenceReceipts') IS DISTINCT FROM 3
       OR NEW.source_receipt->>'operationId' IS DISTINCT FROM NEW.id::text
       OR EXISTS (SELECT 1 FROM public."User" WHERE id=a.subject)
       OR NOT EXISTS (SELECT 1 FROM public.account_deletion_tombstones t WHERE t.auth_subject=a.subject
          AND t.lifecycle_revision::text=NEW.request_metadata->>'lifecycleRevision') THEN
       RAISE EXCEPTION 'missing permanent deletion evidence' USING ERRCODE='23514';
     END IF;
     UPDATE auth_lifecycle.account SET voluntary='DELETED',claim_after=NULL WHERE subject=a.subject;
     DELETE FROM auth_lifecycle.challenge WHERE subject=a.subject;
     PERFORM auth_lifecycle.append_event(a.subject,NEW.id,'DELETED',public.auth_lifecycle_now());
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lifecycle_terminal AFTER UPDATE OF state ON public.safety_operations
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.on_terminal();

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA auth_lifecycle FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_lifecycle_now(),public.auth_lifecycle_due(integer),
 public.auth_lifecycle_apply(uuid,text,uuid,uuid,text,text,bigint),
 public.auth_lifecycle_challenge(uuid,uuid,uuid,text,text,bigint) FROM PUBLIC;
COMMIT;
