-- An account named by its email has no name a person reads as one. It takes the email's first part, as an account made
-- without a name does (user.service.ts `accountName`), and the person changes it in Account and security.
UPDATE "user" SET "name" = split_part("email", '@', 1) WHERE "name" = "email" AND split_part("email", '@', 1) <> '';
