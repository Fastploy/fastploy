import { environmentFileLanguage } from "./environment-file-language";

/** What the editor colors as a variable. It matches a brace only with one in the same kind of text. */
function variables(doc: string) {
    const found: string[] = [];
    environmentFileLanguage.parser.parse(doc).iterate({
        enter: ({ name, from, to }) => {
            if (name === "variableName") found.push(doc.slice(from, to));
        },
    });
    return found;
}

it.each([
    ["DATABASE_URL=${{postgresql.DATABASE_URL}}", "${{postgresql.DATABASE_URL}}"],
    ["URL=http://${{web.HOST}}:3000", "${{web.HOST}}"],
    ["HOME_DIR=${HOME}", "${HOME}"],
    ["HOME_DIR=$HOME", "$HOME"],
])("reads the whole reference in %s, with every brace", (doc, reference) => {
    expect(variables(doc)).toEqual([reference]);
});
