import { yaml } from "@codemirror/lang-yaml";
import { syntaxHighlighting } from "@codemirror/language";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- this file is the lazy chunk: compose-editor.tsx loads it with React.lazy
import { EditorView } from "@codemirror/view";
import CodeMirror from "@uiw/react-codemirror";
import { fastployEditorTheme, fastployHighlightStyle } from "./code-editor-theme";

const extensions = [yaml(), syntaxHighlighting(fastployHighlightStyle), EditorView.lineWrapping];

export function ComposeCodeEditor({
    value,
    onChange,
    readOnly,
}: {
    value: string;
    onChange?: (value: string) => void;
    readOnly: boolean;
}) {
    return (
        <CodeMirror
            value={value}
            height="460px"
            theme={fastployEditorTheme}
            extensions={extensions}
            onChange={onChange}
            editable={!readOnly}
            basicSetup={{
                foldGutter: true,
                highlightActiveLine: true,
                highlightActiveLineGutter: true,
                autocompletion: true,
                bracketMatching: true,
                closeBrackets: true,
            }}
        />
    );
}
