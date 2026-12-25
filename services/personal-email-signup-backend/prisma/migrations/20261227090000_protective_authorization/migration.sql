BEGIN;
CREATE TABLE auth_lifecycle.protective_authorization (
 operation_id uuid PRIMARY KEY, subject uuid NOT NULL,
 action text NOT NULL CHECK (action IN ('DEACTIVATE','REQUEST_DELETION')),
 disposition text CHECK (disposition IN ('PUBLIC_CONTRIBUTIONS_DELETE','PUBLIC_CONTRIBUTIONS_ANONYMIZE')),
 command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
 credential_fingerprint text NOT NULL CHECK (credential_fingerprint ~ '^[0-9a-f]{64}$'),
 status text NOT NULL CHECK (status IN ('ACCEPTED','COMPLETED','WITHDRAWN','INVALIDATED')),
 accepted_at timestamptz NOT NULL, settled_at timestamptz, last_attempt timestamptz,
 CHECK ((action='REQUEST_DELETION') = (disposition IS NOT NULL)),
 CHECK ((status='ACCEPTED') = (settled_at IS NULL))
);
CREATE INDEX protective_pending_subject ON auth_lifecycle.protective_authorization(subject) WHERE status='ACCEPTED';
REVOKE ALL ON auth_lifecycle.protective_authorization FROM PUBLIC;
-- Invalidation is durable even if a restriction or identity change is later reversed.
CREATE FUNCTION auth_lifecycle.invalidate_protective(s uuid) RETURNS void LANGUAGE sql
 SET search_path=pg_catalog,pg_temp AS $$
 UPDATE auth_lifecycle.protective_authorization
 SET status='INVALIDATED',settled_at=public.auth_lifecycle_now()
 WHERE subject=s AND status='ACCEPTED'
