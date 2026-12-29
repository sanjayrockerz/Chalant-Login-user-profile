-- R4B upgrade only. Fresh installs use the final Prisma schema.
-- Verify data disposition and a recoverable backup before running this once.
-- The nine legacy values are discarded. No Profile data is copied into Auth.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE public."User" IN ACCESS EXCLUSIVE MODE;
DO $guard$
DECLARE
  cols smallint[];
BEGIN
  SELECT array_agg(attnum) INTO cols FROM pg_attribute
    WHERE attrelid='public."User"'::regclass AND NOT attisdropped
      AND attname IN ('username','normalizedUsername','displayUsername','usernameUpdatedAt',
        'displayName','profileImageUrl','pronouns','onboarding_status','onboarding_completed_at');
  IF cardinality(cols) IS DISTINCT FROM 9 OR NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid='public."User"'::regclass
      AND attname='username' AND NOT attnotnull AND NOT attisdropped
  ) THEN RAISE EXCEPTION 'Expected all nine fields after R2'; END IF;
  IF EXISTS (
    SELECT FROM (VALUES
      ('username','text',false), ('normalizedUsername','text',false),
      ('displayUsername','text',false), ('usernameUpdatedAt','timestamp(3) without time zone',false),
      ('displayName','character varying(255)',false), ('profileImageUrl','text',false),
      ('pronouns','character varying(64)',false), ('onboarding_status','"OnboardingStatus"',true),
      ('onboarding_completed_at','timestamp(3) without time zone',false)
    ) AS expected(col,typ,required)
    JOIN pg_catalog.pg_attribute a ON a.attname::text=expected.col
      AND a.attrelid='public."User"'::regclass AND a.attnum=ANY(cols)
    WHERE a.attnotnull<>expected.required OR
      CASE WHEN expected.col='onboarding_status'
        THEN a.atttypid<>'public."OnboardingStatus"'::regtype
        ELSE pg_catalog.format_type(a.atttypid,a.atttypmod)<>expected.typ END
  ) THEN RAISE EXCEPTION 'Unexpected R2 column type or nullability'; END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_inherits
    WHERE inhparent='public."User"'::regclass OR inhrelid='public."User"'::regclass)
  THEN RAISE EXCEPTION 'Review partitioned or inherited User table'; END IF;
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='public."User"'::regclass
    AND attnum=ANY(cols) AND attacl IS NOT NULL) THEN
    RAISE EXCEPTION 'Review column grants before retirement';
  END IF;
  IF EXISTS (
    SELECT FROM pg_depend d
    WHERE d.refclassid='pg_class'::regclass AND d.refobjid='public."User"'::regclass
      AND d.refobjsubid=ANY(cols)
      AND NOT (
        (d.classid='pg_class'::regclass AND d.objid IN
          ('public."User_username_key"'::regclass,'public."User_normalizedUsername_key"'::regclass))
        OR (d.classid='pg_attrdef'::regclass AND EXISTS (
          SELECT FROM pg_attrdef a JOIN pg_attribute f ON f.attrelid=a.adrelid AND f.attnum=a.adnum
          WHERE a.oid=d.objid AND a.adrelid=d.refobjid AND f.attname='onboarding_status'))
      )
  ) THEN RAISE EXCEPTION 'Unexpected dependency on a retired field'; END IF;
  IF (SELECT count(*) FROM pg_index i JOIN pg_attribute a
      ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
      WHERE i.indrelid='public."User"'::regclass AND i.indisunique AND i.indisvalid
        AND i.indnatts=1 AND i.indpred IS NULL AND a.attname IN ('username','normalizedUsername')
        AND i.indexrelid=to_regclass(format('public.%I','User_'||a.attname||'_key'))) <> 2
  THEN RAISE EXCEPTION 'Unexpected unique indexes'; END IF;
END;
$guard$;
DROP INDEX public."User_username_key", public."User_normalizedUsername_key" RESTRICT;
ALTER TABLE public."User"
  DROP COLUMN "username" RESTRICT,
  DROP COLUMN "normalizedUsername" RESTRICT,
  DROP COLUMN "displayUsername" RESTRICT,
  DROP COLUMN "usernameUpdatedAt" RESTRICT,
  DROP COLUMN "displayName" RESTRICT,
  DROP COLUMN "profileImageUrl" RESTRICT,
  DROP COLUMN "pronouns" RESTRICT,
  DROP COLUMN "onboarding_status" RESTRICT,
  DROP COLUMN "onboarding_completed_at" RESTRICT;
DROP TYPE public."OnboardingStatus" RESTRICT;
COMMIT;
