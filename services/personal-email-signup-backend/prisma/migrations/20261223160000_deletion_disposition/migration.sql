BEGIN;
LOCK TABLE auth_lifecycle.account IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE auth_lifecycle.disposition (
 request_id uuid PRIMARY KEY, subject uuid NOT NULL,
 policy text CHECK (policy IN ('PUBLIC_CONTRIBUTIONS_DELETE','PUBLIC_CONTRIBUTIONS_ANONYMIZE')),
 selection_op uuid UNIQUE, selected_at timestamptz,
 terminal_op uuid UNIQUE, terminal_revision bigint, completed_at timestamptz,
 status text NOT NULL CHECK (status IN ('PENDING','UNRESOLVED','AWAITING_CONSUMERS')),
 CHECK ((status='PENDING') = (terminal_op IS NULL)),
 CHECK (status<>'AWAITING_CONSUMERS' OR policy IS NOT NULL)
);
REVOKE ALL ON auth_lifecycle.disposition FROM PUBLIC;
INSERT INTO auth_lifecycle.disposition(request_id,subject,terminal_op,terminal_revision,completed_at,status)
SELECT a.request_id,a.subject,CASE WHEN a.voluntary<>'PENDING_DELETION' THEN a.permanent_id END,
 j.revision,(j.event->>'occurredAt')::timestamptz,
 CASE WHEN a.voluntary='PENDING_DELETION' THEN 'PENDING' ELSE 'UNRESOLVED' END
FROM auth_lifecycle.account a LEFT JOIN auth_lifecycle.journal j
 ON j.subject=a.subject AND j.event->>'action'='FINALIZE_DELETION'
 AND j.event->>'operationId'=a.permanent_id::text
WHERE a.voluntary IN ('PENDING_DELETION','DELETION_IN_PROGRESS','DELETED');
CREATE FUNCTION auth_lifecycle.freeze_disposition() RETURNS trigger LANGUAGE plpgsql
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF OLD.status<>'PENDING' THEN RAISE EXCEPTION 'frozen disposition' USING ERRCODE='23514'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_disposition BEFORE UPDATE OR DELETE ON auth_lifecycle.disposition
 FOR EACH ROW EXECUTE FUNCTION auth_lifecycle.freeze_disposition();
CREATE OR REPLACE FUNCTION public.auth_lifecycle_apply(s uuid, action text, req uuid, challenge uuid, token_digest text,
 credential text, expires bigint) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE a auth_lifecycle.account; moment timestamptz; op uuid; c auth_lifecycle.challenge;
        choice text; decision jsonb;
BEGIN
 -- Preserve the seven-argument ACL and all prior non-selection commands.
 IF split_part(action,'/',1) IN ('REQUEST_DELETION','AMEND_DISPOSITION') THEN
   choice:=split_part(action,'/',2);
   IF choice NOT IN ('PUBLIC_CONTRIBUTIONS_DELETE','PUBLIC_CONTRIBUTIONS_ANONYMIZE')
      OR cardinality(string_to_array(action,'/'))<>2 THEN RETURN '{"denied":"choice"}'; END IF;
   action:=split_part(action,'/',1);
 END IF;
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
 ELSIF action='AMEND_DISPOSITION' AND a.voluntary='PENDING_DELETION' AND req=a.request_id AND moment<a.deadline THEN
   UPDATE auth_lifecycle.disposition SET policy=choice,selection_op=op,selected_at=moment
    WHERE request_id=req AND subject=s AND status='PENDING';
   IF NOT FOUND THEN RETURN '{"denied":"state"}'; END IF;
   RETURN jsonb_build_object('requestId',req,'state',a.voluntary,'revision',a.revision,'disposition',choice);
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
 decision:=auth_lifecycle.append_event(s,CASE WHEN action='FINALIZE_DELETION' THEN a.permanent_id ELSE op END,action,moment);
 IF action='REQUEST_DELETION' THEN
   INSERT INTO auth_lifecycle.disposition(request_id,subject,selection_op,policy,selected_at,status)
   VALUES ((decision->>'requestId')::uuid,s,op,choice,moment,'PENDING');
 ELSIF action='CANCEL_DELETION' THEN
   DELETE FROM auth_lifecycle.disposition WHERE request_id=req AND subject=s AND status='PENDING';
 ELSIF action='FINALIZE_DELETION' THEN
   UPDATE auth_lifecycle.disposition SET terminal_op=a.permanent_id, terminal_revision=(decision->>'revision')::bigint,
     completed_at=moment,status=CASE WHEN policy IS NULL THEN 'UNRESOLVED' ELSE 'AWAITING_CONSUMERS' END
    WHERE request_id=req AND subject=s AND status='PENDING';
   IF NOT FOUND THEN RAISE EXCEPTION 'missing deletion disposition'; END IF;
 END IF;
 RETURN decision;
END $$;
COMMIT;
