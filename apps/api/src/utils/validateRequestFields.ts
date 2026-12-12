export function hasUnknownFields(input: unknown, allowedFields: readonly string[]): boolean {
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    return Object.keys(input).some((field) => !allowedFields.includes(field));
}
