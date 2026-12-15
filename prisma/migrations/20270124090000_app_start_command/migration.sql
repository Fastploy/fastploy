-- An App's start command is one command line. The words it ran with become that line, quoted as
-- `commandLine` in src/shared/utils/command-words.utils.ts quotes them: an entrypoint list, or the typed
-- command, then the arguments.
CREATE FUNCTION pg_temp.command_line(words jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT string_agg(
        CASE WHEN word ~ '^[^\s"''\\]+$' THEN word
        ELSE '"' || regexp_replace(word, '(["\\])', '\\\1', 'g') || '"' END,
        ' ' ORDER BY position)
    FROM jsonb_array_elements_text(words) WITH ORDINALITY AS item(word, position)
$$;

ALTER TABLE "App" ADD COLUMN "startCommand" TEXT;

UPDATE "App"
SET "startCommand" = NULLIF(concat_ws(' ',
    CASE
        WHEN "containerEntrypointJson" IS NOT NULL THEN pg_temp.command_line("containerEntrypointJson"::jsonb)
        ELSE NULLIF(btrim("containerCommand"), '')
    END,
    CASE WHEN "containerArgs" IS NOT NULL THEN pg_temp.command_line("containerArgs"::jsonb) END
), '')
WHERE "containerEntrypointJson" IS NOT NULL OR NULLIF(btrim("containerCommand"), '') IS NOT NULL OR "containerArgs" IS NOT NULL;

ALTER TABLE "App" DROP COLUMN "containerCommand",
    DROP COLUMN "containerEntrypointJson",
    DROP COLUMN "containerArgs";

-- What fastploy.yaml manages names the start command once.
UPDATE "StackMember"
SET "managedFields" = regexp_replace(
        regexp_replace("managedFields", '"(containerCommand|containerEntrypointJson|containerArgs)"', '"startCommand"', 'g'),
        '"startCommand"(,"startCommand")+', '"startCommand"', 'g'),
    "overriddenFields" = regexp_replace(
        regexp_replace("overriddenFields", '"(containerCommand|containerEntrypointJson|containerArgs)"', '"startCommand"', 'g'),
        '"startCommand"(,"startCommand")+', '"startCommand"', 'g')
WHERE "managedFields" ~ '"(containerCommand|containerEntrypointJson|containerArgs)"'
    OR "overriddenFields" ~ '"(containerCommand|containerEntrypointJson|containerArgs)"';
