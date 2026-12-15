-- An App's entrypoint and start command become two command lines, as Compose's entrypoint and command. Each row
-- keeps the words it ran with (`commandOf` in src/server/runtime/runtime-spec.utils.ts):
--   a typed command or an entrypoint list ran in place of the image's entrypoint, so it becomes the entrypoint;
--   the arguments replaced the image's command, so they become the start command;
--   an empty entrypoint list ran the arguments alone, so they become the entrypoint.
-- `snapshotCommands` in src/server/deployments/snapshot-command.utils.ts reads a Deployment's snapshot the same way.

-- A list of words, or NULL for text that is no JSON array of strings, which no deploy could run.
CREATE FUNCTION pg_temp.words(value text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
    SELECT parsed
    FROM (SELECT CASE WHEN pg_input_is_valid(value, 'jsonb') THEN value::jsonb END AS parsed) AS input
    WHERE CASE WHEN jsonb_typeof(parsed) = 'array' THEN NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(parsed) AS item(word) WHERE jsonb_typeof(word) <> 'string'
    ) ELSE false END
$$;

-- The words as one line, NULL for none given, quoted as `commandLine` in src/shared/utils/command-words.utils.ts quotes them.
CREATE FUNCTION pg_temp.command_line(words jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT coalesce(string_agg(
        CASE WHEN word ~ '^[\x21\x23-\x26\x28-\x5b\x5d-\x7e]+$' THEN word
        ELSE '"' || regexp_replace(word, '(["\\])', '\\\1', 'g') || '"' END,
        ' ' ORDER BY position), '')
    FROM jsonb_array_elements_text(words) WITH ORDINALITY AS item(word, position)
$$;

ALTER TABLE "App" ADD COLUMN "entrypoint" TEXT, ADD COLUMN "startCommand" TEXT;

WITH old AS (
    SELECT id,
        pg_temp.words("containerEntrypointJson") AS entrypoint,
        -- Kept as typed: only one of nothing but JavaScript's whitespace (`\s`) ran no command.
        CASE WHEN "containerCommand" ~ '[^\t\n\x0b\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
            THEN "containerCommand" END AS command,
        pg_temp.words("containerArgs") AS args
    FROM "App"
    WHERE "containerEntrypointJson" IS NOT NULL OR "containerCommand" IS NOT NULL OR "containerArgs" IS NOT NULL
)
UPDATE "App"
SET "entrypoint" = CASE
        WHEN jsonb_array_length(old.entrypoint) > 0 THEN pg_temp.command_line(old.entrypoint)
        WHEN old.entrypoint IS NOT NULL THEN NULLIF(pg_temp.command_line(old.args), '')
        ELSE old.command
    END,
    -- An empty list still replaced the image's command with none, and so did the arguments an empty entrypoint ran.
    "startCommand" = CASE
        WHEN jsonb_array_length(old.entrypoint) = 0 THEN CASE WHEN jsonb_array_length(old.args) > 0 THEN '' END
        ELSE pg_temp.command_line(old.args)
    END
FROM old
WHERE "App".id = old.id;

ALTER TABLE "App" DROP COLUMN "containerCommand",
    DROP COLUMN "containerEntrypointJson",
    DROP COLUMN "containerArgs";

-- What fastploy.yaml manages: its command set the entrypoint and its args the start command.
UPDATE "StackMember"
SET "managedFields" = replace(replace(replace("managedFields",
        '"containerCommand"', '"entrypoint"'), '"containerEntrypointJson"', '"entrypoint"'), '"containerArgs"', '"startCommand"'),
    "overriddenFields" = replace(replace(replace("overriddenFields",
        '"containerCommand"', '"entrypoint"'), '"containerEntrypointJson"', '"entrypoint"'), '"containerArgs"', '"startCommand"')
WHERE "managedFields" ~ '"(containerCommand|containerEntrypointJson|containerArgs)"'
    OR "overriddenFields" ~ '"(containerCommand|containerEntrypointJson|containerArgs)"';

UPDATE "StackMember"
SET "managedFields" = regexp_replace("managedFields", '"entrypoint"(,"entrypoint")+', '"entrypoint"', 'g'),
    "overriddenFields" = regexp_replace("overriddenFields", '"entrypoint"(,"entrypoint")+', '"entrypoint"', 'g')
WHERE "managedFields" ~ '"entrypoint","entrypoint"' OR "overriddenFields" ~ '"entrypoint","entrypoint"';
