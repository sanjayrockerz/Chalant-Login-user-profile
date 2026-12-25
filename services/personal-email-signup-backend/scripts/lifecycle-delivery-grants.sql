BEGIN;
GRANT USAGE ON SCHEMA auth_lifecycle TO :"runtime_role", :"delivery_role";
GRANT SELECT (subject,revision,consumer,status) ON auth_lifecycle.delivery TO :"runtime_role";
GRANT SELECT ON public.auth_lifecycle_current,public.auth_lifecycle_journal,auth_lifecycle.delivery_health TO :"delivery_role";
GRANT INSERT,SELECT,DELETE ON auth_lifecycle.nonce TO :"delivery_role";
GRANT INSERT ON auth_lifecycle.attestation TO :"delivery_role";
GRANT EXECUTE ON FUNCTION auth_lifecycle.claim_profile(),auth_lifecycle.settle(uuid,uuid,bigint,jsonb) TO :"delivery_role";

SELECT to_regclass('auth_lifecycle.disposition') IS NOT NULL AS has_disposition \gset
\if :has_disposition
GRANT SELECT (subject,terminal_op,terminal_revision,status,policy) ON auth_lifecycle.disposition TO :"delivery_role";
\endif
SELECT to_regprocedure('auth_lifecycle.claim_consumer(text)') IS NOT NULL AS has_consumers \gset
\if :has_consumers
GRANT SELECT ON auth_lifecycle.consumer_health TO :"delivery_role";
GRANT EXECUTE ON FUNCTION auth_lifecycle.claim_consumer(text),auth_lifecycle.settle_consumer(text,uuid,uuid,bigint,jsonb),auth_lifecycle.messaging_state(uuid) TO :"delivery_role";
\endif
COMMIT;
