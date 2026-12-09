import type { TerminalSetupInfoModel } from "../model/terminal-setup-info.model";
export const StreamUtils = {
    getInputStreamName(terminalInfo: TerminalSetupInfoModel) {
        return `${terminalInfo.terminalSessionKey}_input`;
    },
    getOutputStreamName(terminalInfo: TerminalSetupInfoModel) {
        return `${terminalInfo.terminalSessionKey}_output`;
    },
    /** The event a terminal's new size arrives on: `{ columns, rows }`. */
    getResizeStreamName(terminalInfo: TerminalSetupInfoModel) {
        return `${terminalInfo.terminalSessionKey}_resize`;
    },
};
