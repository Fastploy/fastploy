import { expect } from "@playwright/test";

type MessageSummary = { ID: string; Subject: string };

/** The emails Fastploy sent, read from Mailpit's API. */
export class Mailbox {
    constructor(private readonly url: string) {}

    private async search(to: string, subject: string): Promise<MessageSummary | undefined> {
        const query = encodeURIComponent(`to:"${to}" subject:"${subject}"`);
        const response = await fetch(`${this.url}/api/v1/search?query=${query}`);
        const { messages } = (await response.json()) as { messages: MessageSummary[] };
        return messages[0];
    }

    /** The first link in the newest email to `to` whose subject contains `subject`, once it has arrived. */
    async linkIn(to: string, subject: string): Promise<string> {
        let message: MessageSummary | undefined;
        await expect.poll(async () => (message = await this.search(to, subject)), { timeout: 15_000 }).toBeTruthy();
        const response = await fetch(`${this.url}/api/v1/message/${message?.ID}`);
        const { Text } = (await response.json()) as { Text: string };
        const link = Text.match(/https?:\/\/\S+/)?.[0];
        if (!link) throw new Error(`The email "${message?.Subject}" to ${to} has no link.`);
        return link;
    }
}
