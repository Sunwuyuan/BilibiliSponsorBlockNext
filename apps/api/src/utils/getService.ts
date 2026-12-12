import { Service } from "../types/segments.model";

export function getService(...value: unknown[]): Service {
    void value;
    return Service.YouTube;
}
