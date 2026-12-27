-- R2 permits username-free Auth registration. Existing handles and the
-- unique index for transitional writers remain intact until R4.
ALTER TABLE public."User" ALTER COLUMN username DROP NOT NULL;