$$;
CREATE FUNCTION auth_lifecycle.protective_account_invalidation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF (NEW.suspended OR NEW.disabled) AND (NEW.suspended IS DISTINCT FROM OLD.suspended OR NEW.disabled IS DISTINCT FROM OLD.disabled) THEN
   PERFORM auth_lifecycle.invalidate_protective(NEW.subject);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protective_account_invalidation AFTER UPDATE OF suspended,disabled ON auth_lifecycle.account
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.protective_account_invalidation();
CREATE FUNCTION auth_lifecycle.protective_credential_invalidation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   PERFORM auth_lifecycle.invalidate_protective(OLD.user_id);
   RETURN OLD;
 END IF;
 IF NEW.password_hash IS DISTINCT FROM OLD.password_hash OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
   PERFORM auth_lifecycle.invalidate_protective(OLD.user_id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protective_credential_invalidation AFTER UPDATE OR DELETE ON public.password_credentials
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.protective_credential_invalidation();
CREATE FUNCTION auth_lifecycle.protective_identity_invalidation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.email IS DISTINCT FROM OLD.email OR NEW."isVerified" IS DISTINCT FROM OLD."isVerified" THEN
   PERFORM auth_lifecycle.invalidate_protective(OLD.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protective_identity_invalidation AFTER UPDATE OF email,"isVerified" ON public."User"
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.protective_identity_invalidation();
CREATE FUNCTION public.auth_pending_protective(s uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM auth_lifecycle.protective_authorization WHERE subject=s AND status='ACCEPTED')
$$;
-- Preserve the existing view columns and add the accepted intent to eligibility.
CREATE OR REPLACE VIEW public.auth_lifecycle_current AS
 SELECT a.subject,a.revision,j.event,
   (a.voluntary='ACTIVE' AND NOT a.suspended AND NOT a.disabled
    AND EXISTS (SELECT 1 FROM public."User" u WHERE u.id=a.subject
                  AND u."isVerified" AND u."accountStatus"='ACTIVE')
    AND NOT EXISTS (SELECT 1 FROM public.account_deletion_tombstones t WHERE t.auth_subject=a.subject)
    AND NOT EXISTS (SELECT 1 FROM public.safety_operations so
      WHERE so.subjects @> ARRAY[a.subject] AND so.request_metadata->>'purpose'='ACCOUNT_DELETION_V1'
      AND so.state IN ('REQUESTED','HELD','RECOVERY_REQUIRED'))
    AND NOT EXISTS (SELECT 1 FROM auth_lifecycle.protective_authorization p
                    WHERE p.subject=a.subject AND p.status='ACCEPTED')) eligible
 FROM auth_lifecycle.account a JOIN auth_lifecycle.journal j USING(subject,revision);
-- Only a per-operation digest survives acceptance. Resolve the verified current
-- owner again under the User lock. No stored value can serve as a login proof.
CREATE FUNCTION auth_lifecycle.protective_owner(op uuid,s uuid,h text,fingerprint text)
RETURNS text LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
 WITH current_owner AS (
   SELECT encode(sha256(convert_to(u.email||':'||c.password_hash,'UTF8')),'hex') AS proof
   FROM public."User" u JOIN public.password_credentials c ON c.user_id=u.id
   WHERE u.id=s AND u."isVerified"
 )
 SELECT proof FROM current_owner
 WHERE encode(sha256(convert_to(op::text||':'||h||':'||proof,'UTF8')),'hex')=fingerprint
$$;
REVOKE ALL ON FUNCTION auth_lifecycle.protective_owner(uuid,uuid,text,text) FROM PUBLIC;
CREATE FUNCTION public.auth_protective_accept(op uuid,s uuid,act text,choice text,h text,proof text,expiry bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account; p auth_lifecycle.protective_authorization; expected text; soc text;
BEGIN
 IF act NOT IN ('DEACTIVATE','REQUEST_DELETION') OR
    (act='DEACTIVATE' AND choice IS NOT NULL) OR
    (act='REQUEST_DELETION' AND (choice IS NULL OR choice NOT IN ('PUBLIC_CONTRIBUTIONS_DELETE','PUBLIC_CONTRIBUTIONS_ANONYMIZE'))) THEN RETURN false; END IF;
 expected:=encode(sha256(convert_to('["auth-account-management-v3","'||s::text||'","'||act||'",null,null,null'||
   CASE WHEN choice IS NULL THEN '' ELSE ',"'||choice||'"' END||']','UTF8')),'hex');
 IF h IS DISTINCT FROM expected THEN RETURN false; END IF;
 soc:=encode(sha256(convert_to('{"callerId":"auth-account-lifecycle","type":"ACCOUNT_MUTATION","subjects":["'||s::text||'"],"resourceKeys":["account:'||s::text||'"],"commandHash":"'||h||'"}','UTF8')),'hex');
 IF NOT EXISTS (SELECT 1 FROM public.safety_operations WHERE id=op AND operation_type='ACCOUNT_MUTATION'
   AND caller_service_id='auth-account-lifecycle' AND subjects=ARRAY[s] AND request_hash=soc
   AND state IN ('REQUESTED','HELD','RECOVERY_REQUIRED')) THEN RETURN false; END IF;
 PERFORM id FROM public."User" WHERE id=s FOR UPDATE;
 SELECT * INTO a FROM auth_lifecycle.account WHERE subject=s FOR UPDATE;
 SELECT * INTO p FROM auth_lifecycle.protective_authorization WHERE operation_id=op FOR UPDATE;
 IF FOUND THEN
   IF p.status='ACCEPTED' AND (a.subject IS NULL OR a.suspended OR a.disabled OR
      auth_lifecycle.protective_owner(op,s,h,p.credential_fingerprint) IS NULL) THEN
     UPDATE auth_lifecycle.protective_authorization SET status='INVALIDATED',settled_at=public.auth_lifecycle_now() WHERE operation_id=op;
     RETURN false;
   END IF;
   RETURN p.subject=s AND p.action=act AND p.disposition IS NOT DISTINCT FROM choice AND p.command_hash=h
     AND p.status='ACCEPTED' AND NOT a.suspended AND NOT a.disabled
     AND auth_lifecycle.protective_owner(op,s,h,p.credential_fingerprint) IS NOT NULL;
 END IF;
 IF a.subject IS NULL OR a.suspended OR a.disabled OR
   (act='DEACTIVATE' AND a.voluntary<>'ACTIVE') OR
   (act='REQUEST_DELETION' AND a.voluntary NOT IN ('ACTIVE','DEACTIVATED')) OR
   auth_lifecycle.valid_login(s,proof,expiry) IS NOT TRUE THEN RETURN false; END IF;
 INSERT INTO auth_lifecycle.protective_authorization(operation_id,subject,action,disposition,command_hash,credential_fingerprint,status,accepted_at) VALUES(op,s,act,choice,h,
   encode(sha256(convert_to(op::text||':'||h||':'||proof,'UTF8')),'hex'),'ACCEPTED',public.auth_lifecycle_now());
 RETURN true;
END $$;
CREATE FUNCTION public.auth_protective_apply(op uuid,s uuid,act text,choice text,h text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p auth_lifecycle.protective_authorization; a auth_lifecycle.account; result jsonb;
BEGIN
 IF current_setting('app.safety_operation_id',true) IS DISTINCT FROM op::text THEN RAISE EXCEPTION 'operation mismatch'; END IF;
 PERFORM id FROM public."User" WHERE id=s FOR UPDATE;
 SELECT * INTO a FROM auth_lifecycle.account WHERE subject=s FOR UPDATE;
 SELECT * INTO p FROM auth_lifecycle.protective_authorization WHERE operation_id=op FOR UPDATE;
 IF p.subject IS DISTINCT FROM s OR p.action IS DISTINCT FROM act OR p.disposition IS DISTINCT FROM choice
    OR p.command_hash IS DISTINCT FROM h OR p.status IS DISTINCT FROM 'ACCEPTED' THEN RETURN '{"denied":"authorization"}'; END IF;
 IF a.subject IS NULL OR a.suspended OR a.disabled OR auth_lifecycle.protective_owner(op,s,h,p.credential_fingerprint) IS NULL THEN
   UPDATE auth_lifecycle.protective_authorization SET status='INVALIDATED',settled_at=public.auth_lifecycle_now() WHERE operation_id=op;
   RETURN '{"denied":"authorization"}';
 END IF;
 result:=public.auth_lifecycle_apply(s,act||CASE WHEN choice IS NULL THEN '' ELSE '/'||choice END,NULL,NULL,NULL,
   auth_lifecycle.protective_owner(op,s,h,p.credential_fingerprint),floor(extract(epoch FROM clock_timestamp()))::bigint+5);
 IF result->>'denied' IS NULL THEN
   UPDATE auth_lifecycle.protective_authorization SET status='COMPLETED',settled_at=public.auth_lifecycle_now() WHERE operation_id=op;
 ELSE
   UPDATE auth_lifecycle.protective_authorization SET status='INVALIDATED',settled_at=public.auth_lifecycle_now() WHERE operation_id=op;
 END IF;
 RETURN result;
END $$;
CREATE FUNCTION public.auth_protective_withdraw(op uuid,s uuid,proof text,expiry bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM id FROM public."User" WHERE id=s FOR UPDATE;
 IF auth_lifecycle.valid_login(s,proof,expiry) IS NOT TRUE THEN RETURN false; END IF;
 UPDATE auth_lifecycle.protective_authorization SET status='WITHDRAWN',settled_at=public.auth_lifecycle_now()
 WHERE operation_id=op AND subject=s AND status='ACCEPTED';
 RETURN FOUND;
END $$;
CREATE FUNCTION public.auth_protective_due(n integer) RETURNS TABLE(operation_id uuid,subject uuid,action text,disposition text,command_hash text,status text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH page AS (
   SELECT p.operation_id FROM auth_lifecycle.protective_authorization p
   JOIN public.safety_operations so ON so.id=p.operation_id
   WHERE p.status IN ('ACCEPTED','WITHDRAWN','INVALIDATED') AND so.state IN ('REQUESTED','HELD','RECOVERY_REQUIRED')
   ORDER BY p.last_attempt NULLS FIRST,p.accepted_at,p.operation_id
   LIMIT greatest(1,least(n,100)) FOR UPDATE OF p SKIP LOCKED
 ), rotated AS (
   UPDATE auth_lifecycle.protective_authorization p SET last_attempt=clock_timestamp()
   FROM page WHERE p.operation_id=page.operation_id
   RETURNING p.operation_id,p.subject,p.action,p.disposition,p.command_hash,p.status
 ) SELECT * FROM rotated
$$;
REVOKE ALL ON FUNCTION auth_lifecycle.invalidate_protective(uuid),auth_lifecycle.protective_account_invalidation(),
 auth_lifecycle.protective_credential_invalidation(),auth_lifecycle.protective_identity_invalidation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_pending_protective(uuid),public.auth_protective_accept(uuid,uuid,text,text,text,text,bigint),
 public.auth_protective_apply(uuid,uuid,text,text,text),public.auth_protective_withdraw(uuid,uuid,text,bigint),public.auth_protective_due(integer) FROM PUBLIC;
COMMIT;
