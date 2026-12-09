export interface EventInfoModel {
    id: string;
    /** The Replica's stable short ID. */
    replica: string;
    eventTime: Date;
    note: string;
    reason: string;
    type: string;
    /** How many times it happened; eventTime is the latest. Each Replica event is recorded once. */
    count: number;
}
